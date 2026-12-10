import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SessionManager,
  buildWorkspaceSessionId,
  isValidPiSessionId,
} from "../src/runtime/session-manager.js";
import { DataStore } from "../src/store/data-store.js";

describe("SessionManager", () => {
  it("generates session IDs compliant with pi --session-id constraints", () => {
    const samples = [
      buildWorkspaceSessionId(1_700_000_000_000),
      buildWorkspaceSessionId(0),
      buildWorkspaceSessionId(Date.now()),
    ];
    for (const id of samples) {
      assert.ok(isValidPiSessionId(id), `Expected valid session id: ${id}`);
    }
    assert.equal(isValidPiSessionId("-bad"), false);
    assert.equal(isValidPiSessionId("bad-"), false);
    assert.equal(isValidPiSessionId("bad/id"), false);
  });

  it("maintains persistent bindings without idle timeout, enforces exclusivity, and supports unbind", () => {
    let now = 1_700_000_000_000;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-session-test-"));
    const wsA = path.join(tmpDir, "project-a");
    const wsB = path.join(tmpDir, "project-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    try {
      const store = new DataStore(tmpDir);
      const sm = new SessionManager({ store, nowFn: () => now });

      // First message auto-creates and binds a workspace session
      const first = sm.getOrCreateSession("bot_a", "chat_1", wsA);
      assert.equal(first.isNew, true);
      assert.ok(isValidPiSessionId(first.sessionId));

      // Even after 24 hours idle -> still stays bound to the exact same session
      now += 24 * 60 * 60_000;
      const stillSame = sm.getOrCreateSession("bot_a", "chat_1", wsA);
      assert.equal(stillSame.sessionId, first.sessionId);
      assert.equal(stillSame.isNew, false);

      // Another chat on the same project cannot bind an already-occupied session
      const occupied = sm.bindSession("bot_a", "chat_2", wsA, first.sessionId);
      assert.equal(occupied.ok, false);
      if (!occupied.ok) {
        assert.equal(occupied.reason, "occupied");
        assert.equal(occupied.occupiedBy.botConfigId, "bot_a");
        assert.equal(occupied.occupiedBy.chatId, "chat_1");
      }

      // Another bot on the same project also cannot bind the occupied session
      const occupiedOtherBot = sm.bindSession("bot_b", "chat_9", wsA, first.sessionId);
      assert.equal(occupiedOtherBot.ok, false);
      if (!occupiedOtherBot.ok) {
        assert.equal(occupiedOtherBot.reason, "occupied");
      }

      // Re-binding the same session by the same chat reports alreadyBound
      const rebindSelf = sm.bindSession("bot_a", "chat_1", wsA, first.sessionId);
      assert.equal(rebindSelf.ok, true);
      if (rebindSelf.ok) {
        assert.equal(rebindSelf.alreadyBound, true);
      }

      // Unbinding releases the session so chat_2 can bind it
      const unbound = sm.unbindSession("bot_a", "chat_1");
      assert.equal(unbound.unbound, true);
      assert.equal(unbound.previousSessionId, first.sessionId);
      assert.equal(sm.getSession("bot_a", "chat_1"), undefined);

      // Second unbind is a clean no-op
      assert.equal(sm.unbindSession("bot_a", "chat_1").unbound, false);

      const boundByChat2 = sm.bindSession("bot_a", "chat_2", wsA, first.sessionId);
      assert.equal(boundByChat2.ok, true);
      if (boundByChat2.ok) {
        assert.equal(boundByChat2.alreadyBound, false);
        assert.equal(boundByChat2.record.sessionId, first.sessionId);
      }

      // Next message in chat_1 creates a fresh distinct session
      const freshForChat1 = sm.getOrCreateSession("bot_a", "chat_1", wsA);
      assert.equal(freshForChat1.isNew, true);
      assert.notEqual(freshForChat1.sessionId, first.sessionId);

      // Persisted state reloads cleanly from disk
      const reloaded = new SessionManager({ store, nowFn: () => now });
      assert.equal(reloaded.getSession("bot_a", "chat_2", wsA)?.sessionId, first.sessionId);
      assert.equal(
        reloaded.getSession("bot_a", "chat_1", wsA)?.sessionId,
        freshForChat1.sessionId
      );
      assert.equal(reloaded.getSession("bot_a", "chat_1", wsB), undefined);

      // Snapshot cache works per chat & workspace
      reloaded.setBindCandidates("bot_a", "chat_1", wsA, ["s-1", "s-2"]);
      assert.deepEqual(reloaded.getBindCandidates("bot_a", "chat_1", wsA), ["s-1", "s-2"]);
      assert.equal(reloaded.getBindCandidates("bot_a", "chat_1", wsB), undefined);

      // Unbinding all sessions for bot_a leaves other bots untouched
      const botBSession = reloaded.getOrCreateSession("bot_b", "chat_1", wsB);
      const removed = reloaded.unbindBotSessions("bot_a");
      assert.equal(removed, 2);
      assert.equal(reloaded.getSession("bot_a", "chat_1"), undefined);
      assert.equal(reloaded.getSession("bot_a", "chat_2"), undefined);
      assert.equal(reloaded.getBindCandidates("bot_a", "chat_1", wsA), undefined);
      assert.equal(
        reloaded.getSession("bot_b", "chat_1", wsB)?.sessionId,
        botBSession.sessionId
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
