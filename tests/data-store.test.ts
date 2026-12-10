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
        welcomeMessage: "欢迎",
        enabled: true,
      });

      const feishuBot = store.createBot({
        name: "飞书研发助手",
        platform: "feishu",
        credentials: { appId: "cli_1", appSecret: "sec_1" },
        workspaceDir: tmpDir,
        permissionProfile: "scripts",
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
        source: "im",
        chatType: "group",
        chatId: "grp_1",
        userId: "u2",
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

  it("filters run logs by group/user/status/keyword and computes group & person facets", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-facets-test-"));
    try {
      const store = new DataStore(tmpDir);
      store.appendRunLog({
        id: "l1",
        botConfigId: "bot_x",
        platform: "wecom",
        source: "im",
        chatType: "group",
        chatId: "grp_alpha",
        userId: "alice",
        sessionId: "s1",
        prompt: "群里问部署流程",
        reply: "部署请看 docs/deploy.md",
        toolsUsed: ["read"],
        durationMs: 200,
        status: "ok",
        createdAt: "2026-01-02T10:00:00.000Z",
      });
      store.appendRunLog({
        id: "l2",
        botConfigId: "bot_x",
        platform: "wecom",
        source: "im",
        chatType: "group",
        chatId: "grp_alpha",
        userId: "bob",
        sessionId: "s1",
        prompt: "帮我检查脚本",
        reply: "",
        toolsUsed: [],
        durationMs: 90,
        status: "error",
        error: "permission denied",
        createdAt: "2026-01-02T10:05:00.000Z",
      });
      store.appendRunLog({
        id: "l3",
        botConfigId: "bot_x",
        platform: "wecom",
        source: "im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        sessionId: "s2",
        prompt: "单聊查一下配置",
        reply: "配置在 config.json",
        toolsUsed: ["grep"],
        durationMs: 150,
        status: "ok",
        createdAt: "2026-01-02T10:10:00.000Z",
      });

      assert.equal(store.listRunLogs({ botConfigId: "bot_x", chatType: "group" }).length, 2);
      assert.equal(
        store.listRunLogs({ botConfigId: "bot_x", chatType: "group", chatId: "grp_alpha", userId: "alice" })
          .length,
        1
      );
      assert.equal(store.listRunLogs({ botConfigId: "bot_x", userId: "alice" }).length, 2);
      assert.equal(store.listRunLogs({ botConfigId: "bot_x", status: "error" }).length, 1);
      assert.equal(store.listRunLogs({ botConfigId: "bot_x", keyword: "config.json" }).length, 1);

      const facets = store.getRunLogFacets("bot_x");
      assert.deepEqual(facets.counts, { all: 3, group: 2, single: 1, error: 1 });
      assert.equal(facets.groups.length, 1);
      assert.equal(facets.groups[0].chatId, "grp_alpha");
      assert.deepEqual(facets.groups[0].users.sort(), ["alice", "bob"]);
      assert.equal(facets.groups[0].errorCount, 1);

      assert.equal(facets.users.length, 2);
      const alice = facets.users.find((u) => u.userId === "alice");
      assert.ok(alice);
      assert.equal(alice.singleCount, 1);
      assert.equal(alice.groupCount, 1);
      assert.equal(alice.count, 2);

      const summary = store.getBotRunLogSummary("bot_x");
      assert.equal(summary.total, 3);
      assert.equal(summary.distinctGroups, 1);
      assert.equal(summary.distinctUsers, 2);
      assert.equal(summary.lastActiveAt, "2026-01-02T10:10:00.000Z");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds bot conversation tree grouped by peer and session with chronological messages", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-conv-tree-"));
    try {
      const store = new DataStore(tmpDir);
      store.appendRunLog({
        id: "m1",
        botConfigId: "bot_chat",
        platform: "wecom",
        source: "im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        sessionId: "im-abc-g1",
        prompt: "第一轮你好",
        reply: "你好！",
        toolsUsed: [],
        durationMs: 100,
        status: "ok",
        createdAt: "2026-01-03T09:00:00.000Z",
      });
      store.appendRunLog({
        id: "m2",
        botConfigId: "bot_chat",
        platform: "wecom",
        source: "im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        sessionId: "im-abc-g2",
        prompt: "/new",
        reply: "已开启新会话",
        toolsUsed: [],
        durationMs: 0,
        status: "reset",
        createdAt: "2026-01-03T09:10:00.000Z",
      });
      store.appendRunLog({
        id: "m3",
        botConfigId: "bot_chat",
        platform: "wecom",
        source: "im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        sessionId: "im-abc-g2",
        prompt: "查一下发布文档",
        reply: "发布文档在 docs/release.md",
        toolsUsed: ["read"],
        durationMs: 250,
        status: "ok",
        createdAt: "2026-01-03T09:11:00.000Z",
      });
      store.appendRunLog({
        id: "m4",
        botConfigId: "bot_chat",
        platform: "wecom",
        source: "im",
        chatType: "group",
        chatId: "grp_dev",
        userId: "bob",
        sessionId: "im-grp-g1",
        prompt: "群里问一下测试命令",
        reply: "执行 npm test",
        toolsUsed: ["read"],
        durationMs: 180,
        status: "ok",
        createdAt: "2026-01-03T09:20:00.000Z",
      });

      const tree = store.getBotConversationsTree("bot_chat");
      assert.deepEqual(tree.counts, { all: 2, group: 1, single: 1 });
      assert.equal(tree.conversations.length, 2);
      // Most recently active peer first
      assert.equal(tree.conversations[0].key, "group:grp_dev");
      assert.equal(tree.conversations[1].key, "single:alice");
      assert.equal(tree.conversations[1].sessions.length, 2);
      // Newest session first, title ignores /new reset
      assert.equal(tree.conversations[1].sessions[0].sessionId, "im-abc-g2");
      assert.equal(tree.conversations[1].sessions[0].title, "查一下发布文档");
      assert.equal(tree.conversations[1].sessions[0].hasReset, true);
      assert.equal(tree.conversations[1].sessions[0].turnCount, 1);

      // Keyword search inside message content narrows sessions accurately
      const searched = store.getBotConversationsTree("bot_chat", { keyword: "release.md" });
      assert.equal(searched.conversations.length, 1);
      assert.equal(searched.conversations[0].sessions.length, 1);
      assert.equal(searched.conversations[0].sessions[0].sessionId, "im-abc-g2");

      // Chronological messages for a session (oldest -> newest)
      const msgs = store.listSessionMessages({
        botConfigId: "bot_chat",
        chatType: "single",
        chatId: "alice",
        sessionId: "im-abc-g2",
      });
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0].id, "m2");
      assert.equal(msgs[1].id, "m3");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("groups session directories by canonical workspaceDir rather than botConfigId", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-ws-sessions-"));
    const wsA = path.join(tmpDir, "repo-alpha");
    const wsB = path.join(tmpDir, "repo-beta");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    try {
      const store = new DataStore(path.join(tmpDir, "data"));
      const dirA1 = store.getWorkspaceSessionDir(wsA);
      const dirA2 = store.getWorkspaceSessionDir(`${wsA}/.`);
      const dirB = store.getWorkspaceSessionDir(wsB);

      assert.equal(dirA1, dirA2);
      assert.notEqual(dirA1, dirB);
      assert.ok(fs.existsSync(dirA1));
      assert.ok(fs.existsSync(dirB));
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
