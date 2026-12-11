import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_NAME_PERMISSION_DENIED_TTL_MS,
  DEFAULT_NAME_POSITIVE_TTL_MS,
  DEFAULT_NAME_TRANSIENT_ERROR_TTL_MS,
  DataStore,
  DingTalkAdapter,
  DingTalkApiClient,
  FeishuAdapter,
  FeishuApiClient,
  NameResolver,
  WeComAdapter,
  WeComContactClient,
  createImChannel,
  type AgentRunner,
  type ChannelAdapter,
  type ChannelCallbacks,
  type ChannelConnection,
  type ChannelNameResolveRequest,
  type ChannelNameResolveResult,
  type InboundMessage,
} from "../src/lib.js";
import { createWebServer } from "../src/web/index.js";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function flushAsync(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("NameResolver & DataStore entity name caching", () => {
  it("uses 6-hour positive TTL with SWR refresh and immediate callback name updates", async () => {
    assert.equal(DEFAULT_NAME_POSITIVE_TTL_MS, 6 * 60 * 60 * 1000);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-name-ttl-"));
    try {
      let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
      let apiCalls = 0;
      let currentRemoteName = "张三";

      const store = new DataStore(tmpDir);
      const resolver = new NameResolver({
        store,
        now: () => nowMs,
        resolveFromPlatform: async (_botId, req) => {
          apiCalls += 1;
          if (req.kind === "user" && req.id === "u_1") {
            return { status: "ok", name: currentRemoteName };
          }
          return { status: "unsupported" };
        },
      });

      // 1st observation -> triggers background API lookup
      resolver.observeInboundMessage({
        botConfigId: "bot_1",
        platform: "feishu",
        chatType: "single",
        chatId: "oc_p2p_1",
        userId: "u_1",
        text: "你好",
      });
      await flushAsync();
      assert.equal(apiCalls, 1);
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_1"), "张三");

      // Within 6h TTL (5h later) -> served from cache, no extra API call
      nowMs += 5 * 60 * 60 * 1000;
      currentRemoteName = "张三（已改名）";
      assert.equal(resolver.ensureResolvedInBackground("bot_1", "user", "u_1"), false);
      await flushAsync();
      assert.equal(apiCalls, 1);
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_1"), "张三");

      // After 6h TTL (2h more -> 7h total) -> SWR triggers background refresh and updates name
      nowMs += 2 * 60 * 60 * 1000;
      assert.equal(resolver.ensureResolvedInBackground("bot_1", "user", "u_1"), true);
      await flushAsync();
      assert.equal(apiCalls, 2);
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_1"), "张三（已改名）");

      // Callback-provided name immediately overrides without waiting for TTL
      resolver.observeInboundMessage({
        botConfigId: "bot_1",
        platform: "dingtalk",
        chatType: "group",
        chatId: "cid_grp_1",
        chatName: "研发讨论群",
        userId: "u_1",
        userName: "张三-回调最新",
        text: "hi",
      });
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_1"), "张三-回调最新");
      assert.equal(resolver.getDisplayName("bot_1", "group", "cid_grp_1"), "研发讨论群");

      // Manual alias takes top priority and never expires; clearing alias restores resolved name
      resolver.setAlias("bot_1", "user", "u_1", "老板");
      nowMs += 30 * 24 * 60 * 60 * 1000;
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_1"), "老板");

      resolver.setAlias("bot_1", "user", "u_1", "");
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_1"), "张三-回调最新");

      // Persists across DataStore restarts
      const restartedStore = new DataStore(tmpDir);
      assert.equal(
        restartedStore.resolveEntityDisplayName("bot_1", "user", "u_1"),
        "张三-回调最新"
      );
      assert.equal(
        restartedStore.resolveEntityDisplayName("bot_1", "group", "cid_grp_1"),
        "研发讨论群"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("applies negative cache TTLs for permission_denied (30m) and transient error (3m) while preserving stale names", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-name-neg-"));
    try {
      let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
      let mode: ChannelNameResolveResult["status"] = "ok";
      let calls = 0;

      const store = new DataStore(tmpDir);
      const resolver = new NameResolver({
        store,
        now: () => nowMs,
        resolveFromPlatform: async () => {
          calls += 1;
          if (mode === "ok") return { status: "ok", name: "老王" };
          return { status: mode, detail: `mock ${mode}` };
        },
      });

      // Initial resolve succeeds
      await resolver.refreshEntity("bot_1", "user", "u_2");
      assert.equal(calls, 1);
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_2"), "老王");

      // Expire positive cache and simulate permission_denied
      nowMs += DEFAULT_NAME_POSITIVE_TTL_MS + 1000;
      mode = "permission_denied";
      assert.equal(resolver.ensureResolvedInBackground("bot_1", "user", "u_2"), true);
      await flushAsync();
      assert.equal(calls, 2);
      // Stale positive name is preserved
      assert.equal(resolver.getDisplayName("bot_1", "user", "u_2"), "老王");

      // Within 30m negative TTL -> suppressed
      nowMs += DEFAULT_NAME_PERMISSION_DENIED_TTL_MS - 60_000;
      assert.equal(resolver.ensureResolvedInBackground("bot_1", "user", "u_2"), false);
      assert.equal(calls, 2);

      // Clearing failure cache lets it retry immediately
      assert.equal(resolver.clearBotFailureCache("bot_1"), 1);
      mode = "error";
      assert.equal(resolver.ensureResolvedInBackground("bot_1", "user", "u_2"), true);
      await flushAsync();
      assert.equal(calls, 3);

      // Transient error retries after 3m
      nowMs += DEFAULT_NAME_TRANSIENT_ERROR_TTL_MS - 10_000;
      assert.equal(resolver.ensureResolvedInBackground("bot_1", "user", "u_2"), false);
      nowMs += 20_000;
      mode = "ok";
      assert.equal(resolver.ensureResolvedInBackground("bot_1", "user", "u_2"), true);
      await flushAsync();
      assert.equal(calls, 4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enriches conversations tree, Feishu P2P entityId, session messages, search, and cleans up on bot delete", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-store-names-"));
    try {
      const store = new DataStore(tmpDir);
      const bot = store.createBot({
        name: "飞书助手",
        platform: "feishu",
        credentials: { appId: "cli_1", appSecret: "sec_1" },
        workspaceDir: tmpDir,
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: false,
      });

      // Feishu P2P single chat: chatId (oc_p2p_1) differs from userId (ou_alice)
      store.appendRunLog({
        id: "l1",
        botConfigId: bot.id,
        platform: "feishu",
        source: "im",
        chatType: "single",
        chatId: "oc_p2p_1",
        userId: "ou_alice",
        sessionId: "s1",
        prompt: "单聊测试",
        reply: "收到",
        toolsUsed: [],
        durationMs: 50,
        status: "ok",
        createdAt: "2026-06-01T10:00:00.000Z",
      });
      store.appendRunLog({
        id: "l2",
        botConfigId: bot.id,
        platform: "feishu",
        source: "im",
        chatType: "group",
        chatId: "oc_grp_9",
        userId: "ou_alice",
        sessionId: "s2",
        prompt: "群里问问题",
        reply: "群回复",
        toolsUsed: [],
        durationMs: 60,
        status: "ok",
        createdAt: "2026-06-01T10:05:00.000Z",
      });

      store.setEntityAlias(bot.id, "user", "ou_alice", "爱丽丝");
      store.setEntityAlias(bot.id, "group", "oc_grp_9", "核心研发群");

      const tree = store.getBotConversationsTree(bot.id);
      const groupPeer = tree.conversations.find((p) => p.chatType === "group");
      const singlePeer = tree.conversations.find((p) => p.chatType === "single");

      assert.equal(groupPeer?.displayName, "核心研发群");
      assert.equal(groupPeer?.entityKind, "group");
      assert.equal(groupPeer?.entityId, "oc_grp_9");
      assert.equal(groupPeer?.participantNames?.["ou_alice"], "爱丽丝");

      assert.equal(singlePeer?.displayName, "爱丽丝");
      assert.equal(singlePeer?.entityKind, "user");
      assert.equal(singlePeer?.entityId, "ou_alice");

      // Keyword search matches human-readable group & user names
      const byGroupName = store.getBotConversationsTree(bot.id, { keyword: "核心研发" });
      assert.equal(byGroupName.conversations.length, 1);
      assert.equal(byGroupName.conversations[0].chatId, "oc_grp_9");

      const msgs = store.listSessionMessages({
        botConfigId: bot.id,
        chatType: "group",
        chatId: "oc_grp_9",
        sessionId: "s2",
      });
      assert.equal(msgs[0].userName, "爱丽丝");
      assert.equal(msgs[0].chatName, "核心研发群");

      // Deleting bot cleans up entity name records
      store.deleteBot(bot.id);
      assert.equal(store.listEntityNameRecords(bot.id).length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Platform entity name resolution (DingTalk, Feishu, WeCom)", () => {
  it("resolves DingTalk user & scene group names via legacy OAPI and extracts callback senderNick/conversationTitle", async () => {
    let tokenCalls = 0;
    let userCalls = 0;
    const api = new DingTalkApiClient({
      clientId: "dt_app",
      clientSecret: "dt_sec",
      apiBaseUrl: "https://api.dingtalk.test",
      oapiBaseUrl: "https://oapi.dingtalk.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/v1.0/oauth2/accessToken")) {
          tokenCalls += 1;
          return makeJsonResponse({ accessToken: `tok_${tokenCalls}`, expireIn: 7200 });
        }
        if (url.includes("/topapi/v2/user/get")) {
          userCalls += 1;
          if (userCalls === 1) {
            return makeJsonResponse({ errcode: 40014, errmsg: "invalid access_token" });
          }
          return makeJsonResponse({ errcode: 0, result: { name: "钉钉小明" } });
        }
        if (url.includes("/topapi/im/chat/scenegroup/get")) {
          return makeJsonResponse({ errcode: 0, result: { title: "钉钉项目群" } });
        }
        return makeJsonResponse({ errcode: 404, errmsg: "not found" }, 404);
      },
    });

    const userRes = await api.resolveEntityName({ kind: "user", id: "staff_1" });
    assert.equal(userRes.status, "ok");
    assert.equal(userRes.name, "钉钉小明");
    assert.equal(tokenCalls, 2); // auto-refreshed on 40014

    const groupRes = await api.resolveEntityName({ kind: "group", id: "cid_scene_1" });
    assert.equal(groupRes.status, "ok");
    assert.equal(groupRes.name, "钉钉项目群");

    // Verify DingTalkAdapter extracts senderNick and conversationTitle on callback
    const received: InboundMessage[] = [];
    const adapter = new DingTalkAdapter({
      apiBaseUrl: "https://api.dingtalk.test",
      oapiBaseUrl: "https://oapi.dingtalk.test",
      fetchFn: async () =>
        makeJsonResponse({ endpoint: "wss://stream.dingtalk.test", ticket: "t1" }),
      createWebSocket: () => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const ws = {
          readyState: 1,
          send: () => {},
          close: () => {},
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            const arr = listeners.get(ev) ?? [];
            arr.push(fn);
            listeners.set(ev, arr);
            if (ev === "open") {
              setTimeout(() => fn(), 5);
            }
            if (ev === "message") {
              setTimeout(() => {
                fn(
                  JSON.stringify({
                    type: "CALLBACK",
                    headers: { messageId: "m1", topic: "/v1.0/im/bot/messages/get" },
                    data: JSON.stringify({
                      msgId: "msg_dt_1",
                      conversationType: "2",
                      openConversationId: "cid_grp_99",
                      conversationTitle: "前端交流群",
                      senderStaffId: "staff_99",
                      senderNick: "李四",
                      msgtype: "text",
                      text: { content: "@助手 你好" },
                    }),
                  })
                );
              }, 15);
            }
            return ws;
          },
        };
        return ws;
      },
    });

    const now = new Date().toISOString();
    const conn = adapter.createConnection(
      {
        id: "bot_dt",
        name: "钉钉测试",
        platform: "dingtalk",
        credentials: { clientId: "dt_app", clientSecret: "dt_sec" },
        workspaceDir: process.cwd(),
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        onStatusChange: () => {},
        onMessage: async (msg) => {
          received.push(msg);
        },
      }
    );

    await conn.start();
    await flushAsync(8);
    await conn.stop();

    assert.equal(received.length, 1);
    assert.equal(received[0].userName, "李四");
    assert.equal(received[0].chatName, "前端交流群");
  });

  it("resolves Feishu chat & user names via OpenAPI and classifies 99991672 as permission_denied", async () => {
    const api = new FeishuApiClient({
      appId: "cli_fs",
      appSecret: "sec_fs",
      apiBaseUrl: "https://open.feishu.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/tenant_access_token/internal")) {
          return makeJsonResponse({ code: 0, tenant_access_token: "t-fs", expire: 7200 });
        }
        if (url.includes("/open-apis/im/v1/chats/oc_123")) {
          return makeJsonResponse({ code: 0, data: { name: "飞书架构群" } });
        }
        if (url.includes("/open-apis/contact/v3/users/ou_ok?user_id_type=open_id")) {
          return makeJsonResponse({ code: 0, data: { user: { name: "王五" } } });
        }
        if (url.includes("/open-apis/contact/v3/users/ou_denied")) {
          return makeJsonResponse(
            { code: 99991672, msg: "missing contact:user.base:readonly" },
            403
          );
        }
        if (url.includes("/open-apis/contact/v3/users/ou_redacted_ok")) {
          // Feishu field-level redaction: returns code=0 without `name`
          return makeJsonResponse({ code: 0, data: { user: { open_id: "ou_redacted_ok" } } });
        }
        if (url.includes("/open-apis/contact/v3/users/ou_redacted_denied")) {
          return makeJsonResponse({ code: 0, data: { user: { open_id: "ou_redacted_denied" } } });
        }
        if (url.includes("/open-apis/contact/v3/users/basic_batch")) {
          return makeJsonResponse({
            code: 0,
            data: {
              users: [
                {
                  user_id: "ou_redacted_ok",
                  name: "飞书用户9464DM",
                  i18n_name: { zh_cn: "谢国辉", en_us: "", ja_jp: "" },
                },
              ],
            },
          });
        }
        return makeJsonResponse({ code: 404, msg: "not found" }, 404);
      },
    });

    const chatRes = await api.resolveEntityName({ kind: "group", id: "oc_123" });
    assert.equal(chatRes.status, "ok");
    assert.equal(chatRes.name, "飞书架构群");

    const userRes = await api.resolveEntityName({ kind: "user", id: "ou_ok" });
    assert.equal(userRes.status, "ok");
    assert.equal(userRes.name, "王五");

    const deniedRes = await api.resolveEntityName({ kind: "user", id: "ou_denied" });
    assert.equal(deniedRes.status, "permission_denied");
    assert.match(deniedRes.detail ?? "", /99991672/);

    // Falls back to contact/v3/users/basic_batch and prefers i18n_name.zh_cn over default `飞书用户xxxx`
    const batchFallbackRes = await api.resolveEntityName({ kind: "user", id: "ou_redacted_ok" });
    assert.equal(batchFallbackRes.status, "ok");
    assert.equal(batchFallbackRes.name, "谢国辉");

    // When GET omits name and basic_batch returns 99991672, classifies as permission_denied
    const apiRedactedDenied = new FeishuApiClient({
      appId: "cli_fs",
      appSecret: "sec_fs",
      apiBaseUrl: "https://open.feishu.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/tenant_access_token/internal")) {
          return makeJsonResponse({ code: 0, tenant_access_token: "t-fs", expire: 7200 });
        }
        if (url.includes("/open-apis/contact/v3/users/basic_batch")) {
          return makeJsonResponse(
            { code: 99991672, msg: "missing contact:user.basic_profile:readonly" },
            403
          );
        }
        return makeJsonResponse({ code: 0, data: { user: { open_id: "ou_no_scope" } } });
      },
    });
    const redactedDeniedRes = await apiRedactedDenied.resolveEntityName({
      kind: "user",
      id: "ou_no_scope",
    });
    assert.equal(redactedDeniedRes.status, "permission_denied");

    // When GET /users/:id throws 41050 (no user authority error) for a colleague outside
    // contact visibility scope, basic_batch still resolves the name with basic_profile scope.
    const apiColleague41050 = new FeishuApiClient({
      appId: "cli_fs",
      appSecret: "sec_fs",
      apiBaseUrl: "https://open.feishu.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/tenant_access_token/internal")) {
          return makeJsonResponse({ code: 0, tenant_access_token: "t-fs", expire: 7200 });
        }
        if (url.includes("/open-apis/contact/v3/users/ou_colleague")) {
          return makeJsonResponse({ code: 41050, msg: "no user authority error" }, 400);
        }
        if (url.includes("/open-apis/contact/v3/users/basic_batch")) {
          return makeJsonResponse({
            code: 0,
            data: {
              users: [
                {
                  user_id: "ou_colleague",
                  name: "同组织同事",
                  i18n_name: { zh_cn: "", en_us: "", ja_jp: "" },
                },
              ],
            },
          });
        }
        return makeJsonResponse({ code: 404, msg: "not found" }, 404);
      },
    });
    const colleagueRes = await apiColleague41050.resolveEntityName({
      kind: "user",
      id: "ou_colleague",
    });
    assert.equal(colleagueRes.status, "ok");
    assert.equal(colleagueRes.name, "同组织同事");

    // When basic_batch returns 99991672 (only contact:user.base:readonly is granted),
    // falls back to GET /contact/v3/users/:id and still resolves the name.
    const apiBaseOnly = new FeishuApiClient({
      appId: "cli_fs",
      appSecret: "sec_fs",
      apiBaseUrl: "https://open.feishu.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/tenant_access_token/internal")) {
          return makeJsonResponse({ code: 0, tenant_access_token: "t-fs", expire: 7200 });
        }
        if (url.includes("/open-apis/contact/v3/users/basic_batch")) {
          return makeJsonResponse(
            { code: 99991672, msg: "missing contact:user.basic_profile:readonly" },
            400
          );
        }
        if (url.includes("/open-apis/contact/v3/users/ou_base_only")) {
          return makeJsonResponse({ code: 0, data: { user: { name: "基础权限用户" } } });
        }
        return makeJsonResponse({ code: 404, msg: "not found" }, 404);
      },
    });
    const baseOnlyRes = await apiBaseOnly.resolveEntityName({
      kind: "user",
      id: "ou_base_only",
    });
    assert.equal(baseOnlyRes.status, "ok");
    assert.equal(baseOnlyRes.name, "基础权限用户");

    // Adapter-level resolve works even without an active connection
    const adapter = new FeishuAdapter({
      apiBaseUrl: "https://open.feishu.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/tenant_access_token/internal")) {
          return makeJsonResponse({ code: 0, tenant_access_token: "t-fs", expire: 7200 });
        }
        return makeJsonResponse({ code: 0, data: { name: "离线也能查到的群" } });
      },
    });
    const now = new Date().toISOString();
    const offlineRes = await adapter.resolveEntityName(
      {
        id: "bot_fs",
        name: "飞书",
        platform: "feishu",
        credentials: { appId: "cli_fs", appSecret: "sec_fs" },
        workspaceDir: process.cwd(),
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: false,
        createdAt: now,
        updatedAt: now,
      },
      { kind: "group", id: "oc_offline" }
    );
    assert.equal(offlineRes.status, "ok");
    assert.equal(offlineRes.name, "离线也能查到的群");
  });

  it("supports optional WeCom corpId/corpSecret contact resolution with token retry, permission mapping, and validation", async () => {
    let tokenCalls = 0;
    let userCalls = 0;
    const contactClient = new WeComContactClient({
      corpId: "ww_corp_1",
      corpSecret: "corp_secret_1",
      apiBaseUrl: "https://qyapi.weixin.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/cgi-bin/gettoken")) {
          tokenCalls += 1;
          return makeJsonResponse({ errcode: 0, access_token: `wc_tok_${tokenCalls}`, expires_in: 7200 });
        }
        if (url.includes("userid=zhangsan")) {
          userCalls += 1;
          if (userCalls === 1) {
            return makeJsonResponse({ errcode: 42001, errmsg: "access_token expired" });
          }
          return makeJsonResponse({ errcode: 0, name: "企微张三" });
        }
        if (url.includes("userid=ip_blocked")) {
          return makeJsonResponse({ errcode: 60020, errmsg: "not allow to access from your ip" });
        }
        return makeJsonResponse({ errcode: 60011, errmsg: "no privilege to access" });
      },
    });

    const okRes = await contactClient.resolveEntityName({ kind: "user", id: "zhangsan" });
    assert.equal(okRes.status, "ok");
    assert.equal(okRes.name, "企微张三");
    assert.equal(tokenCalls, 2);

    const ipDenied = await contactClient.resolveEntityName({ kind: "user", id: "ip_blocked" });
    assert.equal(ipDenied.status, "permission_denied");
    assert.match(ipDenied.detail ?? "", /可信 IP/);

    const groupRes = await contactClient.resolveEntityName({ kind: "group", id: "wr_grp_1" });
    assert.equal(groupRes.status, "unsupported");

    // WeComAdapter credential validation & optional corpId/corpSecret behavior
    const adapter = new WeComAdapter({
      contactApiBaseUrl: "https://qyapi.weixin.test",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("/cgi-bin/gettoken")) {
          return makeJsonResponse({ errcode: 0, access_token: "wc_tok", expires_in: 7200 });
        }
        return makeJsonResponse({ errcode: 0, name: "企微李四" });
      },
    });

    // Basic credentials without corpId/corpSecret are valid
    assert.equal(adapter.validateCredentials({ botId: "b1", secret: "s1" }), null);
    // Providing corpId without corpSecret fails validation
    assert.ok(adapter.validateCredentials({ botId: "b1", secret: "s1", corpId: "ww_1" }));
    // Providing both passes
    assert.equal(
      adapter.validateCredentials({
        botId: "b1",
        secret: "s1",
        corpId: "ww_1",
        corpSecret: "cs_1",
      }),
      null
    );

    const now = new Date().toISOString();
    const baseBot = {
      id: "bot_wc",
      name: "企微测试",
      platform: "wecom",
      workspaceDir: process.cwd(),
      permissionProfile: "readonly" as const,
      welcomeMessage: "",
      enabled: false,
      createdAt: now,
      updatedAt: now,
    };

    const withoutCorp = await adapter.resolveEntityName(
      { ...baseBot, credentials: { botId: "b1", secret: "s1" } },
      { kind: "user", id: "lisi" }
    );
    assert.equal(withoutCorp.status, "unsupported");

    const withCorp = await adapter.resolveEntityName(
      {
        ...baseBot,
        credentials: { botId: "b1", secret: "s1", corpId: "ww_1", corpSecret: "cs_1" },
      },
      { kind: "user", id: "lisi" }
    );
    assert.equal(withCorp.status, "ok");
    assert.equal(withCorp.name, "企微李四");
  });
});

describe("WebServer entity name endpoints & end-to-end flow", () => {
  it("supports GET/PUT /api/bots/:id/names, POST /api/bots/:id/names/refresh, and masks corpSecret", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-web-names-"));
    let remoteUserName = "初始姓名";
    let remoteGroupName = "初始群名";
    let inboundCb: ChannelCallbacks | null = null;

    const mockAdapter: ChannelAdapter = {
      platform: "mock_im",
      displayName: "Mock IM",
      credentialFields: [
        { key: "token", label: "Token", type: "password", required: true },
        { key: "corpId", label: "CorpID", type: "text", required: false },
        { key: "corpSecret", label: "CorpSecret", type: "password", required: false },
      ],
      validateCredentials: (c) => (c.token ? null : "缺少 token"),
      createConnection: (_bot, callbacks): ChannelConnection => {
        inboundCb = callbacks;
        return {
          start: () => callbacks.onStatusChange({ state: "connected" }),
          stop: () => callbacks.onStatusChange({ state: "stopped" }),
          resolveEntityName: async (req: ChannelNameResolveRequest) => {
            if (req.kind === "user") return { status: "ok", name: remoteUserName };
            if (req.kind === "group") return { status: "ok", name: remoteGroupName };
            return { status: "unsupported" };
          },
        };
      },
    };

    const mockRunner: AgentRunner = {
      name: "mock-runner",
      run: async () => ({
        text: "测试回复",
        toolsUsed: [],
        durationMs: 10,
      }),
    };

    const channel = createImChannel({
      dataDir: tmpDir,
      adapters: [mockAdapter],
      runner: mockRunner,
      autoStartEnabledBots: false,
    });
    const webServer = createWebServer(channel, { host: "127.0.0.1", port: 0 });

    try {
      const baseUrl = await webServer.start();
      const bot = channel.store.createBot({
        name: "测试机器人",
        platform: "mock_im",
        credentials: {
          token: "tok_secret_123456",
          corpId: "ww_corp",
          corpSecret: "super_corp_secret_9999",
        },
        workspaceDir: tmpDir,
        permissionProfile: "readonly",
        welcomeMessage: "",
        enabled: true,
      });
      await channel.channelManager.startBot(bot.id);

      // Verify corpSecret is masked in GET /api/bots
      const botsRes = (await fetch(`${baseUrl}/api/bots`).then((r) => r.json())) as {
        bots: Array<{ credentials: Record<string, string> }>;
      };
      assert.notEqual(botsRes.bots[0].credentials.corpSecret, "super_corp_secret_9999");
      assert.match(botsRes.bots[0].credentials.corpSecret, /\*/);

      // Simulate an inbound group message without callback names -> auto-resolved via API
      assert.ok(inboundCb);
      await (inboundCb as ChannelCallbacks).onMessage(
        {
          botConfigId: bot.id,
          platform: "mock_im",
          chatType: "group",
          chatId: "grp_1",
          userId: "usr_1",
          text: "大家好",
        },
        {
          update: () => {},
          finish: () => {},
          fail: () => {},
        }
      );
      await flushAsync();

      const conv1 = (await fetch(
        `${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/conversations`
      ).then((r) => r.json())) as {
        conversations: Array<{ displayName: string; resolvedName?: string }>;
      };
      assert.equal(conv1.conversations[0].displayName, "初始群名");
      assert.equal(conv1.conversations[0].resolvedName, "初始群名");

      // Rename remotely, then force refresh via POST /api/bots/:id/names/refresh
      remoteUserName = "改名后的用户";
      remoteGroupName = "改名后的群";

      const refreshRes = (await fetch(
        `${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/names/refresh`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }
      ).then((r) => r.json())) as {
        ok: boolean;
        summary: { total: number; updated: number };
      };
      assert.equal(refreshRes.ok, true);
      assert.equal(refreshRes.summary.total, 2);
      assert.equal(refreshRes.summary.updated, 2);

      const conv2 = (await fetch(
        `${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/conversations`
      ).then((r) => r.json())) as {
        conversations: Array<{
          displayName: string;
          participantNames?: Record<string, string>;
        }>;
      };
      assert.equal(conv2.conversations[0].displayName, "改名后的群");
      assert.equal(conv2.conversations[0].participantNames?.["usr_1"], "改名后的用户");

      // Set manual alias via PUT /api/bots/:id/names
      const aliasRes = (await fetch(
        `${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/names`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "group", id: "grp_1", alias: "手动群备注" }),
        }
      ).then((r) => r.json())) as { ok: boolean; displayName: string };
      assert.equal(aliasRes.ok, true);
      assert.equal(aliasRes.displayName, "手动群备注");

      const namesRes = (await fetch(
        `${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/names`
      ).then((r) => r.json())) as {
        names: Array<{ kind: string; id: string; alias?: string; resolvedName?: string }>;
      };
      const grpRec = namesRes.names.find((n) => n.kind === "group" && n.id === "grp_1");
      assert.equal(grpRec?.alias, "手动群备注");
      assert.equal(grpRec?.resolvedName, "改名后的群");
    } finally {
      await channel.stop();
      await webServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
