import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DingTalkAdapter,
  DingTalkApiClient,
  DingTalkQrOnboarding,
  DingTalkStreamClient,
  DINGTALK_TOPIC_ROBOT,
  createImChannel,
  deriveDingTalkTitle,
  extractDingTalkMessageText,
  inferDingTalkChatType,
  stripDingTalkMentions,
  truncateDingTalkBytes,
  type BotConfig,
  type BotRuntimeStatus,
  type DingTalkFetchFn,
  type DingTalkWebSocketLike,
  type InboundMessage,
  type ReplyStreamHandle,
} from "../src/lib.js";
import { createWebServer } from "../src/web/index.js";

class MockWebSocket extends EventEmitter implements DingTalkWebSocketLike {
  readyState = 0; // CONNECTING
  readonly url: string;
  readonly sentFrames: string[] = [];
  pingCount = 0;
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

  receiveJson(frame: unknown): void {
    this.emit("message", JSON.stringify(frame));
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  ping(): void {
    this.pingCount += 1;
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
  body: Record<string, unknown> | null;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createMockFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>
): { fetchFn: DingTalkFetchFn; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchFn: DingTalkFetchFn = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string" && init.body.trim()) {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    const rec: RecordedRequest = { url, method, headers, body };
    requests.push(rec);
    return handler(rec);
  };
  return { fetchFn, requests };
}

function makeBotConfig(credentials: Record<string, string>): BotConfig {
  const now = new Date().toISOString();
  return {
    id: "bot_dt_1",
    name: "测试钉钉机器人",
    platform: "dingtalk",
    credentials,
    workspaceDir: process.cwd(),
    permissionProfile: "readonly",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("DingTalkAdapter & Stream/API clients", () => {
  it("validates credentials and registers dingtalk alongside wecom by default", async () => {
    const adapter = new DingTalkAdapter();
    assert.equal(adapter.platform, "dingtalk");
    assert.equal(adapter.displayName, "钉钉");
    assert.equal(adapter.supportsProactiveSend, true);

    assert.ok(adapter.validateCredentials({}));
    assert.ok(adapter.validateCredentials({ clientId: "appKey1" }));
    assert.ok(adapter.validateCredentials({ clientSecret: "secret1" }));
    assert.equal(
      adapter.validateCredentials({ clientId: "appKey1", clientSecret: "secret1" }),
      null
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-dingtalk-"));
    const channel = createImChannel({ dataDir: tmpDir, autoStartEnabledBots: false });
    try {
      const descriptors = channel.registry.listDescriptors();
      const platforms = descriptors.map((d) => d.platform);
      assert.ok(platforms.includes("wecom"));
      assert.ok(platforms.includes("dingtalk"));
      const dtDesc = descriptors.find((d) => d.platform === "dingtalk");
      assert.equal(dtDesc?.supportsQrOnboarding, true);
      assert.equal(dtDesc?.supportsProactiveSend, true);

      const masked = channel.registry.maskCredentials("dingtalk", {
        clientId: "ding_app_key",
        clientSecret: "super_secret_value_1234",
        cardTemplateId: "tpl_001.schema",
      });
      assert.equal(masked.clientId, "ding_app_key");
      assert.notEqual(masked.clientSecret, "super_secret_value_1234");
      assert.ok(masked.clientSecret.includes("*"));
      assert.equal(masked.cardTemplateId, "tpl_001.schema");
    } finally {
      await channel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts text from text, richText, markdown, and audio payloads and strips group mentions", () => {
    assert.equal(
      extractDingTalkMessageText({
        msgtype: "text",
        text: { content: "  帮我看下 README  " },
      }),
      "帮我看下 README"
    );

    assert.equal(
      extractDingTalkMessageText({
        msgtype: "richText",
        content: {
          richText: [
            { text: "@项目助手 " },
            { type: "picture", downloadCode: "img_code_1" },
            { text: "分析一下这个报错" },
          ],
        },
      }),
      "@项目助手 分析一下这个报错"
    );

    assert.equal(
      extractDingTalkMessageText({
        msgtype: "markdown",
        markdown: { title: "标题", text: "## 标题\n正文内容" },
      }),
      "## 标题\n正文内容"
    );

    assert.equal(
      extractDingTalkMessageText({
        msgtype: "audio",
        content: { recognition: "查询构建状态" },
      }),
      "查询构建状态"
    );

    assert.equal(stripDingTalkMentions("@项目助手\u2005分析一下这个报错", "group"), "分析一下这个报错");
    assert.equal(stripDingTalkMentions("@Bot   查看日志", "group"), "查看日志");
    assert.equal(stripDingTalkMentions("@alice keep me", "single"), "@alice keep me");

    assert.equal(deriveDingTalkTitle("## 构建报告\n全部通过"), "构建报告");
    assert.equal(deriveDingTalkTitle("   \n   "), "AI 回复");

    const truncated = truncateDingTalkBytes("你好世界".repeat(20), 60);
    assert.ok(Buffer.byteLength(truncated, "utf8") <= 60);
    assert.ok(truncated.includes("已截断"));

    const known = new Map<string, "single" | "group">([["custom_grp", "group"]]);
    assert.equal(inferDingTalkChatType("custom_grp", known), "group");
    assert.equal(inferDingTalkChatType("cidAbc123=="), "group");
    assert.equal(inferDingTalkChatType("staff_007"), "single");
  });

  it("handles Stream gateway handshake, SYSTEM ping/disconnect, and immediate CALLBACK ACK", async () => {
    const sockets: MockWebSocket[] = [];
    let openCalls = 0;

    const { fetchFn, requests } = createMockFetch((req) => {
      assert.equal(req.method, "POST");
      assert.ok(req.url.endsWith("/v1.0/gateway/connections/open"));
      openCalls += 1;
      return makeJsonResponse({
        endpoint: "wss://wss-open-connection.dingtalk.com:443/connect",
        ticket: `ticket_${openCalls}`,
      });
    });

    const events: string[] = [];
    const receivedPayloads: Array<{ msgId?: string; text?: string }> = [];

    const client = new DingTalkStreamClient({
      clientId: "cid_app",
      clientSecret: "csec_app",
      keepAliveIntervalMs: 0,
      initialReconnectDelayMs: 20,
      fetchFn,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onConnected: () => events.push("connected"),
      onReconnecting: (reason) => events.push(`reconnecting:${reason ?? ""}`),
      onError: (err) => events.push(`error:${err.message}`),
      onRobotMessage: (payload) => {
        receivedPayloads.push({ msgId: payload.msgId, text: payload.text?.content });
      },
    });

    client.start();
    await flushMicrotasks();

    assert.equal(requests.length, 1);
    assert.equal(sockets.length, 1);
    assert.equal(
      sockets[0].url,
      "wss://wss-open-connection.dingtalk.com/connect?ticket=ticket_1"
    );

    sockets[0].open();
    assert.equal(client.isConnected, true);
    assert.deepEqual(events, ["connected"]);

    // SYSTEM ping -> ACK with same data & messageId
    sockets[0].receiveJson({
      specVersion: "1.0",
      type: "SYSTEM",
      headers: { topic: "ping", messageId: "ping_1" },
      data: '{"opaque":"abc"}',
    });
    assert.equal(sockets[0].sentFrames.length, 1);
    const pingAck = JSON.parse(sockets[0].sentFrames[0]);
    assert.equal(pingAck.code, 200);
    assert.equal(pingAck.headers.messageId, "ping_1");
    assert.equal(pingAck.data, '{"opaque":"abc"}');

    // CALLBACK robot message -> immediate ACK + payload dispatch
    sockets[0].receiveJson({
      specVersion: "1.0",
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: "cb_1" },
      data: JSON.stringify({
        msgId: "msg_100",
        conversationType: "1",
        senderStaffId: "staff_1",
        msgtype: "text",
        text: { content: "你好钉钉" },
      }),
    });
    assert.equal(sockets[0].sentFrames.length, 2);
    const cbAck = JSON.parse(sockets[0].sentFrames[1]);
    assert.equal(cbAck.code, 200);
    assert.equal(cbAck.headers.messageId, "cb_1");
    assert.deepEqual(receivedPayloads, [{ msgId: "msg_100", text: "你好钉钉" }]);

    // SYSTEM disconnect -> ACK and reconnect with fresh ticket
    sockets[0].receiveJson({
      specVersion: "1.0",
      type: "SYSTEM",
      headers: { topic: "disconnect", messageId: "disc_1" },
      data: "{}",
    });
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(sockets.length, 2);
    assert.equal(
      sockets[1].url,
      "wss://wss-open-connection.dingtalk.com/connect?ticket=ticket_2"
    );
    sockets[1].open();
    assert.equal(client.isConnected, true);

    client.stop();
    assert.equal(client.isConnected, false);
    assert.equal(sockets[1].terminated, true);
  });

  it("replies via sessionWebhook when cardTemplateId is not configured and deduplicates msgId", async () => {
    const sockets: MockWebSocket[] = [];
    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/v1.0/gateway/connections/open")) {
        return makeJsonResponse({
          endpoint: "wss://stream.dingtalk.test/connect",
          ticket: "t1",
        });
      }
      if (req.url.startsWith("https://oapi.dingtalk.com/robot/sendBySession")) {
        return makeJsonResponse({ errcode: 0, errmsg: "ok" });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const adapter = new DingTalkAdapter({
      fetchFn,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      keepAliveIntervalMs: 0,
    });

    const received: Array<{ msg: InboundMessage; reply: ReplyStreamHandle }> = [];
    const statuses: Partial<BotRuntimeStatus>[] = [];

    const conn = adapter.createConnection(
      makeBotConfig({ clientId: "app_1", clientSecret: "sec_1" }),
      {
        onStatusChange: (s) => statuses.push(s),
        onMessage: async (msg, reply) => {
          received.push({ msg, reply });
        },
      }
    );

    conn.start();
    await flushMicrotasks();
    sockets[0].open();
    assert.equal(statuses.at(-1)?.state, "connected");

    const callbackData = {
      msgId: "dup_msg_1",
      conversationType: "2",
      conversationId: "cid_group_1",
      senderStaffId: "staff_42",
      msgtype: "richText",
      content: {
        richText: [{ text: "@机器人 " }, { text: "总结一下今天改动" }],
      },
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
      sessionWebhookExpiredTime: Date.now() + 60_000,
    };

    // Send twice to test dedup
    sockets[0].receiveJson({
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: "m1" },
      data: JSON.stringify(callbackData),
    });
    sockets[0].receiveJson({
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: "m2" },
      data: JSON.stringify(callbackData),
    });

    assert.equal(received.length, 1);
    assert.equal(received[0].msg.platform, "dingtalk");
    assert.equal(received[0].msg.chatType, "group");
    assert.equal(received[0].msg.chatId, "cid_group_1");
    assert.equal(received[0].msg.userId, "staff_42");
    assert.equal(received[0].msg.text, "总结一下今天改动");

    // Intermediate update() is a no-op without cardTemplateId
    await received[0].reply.update("🤔 正在思考...");
    assert.equal(requests.filter((r) => r.url.includes("sendBySession")).length, 0);

    // finish() posts final Markdown to sessionWebhook
    await received[0].reply.finish("## 改动摘要\n- 新增钉钉适配器");
    const webhookReqs = requests.filter((r) => r.url.includes("sendBySession"));
    assert.equal(webhookReqs.length, 1);
    assert.equal(webhookReqs[0].body?.msgtype, "markdown");
    assert.deepEqual(webhookReqs[0].body?.markdown, {
      title: "改动摘要",
      text: "## 改动摘要\n- 新增钉钉适配器",
    });

    conn.stop();
  });

  it("streams updates via AI Card when cardTemplateId is configured and falls back on card failure", async () => {
    const sockets: MockWebSocket[] = [];
    let failCardCreate = false;

    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/v1.0/gateway/connections/open")) {
        return makeJsonResponse({ endpoint: "wss://stream.dingtalk.test/connect", ticket: "t2" });
      }
      if (req.url.endsWith("/v1.0/oauth2/accessToken")) {
        return makeJsonResponse({ accessToken: "tok_abc", expireIn: 7200 });
      }
      if (req.url.endsWith("/v1.0/card/instances/createAndDeliver")) {
        if (failCardCreate) {
          return makeJsonResponse({ code: "Forbidden", message: "missing card permission" }, 403);
        }
        return makeJsonResponse({ success: true });
      }
      if (req.url.endsWith("/v1.0/card/streaming")) {
        return makeJsonResponse({ success: true });
      }
      if (req.url.endsWith("/v1.0/card/instances")) {
        return makeJsonResponse({ success: true });
      }
      if (req.url.startsWith("https://oapi.dingtalk.com/robot/sendBySession")) {
        return makeJsonResponse({ errcode: 0, errmsg: "ok" });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const adapter = new DingTalkAdapter({
      fetchFn,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      keepAliveIntervalMs: 0,
    });

    const received: Array<{ msg: InboundMessage; reply: ReplyStreamHandle }> = [];
    const conn = adapter.createConnection(
      makeBotConfig({
        clientId: "app_card",
        clientSecret: "sec_card",
        robotCode: "robot_custom",
        cardTemplateId: "tpl_ai_card.schema",
        cardContentKey: "markdown",
      }),
      {
        onStatusChange: () => {},
        onMessage: async (msg, reply) => {
          received.push({ msg, reply });
        },
      }
    );

    conn.start();
    await flushMicrotasks();
    sockets[0].open();

    // Case 1: Happy path AI Card streaming in single chat
    sockets[0].receiveJson({
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: "c1" },
      data: JSON.stringify({
        msgId: "card_msg_1",
        conversationType: "1",
        senderStaffId: "staff_99",
        msgtype: "text",
        text: { content: "解释架构" },
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=s1",
        sessionWebhookExpiredTime: Date.now() + 60_000,
      }),
    });

    assert.equal(received.length, 1);
    await received[0].reply.update("🤔 正在思考...");
    await received[0].reply.update("第一段内容...");
    await received[0].reply.finish("完整回答内容");

    const createReq = requests.find((r) => r.url.endsWith("/v1.0/card/instances/createAndDeliver"));
    assert.ok(createReq);
    assert.equal(createReq.headers["x-acs-dingtalk-access-token"], "tok_abc");
    assert.equal(createReq.body?.cardTemplateId, "tpl_ai_card.schema");
    assert.equal(createReq.body?.openSpaceId, "dtv1.card//IM_ROBOT.staff_99");
    assert.deepEqual(createReq.body?.imRobotOpenDeliverModel, {
      spaceType: "IM_ROBOT",
      robotCode: "robot_custom",
    });

    const streamReqs = requests.filter((r) => r.url.endsWith("/v1.0/card/streaming"));
    assert.equal(streamReqs.length, 2);
    assert.equal(streamReqs[0].method, "PUT");
    assert.equal(streamReqs[0].body?.key, "markdown");
    assert.equal(streamReqs[0].body?.content, "第一段内容...");
    assert.equal(streamReqs[0].body?.isFinalize, false);
    assert.equal(streamReqs[1].body?.content, "完整回答内容");
    assert.equal(streamReqs[1].body?.isFinalize, true);
    assert.equal(streamReqs[1].body?.isError, false);

    const finalizeInstanceReq = requests.find((r) => r.url.endsWith("/v1.0/card/instances"));
    assert.ok(finalizeInstanceReq);
    assert.equal(finalizeInstanceReq.method, "PUT");
    const paramMap = (finalizeInstanceReq.body?.cardData as { cardParamMap: Record<string, string> })
      .cardParamMap;
    assert.equal(paramMap.flowStatus, "3");
    assert.equal(paramMap.markdown, "完整回答内容");

    // Case 2: Card creation returns 403 -> automatically falls back to sessionWebhook on finish()
    failCardCreate = true;
    sockets[0].receiveJson({
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: "c2" },
      data: JSON.stringify({
        msgId: "card_msg_2",
        conversationType: "2",
        conversationId: "cid_grp_fallback",
        senderStaffId: "staff_99",
        msgtype: "text",
        text: { content: "降级测试" },
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=s2",
        sessionWebhookExpiredTime: Date.now() + 60_000,
      }),
    });

    assert.equal(received.length, 2);
    await received[1].reply.update("🤔 正在思考...");
    await received[1].reply.update("中间输出...");
    await received[1].reply.finish("降级后的完整 Markdown 回复");

    const fallbackReq = requests.find((r) => r.url.includes("session=s2"));
    assert.ok(fallbackReq);
    assert.deepEqual(fallbackReq.body?.markdown, {
      title: "降级后的完整 Markdown 回复",
      text: "降级后的完整 Markdown 回复",
    });

    conn.stop();
  });

  it("supports proactive single/group sendMessage and refreshes expired access token on 401", async () => {
    const sockets: MockWebSocket[] = [];
    let tokenCount = 0;
    let firstSendRejected = false;

    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/v1.0/gateway/connections/open")) {
        return makeJsonResponse({ endpoint: "wss://stream.dingtalk.test/connect", ticket: "t3" });
      }
      if (req.url.endsWith("/v1.0/oauth2/accessToken")) {
        tokenCount += 1;
        return makeJsonResponse({ accessToken: `token_${tokenCount}`, expireIn: 7200 });
      }
      if (req.url.endsWith("/v1.0/robot/oToMessages/batchSend")) {
        if (!firstSendRejected) {
          firstSendRejected = true;
          return makeJsonResponse({ code: "InvalidAuthentication", message: "token expired" }, 401);
        }
        return makeJsonResponse({ processQueryKey: "pqk_single_1" });
      }
      if (req.url.endsWith("/v1.0/robot/groupMessages/send")) {
        return makeJsonResponse({ processQueryKey: "pqk_group_1" });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const adapter = new DingTalkAdapter({
      fetchFn,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      keepAliveIntervalMs: 0,
    });

    const conn = adapter.createConnection(
      makeBotConfig({ clientId: "app_proactive", clientSecret: "sec_proactive" }),
      {
        onStatusChange: () => {},
        onMessage: async () => {},
      }
    );

    conn.start();
    await flushMicrotasks();
    sockets[0].open();

    // Single chat proactive send (triggers 401 token refresh + retry)
    const singleRes = await conn.sendMessage!(
      { chatId: "staff_101", chatType: "single" },
      { type: "markdown", content: "# 每日巡检\n系统健康" }
    );
    assert.deepEqual(singleRes?.raw, { processQueryKey: "pqk_single_1" });
    assert.equal(tokenCount, 2);

    const singleReq = requests.filter((r) => r.url.endsWith("/v1.0/robot/oToMessages/batchSend")).at(-1);
    assert.ok(singleReq);
    assert.equal(singleReq.headers["x-acs-dingtalk-access-token"], "token_2");
    assert.equal(singleReq.body?.robotCode, "app_proactive");
    assert.deepEqual(singleReq.body?.userIds, ["staff_101"]);
    assert.equal(singleReq.body?.msgKey, "sampleMarkdown");

    // Group chat proactive send (chatType omitted -> inferred from cid prefix, reuses cached token_2)
    const groupRes = await conn.sendMessage!(
      { chatId: "cidGroupXYZ==" },
      { type: "text", content: "群聊纯文本通知" }
    );
    assert.deepEqual(groupRes?.raw, { processQueryKey: "pqk_group_1" });
    assert.equal(tokenCount, 2); // still cached!

    const groupReq = requests.find((r) => r.url.endsWith("/v1.0/robot/groupMessages/send"));
    assert.ok(groupReq);
    assert.equal(groupReq.body?.openConversationId, "cidGroupXYZ==");
    assert.equal(groupReq.body?.msgKey, "sampleText");
    assert.equal(groupReq.body?.msgParam, JSON.stringify({ content: "群聊纯文本通知" }));

    conn.stop();
  });

  it("caches DingTalkApiClient access token across concurrent calls", async () => {
    let tokenCalls = 0;
    const { fetchFn } = createMockFetch(async (req) => {
      if (req.url.endsWith("/v1.0/oauth2/accessToken")) {
        tokenCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return makeJsonResponse({ accessToken: "shared_tok", expireIn: 7200 });
      }
      throw new Error(`Unexpected: ${req.url}`);
    });

    const api = new DingTalkApiClient({
      clientId: "k1",
      clientSecret: "s1",
      fetchFn,
    });

    const [t1, t2, t3] = await Promise.all([
      api.getAccessToken(),
      api.getAccessToken(),
      api.getAccessToken(),
    ]);
    assert.equal(t1, "shared_tok");
    assert.equal(t2, "shared_tok");
    assert.equal(t3, "shared_tok");
    assert.equal(tokenCalls, 1);
  });

  it("falls back to OpenAPI send when sessionWebhook is expired", async () => {
    const sockets: MockWebSocket[] = [];
    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/v1.0/gateway/connections/open")) {
        return makeJsonResponse({ endpoint: "wss://stream.dingtalk.test/connect", ticket: "t4" });
      }
      if (req.url.endsWith("/v1.0/oauth2/accessToken")) {
        return makeJsonResponse({ accessToken: "tok_exp", expireIn: 7200 });
      }
      if (req.url.endsWith("/v1.0/robot/oToMessages/batchSend")) {
        return makeJsonResponse({ processQueryKey: "pqk_fallback" });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const adapter = new DingTalkAdapter({
      fetchFn,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      keepAliveIntervalMs: 0,
    });

    const received: Array<{ msg: InboundMessage; reply: ReplyStreamHandle }> = [];
    const conn = adapter.createConnection(
      makeBotConfig({ clientId: "app_exp", clientSecret: "sec_exp" }),
      {
        onStatusChange: () => {},
        onMessage: async (msg, reply) => {
          received.push({ msg, reply });
        },
      }
    );

    conn.start();
    await flushMicrotasks();
    sockets[0].open();

    sockets[0].receiveJson({
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_ROBOT, messageId: "exp_1" },
      data: JSON.stringify({
        msgId: "exp_msg_1",
        conversationType: "1",
        senderStaffId: "staff_exp",
        msgtype: "text",
        text: { content: "超长任务测试" },
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=expired",
        sessionWebhookExpiredTime: Date.now() - 10_000,
      }),
    });

    assert.equal(received.length, 1);
    await received[0].reply.finish("任务完成结果");

    assert.equal(requests.filter((r) => r.url.includes("sendBySession")).length, 0);
    const batchReq = requests.find((r) => r.url.endsWith("/v1.0/robot/oToMessages/batchSend"));
    assert.ok(batchReq);
    assert.deepEqual(batchReq.body?.userIds, ["staff_exp"]);

    conn.stop();
  });

  it("supports DingTalk Device Flow QR onboarding (init -> begin -> poll) and Web API routes", async () => {
    let pollStep = 0;
    const { fetchFn, requests } = createMockFetch((req) => {
      if (req.url.endsWith("/app/registration/init")) {
        assert.equal(req.method, "POST");
        assert.equal(req.body?.source, "DING_DWS_CLAW");
        return makeJsonResponse({ errcode: 0, nonce: "nonce_xyz", expires_in: 600 });
      }
      if (req.url.endsWith("/app/registration/begin")) {
        assert.equal(req.method, "POST");
        assert.equal(req.body?.nonce, "nonce_xyz");
        return makeJsonResponse({
          errcode: 0,
          device_code: "dev_code_001",
          user_code: "ABCD-1234",
          verification_uri_complete:
            "https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=ABCD-1234",
          expires_in: 7200,
          interval: 3,
        });
      }
      if (req.url.endsWith("/app/registration/poll")) {
        assert.equal(req.method, "POST");
        assert.equal(req.body?.device_code, "dev_code_001");
        pollStep += 1;
        if (pollStep === 1) {
          return makeJsonResponse({ errcode: 0, status: "WAITING" });
        }
        if (pollStep === 2) {
          return makeJsonResponse({
            errcode: 0,
            status: "SUCCESS",
            client_id: "ding_qr_app_id",
            client_secret: "ding_qr_app_secret",
          });
        }
        if (pollStep === 3) {
          return makeJsonResponse({ errcode: 0, status: "EXPIRED" });
        }
        return makeJsonResponse({
          errcode: 0,
          status: "FAIL",
          fail_reason: "无权限创建企业内部应用",
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const qr = new DingTalkQrOnboarding({ fetchFn });
    const generated = await qr.generate();
    assert.equal(generated.scode, "dev_code_001");
    assert.equal(
      generated.authUrl,
      "https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=ABCD-1234"
    );
    assert.ok(generated.qrDataUrl.startsWith("data:image/png;base64,"));

    const p1 = await qr.poll(generated.scode);
    assert.equal(p1.status, "pending");

    const p2 = await qr.poll(generated.scode);
    assert.equal(p2.status, "confirmed");
    assert.deepEqual(p2.credentials, {
      clientId: "ding_qr_app_id",
      clientSecret: "ding_qr_app_secret",
    });

    const p3 = await qr.poll(generated.scode);
    assert.equal(p3.status, "expired");

    const p4 = await qr.poll(generated.scode);
    assert.equal(p4.status, "error");
    assert.ok(p4.message?.includes("无权限创建企业内部应用"));

    // Verify Web API /api/channels/dingtalk/qr/generate & /status end-to-end
    pollStep = 0;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-dt-qr-web-"));
    const adapter = new DingTalkAdapter({ fetchFn });
    const channel = createImChannel({
      dataDir: tmpDir,
      adapters: [adapter],
      autoStartEnabledBots: false,
    });
    const web = createWebServer(channel, { host: "127.0.0.1", port: 0 });
    try {
      const baseUrl = await web.start();
      const genRes = await fetch(`${baseUrl}/api/channels/dingtalk/qr/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(genRes.status, 200);
      const genBody = (await genRes.json()) as {
        scode: string;
        authUrl: string;
        qrDataUrl: string;
      };
      assert.equal(genBody.scode, "dev_code_001");
      assert.ok(genBody.qrDataUrl.startsWith("data:image/png;base64,"));

      const statusRes1 = await fetch(
        `${baseUrl}/api/channels/dingtalk/qr/status?scode=${encodeURIComponent(genBody.scode)}`
      );
      assert.equal(statusRes1.status, 200);
      const statusBody1 = (await statusRes1.json()) as { status: string };
      assert.equal(statusBody1.status, "pending");

      const statusRes2 = await fetch(
        `${baseUrl}/api/channels/dingtalk/qr/status?scode=${encodeURIComponent(genBody.scode)}`
      );
      assert.equal(statusRes2.status, 200);
      const statusBody2 = (await statusRes2.json()) as {
        status: string;
        credentials?: Record<string, string>;
      };
      assert.equal(statusBody2.status, "confirmed");
      assert.deepEqual(statusBody2.credentials, {
        clientId: "ding_qr_app_id",
        clientSecret: "ding_qr_app_secret",
      });

      assert.ok(requests.some((r) => r.url.endsWith("/app/registration/init")));
      assert.ok(requests.some((r) => r.url.endsWith("/app/registration/begin")));
      assert.ok(requests.some((r) => r.url.endsWith("/app/registration/poll")));
    } finally {
      await web.stop();
      await channel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
