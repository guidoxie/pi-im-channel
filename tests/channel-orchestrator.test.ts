import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ChannelSendError,
  WeComAdapter,
  buildPiCliArgs,
  createImChannel,
  formatWeComError,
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
  readonly seenAppendSystemPrompts: Array<string | undefined> = [];
  shouldThrow = false;

  async checkHealth() {
    return { ok: true, detail: "mock runner healthy" };
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    this.seenSessions.push(req.sessionId);
    this.seenAppendSystemPrompts.push(req.appendSystemPrompt);
    if (this.shouldThrow) {
      throw new Error("simulated runner failure");
    }
    req.onToolStart?.("read", { path: "docs/faq.md" });
    req.onToolEnd?.("read", false);
    req.onTextDelta?.("回答：", "回答：");
    req.onTextDelta?.(req.prompt, `回答：${req.prompt}`);
    return {
      text: `回答：${req.prompt}`,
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
        sessionIdleMinutes: 30,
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
      assert.equal(runner.seenAppendSystemPrompts[0]?.includes("/reset"), false);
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
        sessionIdleMinutes: 30,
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
      assert.equal(whoRes.finished, "user=u1,total=3");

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
          sessionId: "im-abc123-g1",
          sessionDir: tmpDir,
          prompt: "有哪些命令",
          appendSystemPrompt: injected,
        },
        "/tmp/guard-extension.js"
      );
      const flagIdx = cliArgs.indexOf("--append-system-prompt");
      assert.ok(flagIdx !== -1);
      assert.equal(cliArgs[flagIdx + 1], injected);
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
        sessionIdleMinutes: 30,
        welcomeMessage: "",
        enabled: false,
      });

      const passiveBot = app.store.createBot({
        name: "被动平台机器人",
        platform: "passive-im",
        credentials: {},
        workspaceDir: path.resolve(process.cwd(), "examples/sample-qa-project"),
        permissionProfile: "readonly",
        sessionIdleMinutes: 30,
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
});
