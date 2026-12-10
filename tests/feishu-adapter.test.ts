import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FEISHU_API_BASE_URL,
  FEISHU_EVENT_MESSAGE_RECEIVE,
  FEISHU_FRAME_METHOD_CONTROL,
  FEISHU_FRAME_METHOD_DATA,
  LARK_API_BASE_URL,
  FeishuAdapter,
  FeishuApiClient,
  FeishuQrOnboarding,
  FeishuStreamClient,
  createImChannel,
  decodeFeishuFrame,
  encodeFeishuFrame,
  extractFeishuMessageText,
  extractFeishuServiceId,
  inferFeishuReceiveIdType,
  isFeishuBotMentioned,
  resolveFeishuApiBaseUrl,
  stripFeishuMentions,
  truncateFeishuBytes,
  validateFeishuDomain,
  type BotConfig,
  type BotRuntimeStatus,
  type FeishuFetchFn,
  type FeishuProtoFrame,
  type FeishuWebSocketLike,
  type InboundMessage,
  type ReplyStreamHandle,
} from "../src/lib.js";
import { createWebServer } from "../src/web/index.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

class MockWebSocket extends EventEmitter implements FeishuWebSocketLike {
  readyState = 0; // CONNECTING
  readonly url: string;
  readonly sentFrames: Uint8Array[] = [];
  closed = false;
  terminated = false;

  constructor(url: string) {
    super();
    this.url = url;
  }

  open(): void {
    this.readyState = 1; // OPEN
    this.emit("open");
  }

  receiveFrame(frame: FeishuProtoFrame): void {
    this.emit("message", Buffer.from(encodeFeishuFrame(frame)));
  }

  send(data: string | Uint8Array | Buffer): void {
    if (typeof data === "string") {
      this.sentFrames.push(textEncoder.encode(data));
    } else {
      this.sentFrames.push(Uint8Array.from(data));
    }
  }

  close(code = 1000, reason = ""): void {
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.emit("close", code, reason);
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3; // CLOSED
  }
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown> | null;
  form: URLSearchParams | null;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createMockFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>
): { fetchFn: FeishuFetchFn; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchFn: FeishuFetchFn = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }
    const rawBody = typeof init?.body === "string" ? init.body : "";
    let body: Record<string, unknown> | null = null;
    let form: URLSearchParams | null = null;
    const contentType = headers["content-type"] ?? "";
    if (rawBody.trim()) {
      if (contentType.includes("application/x-www-form-urlencoded")) {
        form = new URLSearchParams(rawBody);
      } else {
        try {
          body = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
    }
    const rec: RecordedRequest = { url, method, headers, rawBody, body, form };
    requests.push(rec);
    return handler(rec);
  };
  return { fetchFn, requests };
}

function makeBotConfig(credentials: Record<string, string>): BotConfig {
  const now = new Date().toISOString();
  return {
    id: "bot_fs_1",
    name: "测试飞书机器人",
    platform: "feishu",
    credentials,
    workspaceDir: process.cwd(),
    permissionProfile: "readonly",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

function flushMicrotasks(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Feishu protobuf codec (pbbp2.Frame)", () => {
  it("encodes and decodes Frame with 64-bit SeqID/LogID, headers, and payload", () => {
    const original: FeishuProtoFrame = {
      SeqID: 9007199254740995n,
      LogID: 1844674407370955161n,
      service: 449031,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "msg_123" },
        { key: "sum", value: "1" },
        { key: "seq", value: "0" },
      ],
      payloadEncoding: "utf-8",
      payloadType: "application/json",
      payload: textEncoder.encode(JSON.stringify({ hello: "飞书" })),
      LogIDNew: "20261210123456ABCDEF",
    };

    const bytes = encodeFeishuFrame(original);
    const decoded = decodeFeishuFrame(bytes);

    assert.equal(decoded.SeqID, original.SeqID);
    assert.equal(decoded.LogID, original.LogID);
    assert.equal(decoded.service, original.service);
    assert.equal(decoded.method, original.method);
    assert.deepEqual(decoded.headers, original.headers);
    assert.equal(decoded.payloadEncoding, original.payloadEncoding);
    assert.equal(decoded.payloadType, original.payloadType);
    assert.equal(textDecoder.decode(decoded.payload), '{"hello":"飞书"}');
    assert.equal(decoded.LogIDNew, original.LogIDNew);
  });

  it("skips unknown protobuf wire fields safely", () => {
    const base = encodeFeishuFrame({
      SeqID: 7n,
      LogID: 9n,
      service: 100,
      method: FEISHU_FRAME_METHOD_CONTROL,
      headers: [{ key: "type", value: "ping" }],
    });
    // Append unknown field 15 (varint = 42) and field 16 (tag 133 = [0x85, 0x01], 32-bit fixed = 4 zero bytes)
    const extra = Uint8Array.from([
      (15 << 3) | 0,
      42,
      0x85,
      0x01,
      0,
      0,
      0,
      0,
    ]);
    const combined = new Uint8Array(base.byteLength + extra.byteLength);
    combined.set(base, 0);
    combined.set(extra, base.byteLength);

    const decoded = decodeFeishuFrame(combined);
    assert.equal(decoded.SeqID, 7n);
    assert.equal(decoded.service, 100);
    assert.deepEqual(decoded.headers, [{ key: "type", value: "ping" }]);
  });
});

describe("Feishu helper functions", () => {
  it("resolves and validates domain configuration", () => {
    assert.equal(resolveFeishuApiBaseUrl(""), FEISHU_API_BASE_URL);
    assert.equal(resolveFeishuApiBaseUrl("feishu"), FEISHU_API_BASE_URL);
    assert.equal(resolveFeishuApiBaseUrl("lark"), LARK_API_BASE_URL);
    assert.equal(
      resolveFeishuApiBaseUrl("https://open.custom.example.com/"),
      "https://open.custom.example.com"
    );

    assert.equal(validateFeishuDomain(""), null);
    assert.equal(validateFeishuDomain("feishu"), null);
    assert.equal(validateFeishuDomain("LARK"), null);
    assert.equal(validateFeishuDomain("https://open.feishu.cn"), null);
    assert.ok(validateFeishuDomain("invalid-domain"));
  });

  it("extracts text from text, direct post, and locale-wrapped post messages", () => {
    assert.equal(
      extractFeishuMessageText({
        message_type: "text",
        content: JSON.stringify({ text: "  你好飞书  " }),
      }),
      "你好飞书"
    );

    assert.equal(
      extractFeishuMessageText({
        message_type: "post",
        content: JSON.stringify({
          title: "周报摘要",
          content: [
            [
              { tag: "text", text: "请看 " },
              { tag: "a", text: "文档", href: "https://open.feishu.cn" },
            ],
            [{ tag: "text", text: "第二行内容" }],
          ],
        }),
      }),
      "周报摘要\n请看 文档 (https://open.feishu.cn)\n第二行内容"
    );

    assert.equal(
      extractFeishuMessageText({
        message_type: "post",
        content: JSON.stringify({
          zh_cn: {
            title: "中文标题",
            content: [[{ tag: "text", text: "正文内容" }]],
          },
        }),
      }),
      "中文标题\n正文内容"
    );
  });

  it("strips Feishu mention placeholders and checks bot mention accurately", () => {
    const mentions = [
      { key: "@_user_1", name: "代码助手", id: { open_id: "ou_bot" } },
      { key: "@_user_2", name: "张三", id: { open_id: "ou_zhangsan" } },
    ];

    assert.equal(isFeishuBotMentioned(mentions, "ou_bot"), true);
    assert.equal(isFeishuBotMentioned(mentions, "ou_other"), false);
    assert.equal(isFeishuBotMentioned([], undefined), true);

    assert.equal(
      stripFeishuMentions("@_user_1 请帮我通知 @_user_2 发布", "group", mentions, "ou_bot"),
      "请帮我通知 @张三 发布"
    );
    assert.equal(
      stripFeishuMentions("@_user_1 查询发布日志", "group", [mentions[0]]),
      "查询发布日志"
    );
  });

  it("infers Feishu receive_id_type from chatId prefixes", () => {
    assert.equal(inferFeishuReceiveIdType("oc_abc123"), "chat_id");
    assert.equal(inferFeishuReceiveIdType("ou_abc123"), "open_id");
    assert.equal(inferFeishuReceiveIdType("on_abc123"), "union_id");
    assert.equal(inferFeishuReceiveIdType("alice@example.com"), "email");
    assert.equal(inferFeishuReceiveIdType("emp_1001"), "user_id");
  });

  it("truncates UTF-8 strings safely without splitting multi-byte Chinese characters", () => {
    const text = "飞书".repeat(100);
    const truncated = truncateFeishuBytes(text, 80);
    assert.ok(Buffer.byteLength(truncated, "utf8") <= 80);
    assert.ok(truncated.endsWith("...(内容过长，已截断)"));
    assert.ok(!truncated.includes("\uFFFD"));
  });

  it("extracts service_id from WebSocket URL query string", () => {
    assert.equal(
      extractFeishuServiceId("wss://msg-frontier.feishu.cn/ws/v2?fpid=2&service_id=449031"),
      449031
    );
    assert.equal(extractFeishuServiceId("not-a-url"), 0);
  });
});

describe("FeishuQrOnboarding", () => {
  it("completes init -> begin -> poll lifecycle including RFC 8628 HTTP 400 pending", async () => {
    let pollStep = 0;
    const { fetchFn, requests } = createMockFetch((req) => {
      assert.equal(req.url, "https://accounts.feishu.cn/oauth/v1/app/registration");
      assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
      const action = req.form?.get("action");

      if (action === "init") {
        return makeJsonResponse({
          nonce: "v1:nonce_1",
          supported_auth_methods: ["client_secret"],
        });
      }
      if (action === "begin") {
        assert.equal(req.form?.get("archetype"), "PersonalAgent");
        assert.equal(req.form?.get("auth_method"), "client_secret");
        return makeJsonResponse({
          device_code: "v1:device_abc",
          user_code: "ABCD-1234",
          verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=ABCD-1234",
          expires_in: 3600,
          interval: 5,
        });
      }
      if (action === "poll") {
        assert.equal(req.form?.get("device_code"), "v1:device_abc");
        pollStep += 1;
        if (pollStep === 1) {
          return makeJsonResponse({ error: "authorization_pending", code: 20094 }, 400);
        }
        if (pollStep === 2) {
          return makeJsonResponse({ error: "slow_down" }, 400);
        }
        return makeJsonResponse({
          client_id: "cli_qr_123",
          client_secret: "sec_qr_456",
          app_name: "飞书项目助手",
          user_info: { open_id: "ou_owner", tenant_brand: "lark" },
        });
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    const qr = new FeishuQrOnboarding({ fetchFn, respectPollInterval: false });
    const gen = await qr.generate();
    assert.equal(gen.scode, "v1:device_abc");
    assert.equal(gen.authUrl, "https://open.feishu.cn/page/launcher?user_code=ABCD-1234");
    assert.ok(gen.qrDataUrl.startsWith("data:image/png;base64,"));

    const p1 = await qr.poll(gen.scode);
    assert.equal(p1.status, "pending");

    const p2 = await qr.poll(gen.scode);
    assert.equal(p2.status, "pending");

    const p3 = await qr.poll(gen.scode);
    assert.equal(p3.status, "confirmed");
    assert.deepEqual(p3.credentials, {
      appId: "cli_qr_123",
      appSecret: "sec_qr_456",
      domain: "lark",
    });
    assert.equal(p3.suggestedName, "飞书项目助手");
    assert.equal(requests.length, 5);
  });

  it("handles expired_token and access_denied and throttles rapid polls when respectPollInterval is true", async () => {
    let pollCalls = 0;
    const { fetchFn } = createMockFetch((req) => {
      const action = req.form?.get("action");
      if (action === "init") return makeJsonResponse({ nonce: "n1" });
      if (action === "begin") {
        return makeJsonResponse({
          device_code: "dev_throttle",
          verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=TEST",
          interval: 60,
          expires_in: 3600,
        });
      }
      if (action === "poll") {
        pollCalls += 1;
        if (req.form?.get("device_code") === "dev_expired") {
          return makeJsonResponse({ error: "expired_token" }, 400);
        }
        if (req.form?.get("device_code") === "dev_denied") {
          return makeJsonResponse(
            { error: "access_denied", error_description: "用户拒绝授权" },
            400
          );
        }
        return makeJsonResponse({ error: "authorization_pending" }, 400);
      }
      throw new Error("unexpected");
    });

    const qr = new FeishuQrOnboarding({ fetchFn, respectPollInterval: true });
    const gen = await qr.generate();

    // First poll hits network; immediate second poll is locally throttled
    assert.equal((await qr.poll(gen.scode)).status, "pending");
    assert.equal((await qr.poll(gen.scode)).status, "pending");
    assert.equal(pollCalls, 1);

    assert.equal((await qr.poll("dev_expired")).status, "expired");
    const denied = await qr.poll("dev_denied");
    assert.equal(denied.status, "error");
    assert.match(denied.message ?? "", /用户拒绝授权/);
  });
});

describe("FeishuApiClient", () => {
  it("caches tenant_access_token and auto-refreshes once on code 99991663", async () => {
    let tokenCount = 0;
    let sendAttempt = 0;

    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        tokenCount += 1;
        return makeJsonResponse({
          code: 0,
          msg: "ok",
          tenant_access_token: `t-token-${tokenCount}`,
          expire: 7200,
        });
      }

      if (req.url.includes("/open-apis/im/v1/messages")) {
        sendAttempt += 1;
        if (sendAttempt === 1) {
          return makeJsonResponse({ code: 99991663, msg: "Invalid access token" }, 400);
        }
        assert.equal(req.headers["authorization"], "Bearer t-token-2");
        return makeJsonResponse({ code: 0, msg: "ok", data: { message_id: "om_out_1" } });
      }

      throw new Error(`Unexpected request: ${req.url}`);
    });

    const api = new FeishuApiClient({
      appId: "cli_test",
      appSecret: "sec_test",
      fetchFn,
    });

    const res = await api.sendProactiveMessage({
      chatId: "oc_group_1",
      messageType: "markdown",
      content: "**Hello Feishu**",
    });

    assert.deepEqual(res, { code: 0, msg: "ok", data: { message_id: "om_out_1" } });
    assert.equal(tokenCount, 2);

    const lastReq = requests[requests.length - 1];
    assert.ok(lastReq.url.includes("receive_id_type=chat_id"));
    assert.equal(lastReq.body?.receive_id, "oc_group_1");
    assert.equal(lastReq.body?.msg_type, "interactive");
    const card = JSON.parse(String(lastReq.body?.content));
    assert.equal(card.schema, "2.0");
    assert.equal(card.body.elements[0].content, "**Hello Feishu**");
  });

  it("supports CardKit v1 create, stream content, and finalize settings", async () => {
    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return makeJsonResponse({ code: 0, tenant_access_token: "t-card", expire: 7200 });
      }
      if (req.url.endsWith("/open-apis/cardkit/v1/cards")) {
        return makeJsonResponse({ code: 0, data: { card_id: "7355_card_1" } });
      }
      if (req.url.includes("/elements/content/content")) {
        return makeJsonResponse({ code: 0, data: {} });
      }
      if (req.url.endsWith("/settings")) {
        return makeJsonResponse({ code: 0, data: {} });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    });

    const api = new FeishuApiClient({
      appId: "cli_card",
      appSecret: "sec_card",
      fetchFn,
    });

    const cardId = await api.createStreamingCard({
      initialContent: "思考中...",
      summary: "AI 回复",
    });
    assert.equal(cardId, "7355_card_1");

    await api.streamCardContent({ cardId, content: "第一段输出", sequence: 1 });
    await api.finalizeStreamingCard({ cardId, sequence: 2, summary: "完成" });

    const createReq = requests.find((r) => r.url.endsWith("/open-apis/cardkit/v1/cards"));
    assert.equal(createReq?.body?.type, "card_json");
    const createdCardJson = JSON.parse(String(createReq?.body?.data));
    assert.equal(createdCardJson.config.streaming_mode, true);
    assert.equal(createdCardJson.body.elements[0].element_id, "content");

    const streamReq = requests.find((r) => r.url.includes("/elements/content/content"));
    assert.equal(streamReq?.method, "PUT");
    assert.equal(streamReq?.body?.content, "第一段输出");
    assert.equal(streamReq?.body?.sequence, 1);

    const finalizeReq = requests.find((r) => r.url.endsWith("/settings"));
    assert.equal(finalizeReq?.method, "PATCH");
    assert.equal(finalizeReq?.body?.sequence, 2);
    const settingsObj = JSON.parse(String(finalizeReq?.body?.settings));
    assert.equal(settingsObj.config.streaming_mode, false);
  });
});

describe("FeishuStreamClient", () => {
  it("handshakes, sends protobuf ping/handles pong, reassembles chunked events, and immediately ACKs", async () => {
    const sockets: MockWebSocket[] = [];
    const receivedEvents: unknown[] = [];
    let connectedCount = 0;

    const { fetchFn, requests } = createMockFetch((req) => {
      assert.equal(req.url, `${FEISHU_API_BASE_URL}/callback/ws/endpoint`);
      assert.equal(req.body?.AppID, "cli_ws_1");
      assert.equal(req.body?.AppSecret, "sec_ws_1");
      return makeJsonResponse({
        code: 0,
        msg: "ok",
        data: {
          URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=449031&device_id=dev_1",
          ClientConfig: { PingInterval: 60 },
        },
      });
    });

    const client = new FeishuStreamClient({
      appId: "cli_ws_1",
      appSecret: "sec_ws_1",
      pingIntervalMs: 30,
      pingTimeoutMs: 0,
      fetchFn,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onConnected: () => {
        connectedCount += 1;
      },
      onEvent: (envelope) => {
        receivedEvents.push(envelope);
      },
    });

    client.start();
    await flushMicrotasks();
    assert.equal(requests.length, 1);
    assert.equal(sockets.length, 1);

    const ws = sockets[0];
    ws.open();
    assert.equal(connectedCount, 1);
    assert.equal(client.isConnected, true);

    // Wait for a CONTROL ping frame
    await flushMicrotasks(50);
    assert.ok(ws.sentFrames.length >= 1);
    const pingFrame = decodeFeishuFrame(ws.sentFrames[0]);
    assert.equal(pingFrame.method, FEISHU_FRAME_METHOD_CONTROL);
    assert.equal(pingFrame.service, 449031);
    assert.deepEqual(pingFrame.headers, [{ key: "type", value: "ping" }]);

    // Receive CONTROL pong frame updating PingInterval
    ws.receiveFrame({
      SeqID: 0n,
      LogID: 0n,
      service: 449031,
      method: FEISHU_FRAME_METHOD_CONTROL,
      headers: [{ key: "type", value: "pong" }],
      payload: textEncoder.encode(JSON.stringify({ PingInterval: 90 })),
    });

    // Send a 2-fragment DATA event frame
    const fullEventBytes = textEncoder.encode(
      JSON.stringify({
        schema: "2.0",
        header: { event_id: "evt_1", event_type: FEISHU_EVENT_MESSAGE_RECEIVE },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_1" } },
          message: {
            message_id: "om_1",
            chat_id: "oc_1",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "分片消息测试" }),
          },
        },
      })
    );
    const mid = Math.floor(fullEventBytes.byteLength / 2);
    const prevSentCount = ws.sentFrames.length;

    ws.receiveFrame({
      SeqID: 11n,
      LogID: 22n,
      service: 449031,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "frag_msg_1" },
        { key: "sum", value: "2" },
        { key: "seq", value: "0" },
      ],
      payload: fullEventBytes.subarray(0, mid),
    });
    // Not complete yet -> no event dispatched
    assert.equal(receivedEvents.length, 0);

    ws.receiveFrame({
      SeqID: 12n,
      LogID: 23n,
      service: 449031,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "frag_msg_1" },
        { key: "sum", value: "2" },
        { key: "seq", value: "1" },
      ],
      payload: fullEventBytes.subarray(mid),
    });

    assert.equal(receivedEvents.length, 1);
    assert.ok(ws.sentFrames.length > prevSentCount);
    const ackFrame = decodeFeishuFrame(ws.sentFrames[ws.sentFrames.length - 1]);
    assert.equal(ackFrame.SeqID, 12n);
    assert.equal(ackFrame.method, FEISHU_FRAME_METHOD_DATA);
    assert.ok(ackFrame.headers.some((h) => h.key === "biz_rt"));
    assert.deepEqual(JSON.parse(textDecoder.decode(ackFrame.payload)), { code: 200 });

    client.stop();
    assert.equal(client.isConnected, false);
    assert.equal(ws.terminated, true);
  });

  it("reconnects automatically after unexpected socket close", async () => {
    const sockets: MockWebSocket[] = [];
    const statuses: string[] = [];

    const { fetchFn } = createMockFetch(() =>
      makeJsonResponse({
        code: 0,
        data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=10" },
      })
    );

    const client = new FeishuStreamClient({
      appId: "cli_rc",
      appSecret: "sec_rc",
      pingIntervalMs: 0,
      initialReconnectDelayMs: 20,
      maxReconnectDelayMs: 50,
      fetchFn,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onConnected: () => statuses.push("connected"),
      onReconnecting: () => statuses.push("reconnecting"),
    });

    client.start();
    await flushMicrotasks();
    sockets[0].open();
    sockets[0].close(1006, "network drop");

    await flushMicrotasks(60);
    assert.equal(sockets.length, 2);
    sockets[1].open();
    assert.deepEqual(statuses, ["connected", "reconnecting", "connected"]);

    client.stop();
  });
});

describe("FeishuAdapter", () => {
  it("validates credentials including optional domain", () => {
    const adapter = new FeishuAdapter();
    assert.ok(adapter.validateCredentials({ appId: "", appSecret: "sec" }));
    assert.ok(adapter.validateCredentials({ appId: "cli_1", appSecret: "" }));
    assert.ok(
      adapter.validateCredentials({ appId: "cli_1", appSecret: "sec", domain: "invalid" })
    );
    assert.equal(adapter.validateCredentials({ appId: "cli_1", appSecret: "sec" }), null);
    assert.equal(
      adapter.validateCredentials({ appId: "cli_1", appSecret: "sec", domain: "lark" }),
      null
    );
  });

  it("streams replies via CardKit v1 with strictly increasing sequence and finalizes", async () => {
    const sockets: MockWebSocket[] = [];
    const received: Array<{ msg: InboundMessage; reply: ReplyStreamHandle }> = [];
    const statuses: Partial<BotRuntimeStatus>[] = [];

    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/callback/ws/endpoint")) {
        return makeJsonResponse({
          code: 0,
          data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=100" },
        });
      }
      if (req.url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return makeJsonResponse({ code: 0, tenant_access_token: "t-ok", expire: 7200 });
      }
      if (req.url.endsWith("/open-apis/bot/v3/info")) {
        return makeJsonResponse({ code: 0, bot: { open_id: "ou_bot_self", app_name: "飞书助手" } });
      }
      if (req.url.endsWith("/open-apis/cardkit/v1/cards")) {
        return makeJsonResponse({ code: 0, data: { card_id: "card_stream_1" } });
      }
      if (req.url.includes("/open-apis/im/v1/messages/om_user_1/reply")) {
        return makeJsonResponse({ code: 0, data: { message_id: "om_reply_1" } });
      }
      if (req.url.includes("/open-apis/cardkit/v1/cards/card_stream_1/elements/content/content")) {
        return makeJsonResponse({ code: 0, data: {} });
      }
      if (req.url.endsWith("/open-apis/cardkit/v1/cards/card_stream_1/settings")) {
        return makeJsonResponse({ code: 0, data: {} });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const adapter = new FeishuAdapter({
      fetchFn,
      pingIntervalMs: 0,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const bot = makeBotConfig({ appId: "cli_1", appSecret: "sec_1" });
    const conn = adapter.createConnection(bot, {
      onStatusChange: (patch) => statuses.push(patch),
      onMessage: async (msg, reply) => {
        received.push({ msg, reply });
      },
    });

    await conn.start();
    await flushMicrotasks();
    sockets[0].open();
    await flushMicrotasks();

    assert.equal(statuses[0]?.state, "connected");

    // Group message NOT mentioning the bot should be ignored since botOpenId is known
    sockets[0].receiveFrame({
      SeqID: 1n,
      LogID: 1n,
      service: 100,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: textEncoder.encode(
        JSON.stringify({
          schema: "2.0",
          header: { event_id: "e_ignore_1", event_type: FEISHU_EVENT_MESSAGE_RECEIVE },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
            message: {
              message_id: "om_ignore_1",
              chat_id: "oc_group_1",
              chat_type: "group",
              message_type: "text",
              content: JSON.stringify({ text: "大家好" }),
            },
          },
        })
      ),
    });

    // Self bot message should be ignored
    sockets[0].receiveFrame({
      SeqID: 2n,
      LogID: 2n,
      service: 100,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: textEncoder.encode(
        JSON.stringify({
          schema: "2.0",
          header: { event_id: "e_ignore_2", event_type: FEISHU_EVENT_MESSAGE_RECEIVE },
          event: {
            sender: { sender_type: "app", sender_id: { open_id: "ou_bot_self" } },
            message: {
              message_id: "om_ignore_2",
              chat_id: "oc_p2p_1",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "机器人消息" }),
            },
          },
        })
      ),
    });

    // Valid group message mentioning the bot (delivered twice -> second is deduplicated)
    const validPayload = textEncoder.encode(
      JSON.stringify({
        schema: "2.0",
        header: { event_id: "e_valid_1", event_type: FEISHU_EVENT_MESSAGE_RECEIVE },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_user_1" } },
          message: {
            message_id: "om_user_1",
            chat_id: "oc_group_1",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 帮我总结今天变更" }),
            mentions: [{ key: "@_user_1", name: "飞书助手", id: { open_id: "ou_bot_self" } }],
          },
        },
      })
    );
    sockets[0].receiveFrame({
      SeqID: 3n,
      LogID: 3n,
      service: 100,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: validPayload,
    });
    sockets[0].receiveFrame({
      SeqID: 4n,
      LogID: 4n,
      service: 100,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: validPayload,
    });

    await flushMicrotasks();
    assert.equal(received.length, 1);
    assert.equal(received[0].msg.chatType, "group");
    assert.equal(received[0].msg.chatId, "oc_group_1");
    assert.equal(received[0].msg.userId, "ou_user_1");
    assert.equal(received[0].msg.text, "帮我总结今天变更");

    await received[0].reply.update("正在分析...");
    await received[0].reply.update("正在分析...\n第一部分结果");
    await received[0].reply.finish("最终完整结论");

    const streamReqs = requests.filter((r) => r.url.includes("/elements/content/content"));
    assert.equal(streamReqs.length, 2);
    assert.equal(streamReqs[0].body?.sequence, 1);
    assert.equal(streamReqs[0].body?.content, "正在分析...\n第一部分结果");
    assert.equal(streamReqs[1].body?.sequence, 2);
    assert.equal(streamReqs[1].body?.content, "最终完整结论");

    const finalizeReq = requests.find((r) => r.url.endsWith("/settings"));
    assert.equal(finalizeReq?.body?.sequence, 3);
    const settings = JSON.parse(String(finalizeReq?.body?.settings));
    assert.equal(settings.config.streaming_mode, false);

    await conn.stop();
  });

  it("falls back to interactive Markdown card reply when CardKit lacks permission", async () => {
    const sockets: MockWebSocket[] = [];
    const received: Array<{ msg: InboundMessage; reply: ReplyStreamHandle }> = [];

    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/callback/ws/endpoint")) {
        return makeJsonResponse({
          code: 0,
          data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=101" },
        });
      }
      if (req.url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return makeJsonResponse({ code: 0, tenant_access_token: "t-fb", expire: 7200 });
      }
      if (req.url.endsWith("/open-apis/bot/v3/info")) {
        return makeJsonResponse({ code: 99991672, msg: "no permission" }, 403);
      }
      if (req.url.endsWith("/open-apis/cardkit/v1/cards")) {
        return makeJsonResponse({ code: 99991672, msg: "missing cardkit:card:write" }, 403);
      }
      if (req.url.includes("/open-apis/im/v1/messages/om_p2p_1/reply")) {
        return makeJsonResponse({ code: 0, data: { message_id: "om_fb_reply" } });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });

    const adapter = new FeishuAdapter({
      fetchFn,
      pingIntervalMs: 0,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const conn = adapter.createConnection(makeBotConfig({ appId: "cli_fb", appSecret: "sec_fb" }), {
      onStatusChange: () => {},
      onMessage: async (msg, reply) => {
        received.push({ msg, reply });
      },
    });

    await conn.start();
    await flushMicrotasks();
    sockets[0].open();
    await flushMicrotasks();

    sockets[0].receiveFrame({
      SeqID: 1n,
      LogID: 1n,
      service: 101,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: textEncoder.encode(
        JSON.stringify({
          schema: "2.0",
          header: { event_id: "e_p2p", event_type: FEISHU_EVENT_MESSAGE_RECEIVE },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_p2p" } },
            message: {
              message_id: "om_p2p_1",
              chat_id: "oc_p2p_1",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "你好" }),
            },
          },
        })
      ),
    });

    await flushMicrotasks();
    assert.equal(received.length, 1);

    await received[0].reply.update("流式尝试...");
    await received[0].reply.finish("降级后的最终 Markdown 回复");

    const replyReq = requests.find((r) => r.url.includes("/om_p2p_1/reply"));
    assert.ok(replyReq);
    assert.equal(replyReq.body?.msg_type, "interactive");
    const card = JSON.parse(String(replyReq.body?.content));
    assert.equal(card.schema, "2.0");
    assert.equal(card.body.elements[0].content, "降级后的最终 Markdown 回复");

    await conn.stop();
  });

  it("integrates with createImChannel and WebServer (channels, QR endpoints, proactive send)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-feishu-test-"));
    const sockets: MockWebSocket[] = [];

    const { fetchFn } = createMockFetch((req) => {
      if (req.url.includes("/oauth/v1/app/registration")) {
        const action = req.form?.get("action");
        if (action === "init") return makeJsonResponse({ nonce: "n" });
        if (action === "begin") {
          return makeJsonResponse({
            device_code: "dev_web_1",
            verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=WEB1",
            interval: 1,
          });
        }
        return makeJsonResponse({
          client_id: "cli_web_1",
          client_secret: "sec_web_1",
        });
      }
      if (req.url.endsWith("/callback/ws/endpoint")) {
        return makeJsonResponse({
          code: 0,
          data: { URL: "wss://msg-frontier.feishu.cn/ws/v2?service_id=200" },
        });
      }
      if (req.url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return makeJsonResponse({ code: 0, tenant_access_token: "t-web", expire: 7200 });
      }
      if (req.url.endsWith("/open-apis/bot/v3/info")) {
        return makeJsonResponse({ code: 0, bot: { open_id: "ou_web_bot" } });
      }
      if (req.url.includes("/open-apis/im/v1/messages")) {
        return makeJsonResponse({ code: 0, data: { message_id: "om_proactive_1" } });
      }
      throw new Error(`Unexpected request: ${req.url}`);
    });

    const feishuAdapter = new FeishuAdapter({
      fetchFn,
      pingIntervalMs: 0,
      qrOnboarding: { fetchFn, respectPollInterval: false },
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const channel = createImChannel({
      dataDir: tmpDir,
      adapters: [feishuAdapter],
      autoStartEnabledBots: false,
    });
    const web = createWebServer(channel, { port: 0 });

    try {
      const baseUrl = await web.start();

      // 1. Default registry descriptor check via /api/channels
      const channelsRes = await fetch(`${baseUrl}/api/channels`);
      const channelsData = (await channelsRes.json()) as {
        channels: Array<{
          platform: string;
          displayName: string;
          supportsQrOnboarding: boolean;
          supportsProactiveSend: boolean;
        }>;
      };
      assert.equal(channelsData.channels.length, 1);
      assert.equal(channelsData.channels[0].platform, "feishu");
      assert.equal(channelsData.channels[0].displayName, "飞书");
      assert.equal(channelsData.channels[0].supportsQrOnboarding, true);
      assert.equal(channelsData.channels[0].supportsProactiveSend, true);

      // 2. QR onboarding routes
      const qrGenRes = await fetch(`${baseUrl}/api/channels/feishu/qr/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const qrGen = (await qrGenRes.json()) as { scode: string; authUrl: string };
      assert.equal(qrGen.scode, "dev_web_1");

      const qrStatusRes = await fetch(
        `${baseUrl}/api/channels/feishu/qr/status?scode=${encodeURIComponent(qrGen.scode)}`
      );
      const qrStatus = (await qrStatusRes.json()) as {
        status: string;
        credentials?: Record<string, string>;
      };
      assert.equal(qrStatus.status, "confirmed");
      assert.deepEqual(qrStatus.credentials, {
        appId: "cli_web_1",
        appSecret: "sec_web_1",
      });

      // 3. Create bot, verify secret masking, connect, and send proactive message
      const createRes = await fetch(`${baseUrl}/api/bots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "飞书集成测试",
          platform: "feishu",
          credentials: { appId: "cli_web_1", appSecret: "super-secret-value" },
          workspaceDir: process.cwd(),
          permissionProfile: "readonly",
          enabled: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        bot: { id: string; credentials: Record<string, string> };
      };
      assert.notEqual(created.bot.credentials.appSecret, "super-secret-value");

      await flushMicrotasks();
      assert.equal(sockets.length, 1);
      sockets[0].open();
      await flushMicrotasks();

      const sendRes = await fetch(`${baseUrl}/api/bots/${created.bot.id}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: "ou_target_user",
          type: "text",
          content: "主动推送测试消息",
        }),
      });
      assert.equal(sendRes.status, 200);
      const sent = (await sendRes.json()) as { result: { platform: string; chatId: string } };
      assert.equal(sent.result.platform, "feishu");
      assert.equal(sent.result.chatId, "ou_target_user");
    } finally {
      await channel.stop();
      await web.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("registers FeishuAdapter in default createImChannel() adapters", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-feishu-default-"));
    try {
      const channel = createImChannel({
        dataDir: tmpDir,
        autoStartEnabledBots: false,
      });
      const platforms = channel.registry.listDescriptors().map((d) => d.platform);
      assert.deepEqual(platforms, ["wecom", "dingtalk", "feishu"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
