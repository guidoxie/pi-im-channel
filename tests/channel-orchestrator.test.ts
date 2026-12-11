import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ChannelSendError,
  PiCliRunner,
  WeComAdapter,
  buildPiCliArgs,
  buildWorkspaceSessionDirName,
  canonicalizeWorkspaceDir,
  createImChannel,
  formatWeComError,
  listPiSessionsInDir,
  stripWeComMentions,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentRunner,
  type BotConfig,
  type ChannelAdapter,
  type ChannelCallbacks,
  type InboundMessage,
  type OutboundMessage,
  type OutboundMessageTarget,
  type ReplyStreamHandle,
  type WorkspaceSessionSummary,
} from "../src/lib.js";
import { createWebServer } from "../src/web/index.js";

class MockAdapter implements ChannelAdapter {
  readonly platform = "mock-im";
  readonly displayName = "模拟 IM";
  readonly supportsProactiveSend = true;
  readonly credentialFields = [
    { key: "appId", label: "App ID", type: "text" as const, required: true },
    { key: "appSecret", label: "App Secret", type: "password" as const, required: true },
  ];

  private callbacksByBot = new Map<string, ChannelCallbacks>();
  readonly sentMessages: Array<{
    botId: string;
    target: OutboundMessageTarget;
    message: OutboundMessage;
  }> = [];
  shouldFailSend = false;

  validateCredentials(credentials: Record<string, string>): string | null {
    if (!credentials.appId || !credentials.appSecret) {
      return "缺少 appId 或 appSecret";
    }
    return null;
  }

  createConnection(bot: BotConfig, callbacks: ChannelCallbacks) {
    this.callbacksByBot.set(bot.id, callbacks);
    return {
      start: () => {
        callbacks.onStatusChange({ state: "connected" });
      },
      stop: () => {
        callbacks.onStatusChange({ state: "stopped" });
      },
      sendMessage: async (target: OutboundMessageTarget, message: OutboundMessage) => {
        if (this.shouldFailSend) {
          throw new Error("simulated upstream send error");
        }
        this.sentMessages.push({ botId: bot.id, target, message });
        return { raw: { errcode: 0, errmsg: "ok" } };
      },
    };
  }

  async simulateMessage(msg: InboundMessage): Promise<{
    updates: string[];
    finished?: string;
    failed?: string;
  }> {
    const cb = this.callbacksByBot.get(msg.botConfigId);
    assert.ok(cb, `No connection callbacks for bot ${msg.botConfigId}`);

    const updates: string[] = [];
    let finished: string | undefined;
    let failed: string | undefined;

    const reply: ReplyStreamHandle = {
      update: (content) => {
        updates.push(content);
      },
      finish: (content) => {
        finished = content;
      },
      fail: (err) => {
        failed = err;
      },
    };

    await cb.onMessage(msg, reply);
    return { updates, finished, failed };
  }
}

class MockAgentRunner implements AgentRunner {
  readonly name = "mock-pi-agent-core";
  readonly seenSessions: string[] = [];
  readonly seenWorkspaces: string[] = [];
  readonly seenAppendSystemPrompts: Array<string | undefined> = [];
  shouldThrow = false;
  private tickMs = 1_700_000_000_000;
  private readonly sessionsByWorkspace = new Map<string, Map<string, WorkspaceSessionSummary>>();

  async checkHealth() {
    return { ok: true, detail: "mock runner healthy" };
  }

  listSessions(workspaceDir: string): WorkspaceSessionSummary[] {
    const key = canonicalizeWorkspaceDir(workspaceDir);
    const map = this.sessionsByWorkspace.get(key);
    if (!map) return [];
    return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const canonicalWs = canonicalizeWorkspaceDir(req.bot.workspaceDir);
    this.seenSessions.push(req.sessionId);
    this.seenWorkspaces.push(canonicalWs);
    this.seenAppendSystemPrompts.push(req.appendSystemPrompt);
    if (this.shouldThrow) {
      throw new Error("simulated runner failure");
    }
    req.onToolStart?.("read", { path: "docs/faq.md" });
    req.onToolEnd?.("read", false);
    const replyText = `回答：${req.prompt}`;
    req.onTextDelta?.("回答：", "回答：");
    req.onTextDelta?.(req.prompt, replyText);

    // Runner owns its own session storage (in-memory here, no filesystem sessionDir needed)
    this.tickMs += 60_000;
    let wsMap = this.sessionsByWorkspace.get(canonicalWs);
    if (!wsMap) {
      wsMap = new Map();
      this.sessionsByWorkspace.set(canonicalWs, wsMap);
    }
    const existing = wsMap.get(req.sessionId);
    if (existing) {
      existing.turnCount += 1;
      existing.updatedAt = this.tickMs;
      existing.lastUserMessage = req.prompt;
      existing.lastAssistantMessage = replyText;
    } else {
      wsMap.set(req.sessionId, {
        sessionId: req.sessionId,
        title: req.prompt,
        turnCount: 1,
        createdAt: this.tickMs,
        updatedAt: this.tickMs,
        lastUserMessage: req.prompt,
        lastAssistantMessage: replyText,
      });
    }

    return {
      text: replyText,
      toolsUsed: ["read"],
      durationMs: 15,
      stopReason: "stop",
    };
  }
}

describe("ChannelOrchestrator & dual-sided pluggable architecture", () => {
  it("orchestrates end-to-end IM messaging, /new reset, error handling, and Web API masking", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-orch-test-"));
    const adapter = new MockAdapter();
    const runner = new MockAgentRunner();

    const app = createImChannel({
      adapters: [adapter],
      runner,
      dataDir: tmpDir,
      streamThrottleMs: 0,
      autoStartEnabledBots: false,
    });
    const webServer = createWebServer(app, { port: 0 });

    try {
      const url = await webServer.start();
      await app.start();
      assert.ok(url);

      const bot = app.store.createBot({
        name: "测试机器人",
        platform: "mock-im",
        credentials: { appId: "app_123", appSecret: "super_secret_token_999" },
        workspaceDir: path.resolve(process.cwd(), "examples/sample-qa-project"),
        permissionProfile: "readonly",
        welcomeMessage: "hi",
        enabled: true,
      });

      await app.channelManager.startBot(bot.id);
      assert.equal(app.channelManager.getStatus(bot.id).state, "connected");

      // 1. Normal IM message
      const first = await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "user_001",
        userId: "user_001",
        text: "默认端口是多少？",
      });
      assert.equal(first.finished, "回答：默认端口是多少？");
      assert.equal(first.failed, undefined);
      assert.ok(first.updates.some((u) => u.includes("read")));
      assert.ok(runner.seenAppendSystemPrompts[0]?.includes("/new"));
      assert.ok(runner.seenAppendSystemPrompts[0]?.includes("/bind"));
      assert.ok(runner.seenAppendSystemPrompts[0]?.includes("/unbind"));
      assert.equal(runner.seenAppendSystemPrompts[0]?.includes("/reset"), false);
      assert.equal(runner.seenAppendSystemPrompts[0]?.includes("空闲超过"), false);
      assert.ok(runner.seenAppendSystemPrompts[0]?.includes("相对路径"));

      // 2. Follow-up reuses same sessionId
      await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "user_001",
        userId: "user_001",
        text: "还有其他说明吗？",
      });
      assert.equal(runner.seenSessions.length, 2);
      assert.equal(runner.seenSessions[0], runner.seenSessions[1]);

      // 3. /new resets session
      const resetRes = await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "user_001",
        userId: "user_001",
        text: "/new",
      });
      assert.ok(resetRes.finished?.includes("已开启新会话"));

      // 4. Next message uses new sessionId
      await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "user_001",
        userId: "user_001",
        text: "新话题",
      });
      assert.equal(runner.seenSessions.length, 3);
      assert.notEqual(runner.seenSessions[2], runner.seenSessions[1]);

      // 5. Runner error calls fail cleanly
      runner.shouldThrow = true;
      const errRes = await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "group",
        chatId: "group_1",
        userId: "user_002",
        text: "触发异常",
      });
      assert.ok(errRes.failed?.includes("simulated runner failure"));
      runner.shouldThrow = false;

      // 6. Verify Web API health, channels, masked credentials, and logs
      const healthRes = await fetch(`${url}/api/health`).then((r) => r.json());
      assert.equal(healthRes.ok, true);
      assert.equal(healthRes.runner.name, "mock-pi-agent-core");
      assert.equal(healthRes.channels[0].platform, "mock-im");

      const botsRes = await fetch(`${url}/api/bots`).then((r) => r.json());
      assert.equal(botsRes.bots.length, 1);
      assert.equal(botsRes.bots[0].credentials.appId, "app_123");
      assert.notEqual(botsRes.bots[0].credentials.appSecret, "super_secret_token_999");
      assert.ok(botsRes.bots[0].credentials.appSecret.includes("***"));

      const logsRes = await fetch(`${url}/api/logs?botConfigId=${bot.id}`).then((r) => r.json());
      assert.equal(logsRes.logs.length, 5);
    } finally {
      await app.stop();
      await webServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports extensible custom commands and injects them into model system prompt", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-cmd-test-"));
    const adapter = new MockAdapter();
    const runner = new MockAgentRunner();

    const app = createImChannel({
      adapters: [adapter],
      runner,
      dataDir: tmpDir,
      autoStartEnabledBots: false,
      commands: [
        {
          command: "/ping",
          aliases: ["/p"],
          description: "检查机器人连通性",
          execute: (ctx) => ({
            reply: `pong:${ctx.args || "ok"}`,
          }),
        },
      ],
    });

    try {
      const bot = app.store.createBot({
        name: "命令扩展测试",
        platform: "mock-im",
        credentials: { appId: "a", appSecret: "b" },
        workspaceDir: path.resolve(process.cwd(), "examples/sample-qa-project"),
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: true,
      });

      await app.channelManager.startBot(bot.id);

      // Register another command dynamically at runtime
      app.orchestrator.registerCommand({
        command: "/whoami",
        description: "查看当前会话用户",
        execute: (ctx) => ({
          reply: `user=${ctx.userId},total=${ctx.commands.length}`,
        }),
      });

      // Execute custom commands directly
      const pingRes = await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "u1",
        userId: "u1",
        text: "/p hello",
      });
      assert.equal(pingRes.finished, "pong:hello");

      const whoRes = await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "u1",
        userId: "u1",
        text: "/whoami",
      });
      assert.equal(whoRes.finished, "user=u1,total=5");

      // Normal message receives all registered commands in appendSystemPrompt
      await adapter.simulateMessage({
        botConfigId: bot.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "u1",
        userId: "u1",
        text: "你有哪些内置命令？",
      });

      const injected = runner.seenAppendSystemPrompts[0] ?? "";
      assert.ok(injected.includes("/new"));
      assert.ok(injected.includes("/ping"));
      assert.ok(injected.includes("/whoami"));
      assert.equal(injected.includes("pi-im-channel"), false);

      // Verify PiCliRunner forwards appendSystemPrompt via --append-system-prompt
      const cliArgs = buildPiCliArgs(
        {
          bot,
          sessionId: "s-abc123-001",
          prompt: "有哪些命令",
          appendSystemPrompt: injected,
        },
        "/tmp/guard-extension.js",
        tmpDir
      );
      const flagIdx = cliArgs.indexOf("--append-system-prompt");
      assert.ok(flagIdx !== -1);
      assert.equal(cliArgs[flagIdx + 1], injected);
      const sessionDirIdx = cliArgs.indexOf("--session-dir");
      assert.ok(sessionDirIdx !== -1);
      assert.equal(cliArgs[sessionDirIdx + 1], tmpDir);
    } finally {
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("strips WeCom group @mentions properly", () => {
    assert.equal(stripWeComMentions("@项目助手\u2005你好请问FAQ在哪", "group"), "你好请问FAQ在哪");
    assert.equal(stripWeComMentions("@Bot 请查一下配置", "group"), "请查一下配置");
    assert.equal(stripWeComMentions("@someone keep in single", "single"), "@someone keep in single");
  });

  it("formats raw WeCom ack error frames clearly instead of [object Object]", () => {
    const msg846607 = formatWeComError({
      headers: { req_id: "aibot_send_msg_1" },
      errcode: 846607,
      errmsg: "aibot send msg frequency limit exceeded",
    });
    assert.ok(msg846607.includes("846607"));
    assert.ok(msg846607.includes("发过消息"));
    assert.equal(msg846607.includes("[object Object]"), false);

    const generic = formatWeComError({ errcode: 40003, errmsg: "invalid userid" });
    assert.ok(generic.includes("errcode=40003"));
    assert.ok(generic.includes("invalid userid"));
  });

  it("supports proactive outbound messaging via TS API and HTTP POST /api/bots/:id/send", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-send-test-"));
    const adapter = new MockAdapter();
    const readonlyPlatformAdapter: ChannelAdapter = {
      platform: "passive-im",
      displayName: "仅被动回复平台",
      credentialFields: [],
      validateCredentials: () => null,
      createConnection: (_bot, callbacks) => ({
        start: () => callbacks.onStatusChange({ state: "connected" }),
        stop: () => callbacks.onStatusChange({ state: "stopped" }),
      }),
    };
    const runner = new MockAgentRunner();

    assert.equal(new WeComAdapter().supportsProactiveSend, true);

    const app = createImChannel({
      adapters: [adapter, readonlyPlatformAdapter],
      runner,
      dataDir: tmpDir,
      autoStartEnabledBots: false,
    });
    const webServer = createWebServer(app, { port: 0 });

    try {
      const url = await webServer.start();

      const bot = app.store.createBot({
        name: "主动推送测试机器人",
        platform: "mock-im",
        credentials: { appId: "app_1", appSecret: "sec_1" },
        workspaceDir: path.resolve(process.cwd(), "examples/sample-qa-project"),
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: false,
      });

      const passiveBot = app.store.createBot({
        name: "被动平台机器人",
        platform: "passive-im",
        credentials: {},
        workspaceDir: path.resolve(process.cwd(), "examples/sample-qa-project"),
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: true,
      });

      // Channel descriptor and serialized bots expose supportsProactiveSend
      const channelsRes = await fetch(`${url}/api/channels`).then((r) => r.json());
      const mockDesc = channelsRes.channels.find((c: { platform: string }) => c.platform === "mock-im");
      const passiveDesc = channelsRes.channels.find(
        (c: { platform: string }) => c.platform === "passive-im"
      );
      assert.equal(mockDesc.supportsProactiveSend, true);
      assert.equal(passiveDesc.supportsProactiveSend, false);

      // Sending while stopped returns 409 / NOT_CONNECTED
      await assert.rejects(
        () => app.sendMessage(bot.id, { chatId: "user_1", content: "hello" }),
        (err: unknown) => err instanceof ChannelSendError && err.code === "NOT_CONNECTED"
      );
      const offlineHttp = await fetch(`${url}/api/bots/${bot.id}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "user_1", content: "hello" }),
      });
      assert.equal(offlineHttp.status, 409);

      // Start both bots
      await app.channelManager.startBot(bot.id);
      await app.channelManager.startBot(passiveBot.id);

      // 1. TS library API sendMessage
      const tsRes = await app.sendMessage(bot.id, {
        chatId: "group_ops",
        chatType: "group",
        type: "markdown",
        content: "**构建成功**\n全部检查通过",
      });
      assert.equal(tsRes.botConfigId, bot.id);
      assert.equal(tsRes.platform, "mock-im");
      assert.equal(tsRes.chatId, "group_ops");
      assert.equal(tsRes.chatType, "group");
      assert.equal(tsRes.type, "markdown");
      assert.ok(tsRes.sentAt);
      assert.equal(adapter.sentMessages.length, 1);
      assert.deepEqual(adapter.sentMessages[0].target, { chatId: "group_ops", chatType: "group" });

      // 2. Local HTTP API POST /api/bots/:id/send
      const okHttp = await fetch(`${url}/api/bots/${bot.id}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: "user_alice",
          chatType: "single",
          type: "text",
          content: "定时日报已生成",
        }),
      });
      assert.equal(okHttp.status, 200);
      const okBody = await okHttp.json();
      assert.equal(okBody.ok, true);
      assert.equal(okBody.result.chatId, "user_alice");
      assert.equal(okBody.result.type, "text");
      assert.equal(adapter.sentMessages.length, 2);

      // 3. Validation errors -> 400
      const badReq = await fetch(`${url}/api/bots/${bot.id}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "", content: "hi" }),
      });
      assert.equal(badReq.status, 400);

      const badType = await fetch(`${url}/api/bots/${bot.id}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "user_alice", type: "image", content: "hi" }),
      });
      assert.equal(badType.status, 400);

      // 4. Unknown bot -> 404
      const notFound = await fetch(`${url}/api/bots/nonexistent/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "user_alice", content: "hi" }),
      });
      assert.equal(notFound.status, 404);

      // 5. Unsupported platform -> 400 / NOT_SUPPORTED
      const unsupported = await fetch(`${url}/api/bots/${passiveBot.id}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "user_alice", content: "hi" }),
      });
      assert.equal(unsupported.status, 400);

      // 6. Upstream failure -> 502 / SEND_FAILED
      adapter.shouldFailSend = true;
      const upstreamErr = await fetch(`${url}/api/bots/${bot.id}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "user_alice", content: "hi" }),
      });
      assert.equal(upstreamErr.status, 502);
      adapter.shouldFailSend = false;
    } finally {
      await app.stop();
      await webServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports /bind and /unbind across project sessions with local summaries and exclusivity", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-bind-test-"));
    const adapter = new MockAdapter();
    const runner = new MockAgentRunner();
    const workspaceDir = path.resolve(process.cwd(), "examples/sample-qa-project");

    const app = createImChannel({
      adapters: [adapter],
      runner,
      dataDir: tmpDir,
      streamThrottleMs: 0,
      autoStartEnabledBots: false,
    });
    const webServer = createWebServer(app, { port: 0 });

    try {
      const url = await webServer.start();

      // Two bots pointing at the same workspace share one project session pool
      const botA = app.store.createBot({
        name: "项目助手A",
        platform: "mock-im",
        credentials: { appId: "a", appSecret: "sa" },
        workspaceDir,
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: true,
      });
      const botB = app.store.createBot({
        name: "项目助手B",
        platform: "mock-im",
        credentials: { appId: "b", appSecret: "sb" },
        workspaceDir,
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: true,
      });

      await app.channelManager.startBot(botA.id);
      await app.channelManager.startBot(botB.id);

      // /bind before any sessions exist
      const emptyBind = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/bind",
      });
      assert.ok(emptyBind.finished?.includes("暂无历史会话"));

      // /unbind when not bound
      const emptyUnbind = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/unbind",
      });
      assert.ok(emptyUnbind.finished?.includes("未绑定任何会话"));

      // Chat 1 creates Session 1 with 2 turns
      await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "排查登录接口超时问题",
      });
      await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "请再看一下超时配置默认值",
      });
      const session1Id = runner.seenSessions[0];
      assert.equal(runner.seenSessions[1], session1Id);

      // /new releases Session 1, next message creates Session 2
      await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/new",
      });
      await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "整理发布清单文档",
      });
      const session2Id = runner.seenSessions[2];
      assert.notEqual(session2Id, session1Id);

      // /bind lists sessions without showing session IDs, newest first, marks [当前]
      const listRes = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/bind",
      });
      const listText = listRes.finished ?? "";
      assert.ok(listText.includes("当前已绑定会话：整理发布清单文档"));
      assert.ok(listText.includes("1. 整理发布清单文档（1轮"));
      assert.ok(listText.includes("[当前]"));
      assert.ok(listText.includes("2. 排查登录接口超时问题（2轮"));
      assert.equal(listText.includes(session1Id), false);
      assert.equal(listText.includes(session2Id), false);

      // Another bot on the same workspace sees Session 2 as [已占用] and is rejected when trying to bind it
      const botBList = await adapter.simulateMessage({
        botConfigId: botB.id,
        platform: "mock-im",
        chatType: "group",
        chatId: "grp_dev",
        userId: "bob",
        text: "/bind",
      });
      assert.ok(botBList.finished?.includes("1. 整理发布清单文档"));
      assert.ok(botBList.finished?.includes("[已占用]"));

      const occupiedAttempt = await adapter.simulateMessage({
        botConfigId: botB.id,
        platform: "mock-im",
        chatType: "group",
        chatId: "grp_dev",
        userId: "bob",
        text: "/bind 1",
      });
      assert.ok(occupiedAttempt.finished?.includes("已被其他对话绑定"));

      // Bot B binds free Session 1 (index 2) and receives local summary with last Q&A preview
      const bindOk = await adapter.simulateMessage({
        botConfigId: botB.id,
        platform: "mock-im",
        chatType: "group",
        chatId: "grp_dev",
        userId: "bob",
        text: "/bind 2",
      });
      const bindOkText = bindOk.finished ?? "";
      assert.ok(bindOkText.includes("已切换到会话：排查登录接口超时问题"));
      assert.ok(bindOkText.includes("轮数：2 轮"));
      assert.ok(bindOkText.includes("最近提问：请再看一下超时配置默认值"));
      assert.ok(bindOkText.includes("最近回复：回答：请再看一下超时配置默认值"));

      // Continuing conversation in Bot B uses Session 1 on the same canonical workspace
      await adapter.simulateMessage({
        botConfigId: botB.id,
        platform: "mock-im",
        chatType: "group",
        chatId: "grp_dev",
        userId: "bob",
        text: "接着排查重试次数",
      });
      assert.equal(runner.seenSessions[3], session1Id);
      assert.equal(runner.seenWorkspaces[3], runner.seenWorkspaces[0]);

      // Alice unbinds Session 2, then deletes Bot B via Web API -> releases Session 1 as well
      const unbindRes = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/unbind",
      });
      assert.ok(unbindRes.finished?.includes("已解除当前会话绑定"));

      const delRes = await fetch(`${url}/api/bots/${botB.id}`, { method: "DELETE" });
      assert.equal(delRes.status, 200);

      // Now Alice can bind Session 1 again without conflict
      await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/bind",
      });
      const rebindSession1 = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/bind 1",
      });
      assert.ok(rebindSession1.finished?.includes("已切换到会话：排查登录接口超时问题"));
      assert.ok(rebindSession1.finished?.includes("轮数：3 轮"));
      assert.ok(rebindSession1.finished?.includes("最近提问：接着排查重试次数"));
    } finally {
      await app.stop();
      await webServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses pi JSONL session files including session_info names and skipping empty tool assistant messages", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-jsonl-list-"));
    try {
      const f1 = path.join(tmpDir, "2026-12-09T10-00-00-000Z_s-alpha.jsonl");
      fs.writeFileSync(
        f1,
        [
          JSON.stringify({
            type: "session",
            version: 3,
            id: "s-alpha",
            timestamp: "2026-12-09T10:00:00.000Z",
            cwd: "/tmp/proj",
          }),
          JSON.stringify({
            type: "session_info",
            name: "自定义会话名称",
            timestamp: "2026-12-09T10:01:00.000Z",
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-09T10:02:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "第一轮问题" }] },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-09T10:02:10.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "第一轮最终回答" }] },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-09T10:02:20.000Z",
            message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
          }),
          "not valid json line",
        ].join("\n") + "\n",
        "utf8"
      );

      const list = listPiSessionsInDir(tmpDir);
      assert.equal(list.length, 1);
      assert.equal(list[0].sessionId, "s-alpha");
      assert.equal(list[0].title, "自定义会话名称");
      assert.equal(list[0].turnCount, 1);
      assert.equal(list[0].lastUserMessage, "第一轮问题");
      assert.equal(list[0].lastAssistantMessage, "第一轮最终回答");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("lets PiCliRunner own workspace session directory resolution and listing", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-runner-storage-"));
    const wsA = path.join(tmpDir, "repo-alpha");
    const wsB = path.join(tmpDir, "repo-beta");
    const sessionsRoot = path.join(tmpDir, "custom-sessions");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    try {
      const piRunner = new PiCliRunner({ sessionsRootDir: sessionsRoot });
      const dirA1 = piRunner.getWorkspaceSessionDir(wsA);
      const dirA2 = piRunner.getWorkspaceSessionDir(`${wsA}/.`);
      const dirB = piRunner.getWorkspaceSessionDir(wsB);

      assert.equal(dirA1, dirA2);
      assert.notEqual(dirA1, dirB);
      assert.ok(dirA1.startsWith(sessionsRoot));
      assert.equal(
        path.basename(dirA1),
        `--${canonicalizeWorkspaceDir(wsA).replace(/^[/\\]+/, "").replace(/[/\\:*?"<>|\x00-\x1f]/g, "-")}--`
      );
      assert.deepEqual(piRunner.listSessions(wsA), []);

      fs.mkdirSync(dirA1, { recursive: true });
      fs.writeFileSync(
        path.join(dirA1, "s-one.jsonl"),
        [
          JSON.stringify({
            type: "session",
            version: 3,
            id: "s-one",
            timestamp: "2026-12-10T01:00:00.000Z",
            cwd: wsA,
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-10T01:01:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "测试 Runner 自主存储" }] },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      const listedA = piRunner.listSessions(wsA);
      assert.equal(listedA.length, 1);
      assert.equal(listedA[0].sessionId, "s-one");
      assert.equal(listedA[0].title, "测试 Runner 自主存储");
      assert.deepEqual(piRunner.listSessions(wsB), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("formats workspace session directory names in pi native style with Unicode and long-path hash fallback", () => {
    assert.equal(
      buildWorkspaceSessionDirName("/Users/demo/文档/知识库"),
      "--Users-demo-文档-知识库--"
    );
    assert.equal(
      buildWorkspaceSessionDirName("/Users/demo/go/src/pi-im-channel/"),
      "--Users-demo-go-src-pi-im-channel--"
    );
    assert.equal(buildWorkspaceSessionDirName("/"), "--root--");
    assert.equal(
      buildWorkspaceSessionDirName("/Users/demo/a:b*c?d"),
      "--Users-demo-a-b-c-d--"
    );

    const longPrefix = "/Users/demo/" + "中文工作区目录/".repeat(15);
    const longPathA = `${longPrefix}alpha`;
    const longPathB = `${longPrefix}beta`;
    const dirNameA = buildWorkspaceSessionDirName(longPathA);
    const dirNameB = buildWorkspaceSessionDirName(longPathB);

    assert.ok(dirNameA.startsWith("--Users-demo-中文工作区目录-"));
    assert.ok(dirNameA.endsWith("--"));
    assert.ok(Buffer.byteLength(dirNameA, "utf8") <= 200);
    assert.ok(Buffer.byteLength(dirNameB, "utf8") <= 200);
    assert.notEqual(dirNameA, dirNameB);
    assert.match(dirNameA, /-[0-9a-f]{12}--$/);
  });

  it("blocks mutating /unbind, /new, /bind <target> while busy and serializes cross-bot access to the same session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-session-lock-"));
    const wsDir = path.join(tmpDir, "shared-workspace");
    fs.mkdirSync(wsDir, { recursive: true });

    const adapter = new MockAdapter();
    const events: string[] = [];
    let releaseFirstRun!: () => void;
    let firstRunStarted!: () => void;
    const firstRunStartedPromise = new Promise<void>((resolve) => {
      firstRunStarted = resolve;
    });
    const firstRunGate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    });

    const blockingRunner: AgentRunner = {
      name: "blocking-runner",
      async listSessions() {
        return [
          {
            sessionId: "s-other",
            title: "另一个会话",
            turnCount: 1,
            createdAt: Date.now() - 1000,
            updatedAt: Date.now() - 500,
          },
        ];
      },
      async run(req: AgentRunRequest): Promise<AgentRunResult> {
        events.push(`start:${req.bot.id}:${req.sessionId}`);
        if (req.prompt === "long-task") {
          firstRunStarted();
          await firstRunGate;
        }
        events.push(`end:${req.bot.id}:${req.sessionId}`);
        return {
          text: `done:${req.prompt}`,
          toolsUsed: [],
          durationMs: 5,
          stopReason: "stop",
        };
      },
    };

    const app = createImChannel({
      dataDir: tmpDir,
      adapters: [adapter],
      runner: blockingRunner,
      streamThrottleMs: 0,
      autoStartEnabledBots: false,
    });

    try {
      const botA = app.store.createBot({
        name: "企微机器人",
        platform: "mock-im",
        credentials: { appId: "app_a", appSecret: "sec_a" },
        workspaceDir: wsDir,
        permissionProfile: "readonly",
        enabled: true,
      });
      const botB = app.store.createBot({
        name: "钉钉机器人",
        platform: "mock-im",
        credentials: { appId: "app_b", appSecret: "sec_b" },
        workspaceDir: wsDir,
        permissionProfile: "readonly",
        enabled: true,
      });
      await app.channelManager.startBot(botA.id);
      await app.channelManager.startBot(botB.id);

      // Start long-running turn in Bot A
      const longTurnPromise = adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "long-task",
      });
      await firstRunStartedPromise;

      const boundBefore = app.sessionManager.getSession(botA.id, "alice", wsDir);
      assert.ok(boundBefore);

      // While Bot A is busy, /unbind, /new, and /bind <target> are blocked without mutating binding
      const blockedUnbind = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/unbind",
      });
      assert.ok(blockedUnbind.finished?.includes("仍在处理中"));
      assert.equal(
        app.sessionManager.getSession(botA.id, "alice", wsDir)?.sessionId,
        boundBefore.sessionId
      );

      const blockedNew = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/new",
      });
      assert.ok(blockedNew.finished?.includes("仍在处理中"));

      const blockedBind = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/bind s-other",
      });
      assert.ok(blockedBind.finished?.includes("仍在处理中"));

      // Read-only /bind (no arg) is still allowed while busy
      const readOnlyBindList = await adapter.simulateMessage({
        botConfigId: botA.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "alice",
        userId: "alice",
        text: "/bind",
      });
      assert.ok(readOnlyBindList.finished?.includes("项目会话列表"));

      // Even if Bot A's bindings are forcibly cleared mid-flight (e.g. bot deleted/edited)
      // and Bot B binds the same session and sends a message, TaskQueue serializes on sessionId
      app.orchestrator.unbindBotSessions(botA.id);
      const bindRes = app.sessionManager.bindSession(botB.id, "bob", wsDir, boundBefore.sessionId);
      assert.equal(bindRes.ok, true);

      const botBTurnPromise = adapter.simulateMessage({
        botConfigId: botB.id,
        platform: "mock-im",
        chatType: "single",
        chatId: "bob",
        userId: "bob",
        text: "follow-up-from-botB",
      });

      // Give microtasks a chance to schedule — Bot B must still wait for Bot A to finish
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(events, [`start:${botA.id}:${boundBefore.sessionId}`]);

      releaseFirstRun();
      await Promise.all([longTurnPromise, botBTurnPromise]);

      assert.deepEqual(events, [
        `start:${botA.id}:${boundBefore.sessionId}`,
        `end:${botA.id}:${boundBefore.sessionId}`,
        `start:${botB.id}:${boundBefore.sessionId}`,
        `end:${botB.id}:${boundBefore.sessionId}`,
      ]);
    } finally {
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("requires credentials on POST/PUT /api/bots and auto-enables & connects newly created bots", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-web-create-"));
    const wsDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(wsDir, { recursive: true });

    const adapter = new MockAdapter();
    const runner = new MockAgentRunner();
    const app = createImChannel({
      dataDir: tmpDir,
      adapters: [adapter],
      runner,
      streamThrottleMs: 0,
      autoStartEnabledBots: false,
    });
    const webServer = createWebServer(app, { port: 0 });

    try {
      const url = await webServer.start();

      // Creating without credentials must fail even when enabled is omitted
      const missingCredRes = await fetch(`${url}/api/bots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "无凭证机器人",
          platform: "mock-im",
          credentials: {},
          workspaceDir: wsDir,
          permissionProfile: "readonly",
        }),
      });
      assert.equal(missingCredRes.status, 400);
      const missingCredBody = (await missingCredRes.json()) as { error: string };
      assert.equal(missingCredBody.error, "缺少 appId 或 appSecret");

      // Creating with valid credentials and without enabled defaults to enabled=true and connects
      const createRes = await fetch(`${url}/api/bots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "默认连接机器人",
          platform: "mock-im",
          credentials: { appId: "app_1", appSecret: "sec_1" },
          workspaceDir: wsDir,
          permissionProfile: "readonly",
        }),
      });
      assert.equal(createRes.status, 201);
      const createdBody = (await createRes.json()) as {
        bot: { id: string; enabled: boolean; runtimeStatus: { state: string } };
      };
      assert.equal(createdBody.bot.enabled, true);
      assert.equal(createdBody.bot.runtimeStatus.state, "connected");

      // Stop bot, then edit without enabled -> keeps stopped state, still validates credentials
      const stopRes = await fetch(`${url}/api/bots/${createdBody.bot.id}/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);

      const invalidEditRes = await fetch(`${url}/api/bots/${createdBody.bot.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          credentials: { appId: "" },
        }),
      });
      assert.equal(invalidEditRes.status, 400);

      const validEditRes = await fetch(`${url}/api/bots/${createdBody.bot.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "已更新名称",
          credentials: { appId: "app_1", appSecret: "" },
        }),
      });
      assert.equal(validEditRes.status, 200);
      const updatedBody = (await validEditRes.json()) as {
        bot: { name: string; enabled: boolean; runtimeStatus: { state: string } };
      };
      assert.equal(updatedBody.bot.name, "已更新名称");
      assert.equal(updatedBody.bot.enabled, false);
      assert.equal(updatedBody.bot.runtimeStatus.state, "stopped");
    } finally {
      await webServer.stop();
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
