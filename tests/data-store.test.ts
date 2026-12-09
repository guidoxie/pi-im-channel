import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DataStore, inspectWorkspaceDir } from "../src/store/data-store.js";

describe("DataStore", () => {
  it("persists multi-platform bot configs and supports CRUD operations", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-store-test-"));
    try {
      const store = new DataStore(tmpDir);
      const wecomBot = store.createBot({
        name: "企微知识库",
        platform: "wecom",
        credentials: { botId: "b1", secret: "s1" },
        workspaceDir: tmpDir,
        permissionProfile: "readonly",
        sessionIdleMinutes: 30,
        welcomeMessage: "欢迎",
        enabled: true,
      });

      const feishuBot = store.createBot({
        name: "飞书研发助手",
        platform: "feishu",
        credentials: { appId: "cli_1", appSecret: "sec_1" },
        workspaceDir: tmpDir,
        permissionProfile: "scripts",
        sessionIdleMinutes: 45,
        welcomeMessage: "你好",
        enabled: false,
      });

      assert.equal(store.listBots().length, 2);
      assert.equal(store.getBot(wecomBot.id)?.platform, "wecom");
      assert.equal(store.getBot(feishuBot.id)?.platform, "feishu");

      const updated = store.updateBot(wecomBot.id, {
        permissionProfile: "workspace_rw",
        model: "anthropic/claude-sonnet-4",
      });
      assert.equal(updated.permissionProfile, "workspace_rw");
      assert.equal(updated.model, "anthropic/claude-sonnet-4");

      assert.equal(store.deleteBot(feishuBot.id), true);
      assert.equal(store.listBots().length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes and reads JSONL run logs with bot filtering", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-logs-test-"));
    try {
      const store = new DataStore(tmpDir);
      store.appendRunLog({
        id: "log_1",
        botConfigId: "bot_a",
        platform: "wecom",
        source: "im",
        chatType: "single",
        chatId: "u1",
        userId: "u1",
        sessionId: "im-1-g1",
        prompt: "第一个问题",
        reply: "第一个回答",
        toolsUsed: ["read"],
        durationMs: 120,
        status: "ok",
        createdAt: "2026-01-01T10:00:00.000Z",
      });
      store.appendRunLog({
        id: "log_2",
        botConfigId: "bot_b",
        platform: "feishu",
        source: "debug",
        chatType: "debug",
        chatId: "web-debug",
        userId: "local",
        sessionId: "im-2-g1",
        prompt: "第二个问题",
        reply: "第二个回答",
        toolsUsed: [],
        durationMs: 80,
        status: "ok",
        createdAt: "2026-01-01T10:05:00.000Z",
      });

      const all = store.listRunLogs();
      assert.equal(all.length, 2);
      assert.equal(all[0].id, "log_2"); // newest first

      const onlyA = store.listRunLogs({ botConfigId: "bot_a" });
      assert.equal(onlyA.length, 1);
      assert.equal(onlyA[0].id, "log_1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("inspects the built-in examples/sample-qa-project workspace accurately", () => {
    const sampleDir = path.resolve(process.cwd(), "examples/sample-qa-project");
    const info = inspectWorkspaceDir(sampleDir);

    assert.equal(info.exists, true);
    assert.equal(info.isDirectory, true);
    assert.equal(info.hasAgentsMd, true);
    assert.equal(info.hasClaudeMd, false);
    assert.ok(info.markdownFileCount >= 2);
    assert.deepEqual(info.scripts, ["check_sample.py"]);
  });
});
