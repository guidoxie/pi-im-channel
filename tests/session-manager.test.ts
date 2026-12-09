import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SessionManager,
  buildPiSessionId,
  isValidPiSessionId,
} from "../src/runtime/session-manager.js";
import { DataStore } from "../src/store/data-store.js";

describe("SessionManager", () => {
  it("generates session IDs compliant with pi --session-id constraints", () => {
    const samples = [
      buildPiSessionId("bot_1", "user@corp.com", 1),
      buildPiSessionId("bot:中文", "wr_group/123", 42),
      buildPiSessionId("---", "___", 1),
    ];
    for (const id of samples) {
      assert.ok(isValidPiSessionId(id), `Expected valid session id: ${id}`);
    }
    assert.equal(isValidPiSessionId("-bad"), false);
    assert.equal(isValidPiSessionId("bad-"), false);
    assert.equal(isValidPiSessionId("bad/id"), false);
  });

  it("reuses active session, rotates after idle timeout, and supports manual reset", () => {
    let now = 1_700_000_000_000;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-session-test-"));
    try {
      const store = new DataStore(tmpDir);
      const sm = new SessionManager({ store, nowFn: () => now });

      const first = sm.getOrCreateSession("bot_a", "chat_1", 30);
      assert.equal(first.generation, 1);
      assert.equal(first.isNew, true);
      assert.equal(first.rotated, false);
      assert.ok(isValidPiSessionId(first.sessionId));

      // 10 minutes later -> still reuses generation 1
      now += 10 * 60_000;
      const second = sm.getOrCreateSession("bot_a", "chat_1", 30);
      assert.equal(second.sessionId, first.sessionId);
      assert.equal(second.generation, 1);
      assert.equal(second.rotated, false);

      // 31 minutes later -> auto rotates to generation 2
      now += 31 * 60_000;
      const third = sm.getOrCreateSession("bot_a", "chat_1", 30);
      assert.equal(third.generation, 2);
      assert.equal(third.rotated, true);
      assert.notEqual(third.sessionId, first.sessionId);

      // Manual /new reset -> rotates to generation 3
      const reset = sm.resetSession("bot_a", "chat_1");
      assert.equal(reset.generation, 3);
      assert.equal(reset.rotated, true);
      assert.notEqual(reset.sessionId, third.sessionId);

      // Reload from disk -> preserves generation 3
      const reloaded = new SessionManager({ store, nowFn: () => now });
      const persisted = reloaded.getOrCreateSession("bot_a", "chat_1", 30);
      assert.equal(persisted.generation, 3);
      assert.equal(persisted.sessionId, reset.sessionId);

      // Rotate all sessions for bot_a only (e.g. when workspaceDir changes)
      reloaded.getOrCreateSession("bot_a", "chat_2", 30);
      const otherBot = reloaded.getOrCreateSession("bot_b", "chat_1", 30);
      const count = reloaded.rotateBotSessions("bot_a");
      assert.equal(count, 2);

      assert.equal(reloaded.getOrCreateSession("bot_a", "chat_1", 30).generation, 4);
      assert.equal(reloaded.getOrCreateSession("bot_a", "chat_2", 30).generation, 2);
      // Other bot unaffected
      assert.equal(reloaded.getOrCreateSession("bot_b", "chat_1", 30).sessionId, otherBot.sessionId);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
