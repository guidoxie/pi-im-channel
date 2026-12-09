import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JsonStreamParser } from "../src/runners/json-stream-parser.js";

describe("JsonStreamParser", () => {
  it("splits strictly on LF and preserves Unicode line/paragraph separators inside JSON strings", () => {
    const deltas: string[] = [];
    const parser = new JsonStreamParser({
      onTextDelta: (delta) => deltas.push(delta),
    });

    const lineWithUnicodeSeps = JSON.stringify({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "line1\u2028line2\u2029中文",
      },
    });

    // Feed raw bytes split across multi-byte UTF-8 boundary and CRLF ending
    const raw = Buffer.from(lineWithUnicodeSeps + "\r\n", "utf8");
    const mid = Math.floor(raw.length / 2);
    parser.push(raw.subarray(0, mid));
    parser.push(raw.subarray(mid));
    parser.flush();

    const state = parser.getState();
    assert.equal(state.parseErrors, 0);
    assert.deepEqual(deltas, ["line1\u2028line2\u2029中文"]);
    assert.equal(state.text, "line1\u2028line2\u2029中文");
  });

  it("accumulates text deltas, tracks tool execution events, and records settled state", () => {
    const deltas: Array<{ delta: string; acc: string }> = [];
    const toolEvents: string[] = [];

    const parser = new JsonStreamParser({
      onTextDelta: (delta, acc) => deltas.push({ delta, acc }),
      onToolStart: (name) => toolEvents.push(`start:${name}`),
      onToolEnd: (name, isError) => toolEvents.push(`end:${name}:${isError}`),
    });

    const records = [
      { type: "session", id: "im-abc123-g1" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "docs/faq.md" } },
      { type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你好，" },
      },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "世界！" },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "你好，世界！" }],
        },
      },
      { type: "agent_settled", aborted: false },
    ];

    parser.push(records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    parser.flush();

    const state = parser.getState();
    assert.equal(state.sessionId, "im-abc123-g1");
    assert.equal(state.text, "你好，世界！");
    assert.deepEqual(state.toolsUsed, ["read"]);
    assert.equal(state.stopReason, "stop");
    assert.equal(state.settled, true);
    assert.equal(state.aborted, false);
    assert.deepEqual(toolEvents, ["start:read", "end:read:false"]);
    assert.deepEqual(deltas, [
      { delta: "你好，", acc: "你好，" },
      { delta: "世界！", acc: "你好，世界！" },
    ]);
  });

  it("captures stopReason error, errorMessage, and aborted agent_settled", () => {
    const parser = new JsonStreamParser();
    const records = [
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "Provider rate limited",
          content: [],
        },
      },
      { type: "agent_settled", aborted: true },
    ];
    parser.push(records.map((r) => JSON.stringify(r)).join("\n"));
    parser.flush();

    const state = parser.getState();
    assert.equal(state.stopReason, "error");
    assert.equal(state.errorMessage, "Provider rate limited");
    assert.equal(state.settled, true);
    assert.equal(state.aborted, true);
  });
});
