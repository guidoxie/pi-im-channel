import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChannelSendError, type ChannelManager } from "../channels/channel-manager.js";
import type { ChannelRegistry } from "../channels/registry.js";
import type { OutboundChatType, OutboundMessageType } from "../channels/types.js";
import type { AgentRunner } from "../runners/types.js";
import type { ChannelOrchestrator } from "../runtime/channel-orchestrator.js";
import { NameResolver } from "../runtime/name-resolver.js";
import type { TaskQueue } from "../runtime/task-queue.js";
import type { DataStore } from "../store/data-store.js";
import type {
  BotConfig,
  NameEntityKind,
  PermissionProfile,
  RunLogChatType,
  RunLogStatus,
  ThinkingLevel,
} from "../types.js";

const MAX_JSON_BODY_BYTES = 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export interface WebServerOptions {
  host?: string;
  port?: number;
  publicDir?: string;
  registry: ChannelRegistry;
  store: DataStore;
  runner: AgentRunner;
  channelManager: ChannelManager;
  orchestrator: ChannelOrchestrator;
  taskQueue: TaskQueue;
  nameResolver?: NameResolver;
}

function resolveDefaultPublicDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "../../public");
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("请求体必须是 JSON 对象"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });

    req.on("error", reject);
  });
}

function parsePermissionProfile(raw: unknown): PermissionProfile {
  if (raw === "scripts" || raw === "workspace_rw" || raw === "readonly") {
    return raw;
  }
  return "readonly";
}

function parseThinking(raw: unknown): ThinkingLevel | undefined {
  const allowed = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  if (typeof raw === "string" && allowed.has(raw.trim())) {
    return raw.trim() as ThinkingLevel;
  }
  return undefined;
}

function parseChatType(raw: string | null): RunLogChatType | undefined {
  if (raw === "group" || raw === "single") {
    return raw;
  }
  return undefined;
}

function parseLogStatus(raw: string | null): RunLogStatus | undefined {
  if (raw === "ok" || raw === "error" || raw === "reset") {
    return raw;
  }
  return undefined;
}

export class WebServer {
  readonly host: string;
  readonly port: number;
  private readonly publicDir: string;
  private readonly registry: ChannelRegistry;
  private readonly store: DataStore;
  private readonly runner: AgentRunner;
  private readonly channelManager: ChannelManager;
  private readonly orchestrator: ChannelOrchestrator;
  private readonly taskQueue: TaskQueue;
  private readonly nameResolver: NameResolver;

  private server: http.Server | null = null;
  private boundPort: number;

  constructor(options: WebServerOptions) {
    this.host = options.host ?? "127.0.0.1";
    const envPort = Number(process.env.IM_CHANNEL_PORT);
    this.port =
      options.port ?? (Number.isFinite(envPort) && envPort >= 0 ? Math.floor(envPort) : 3456);
    this.boundPort = this.port;
    this.publicDir = options.publicDir ?? resolveDefaultPublicDir();
    this.registry = options.registry;
    this.store = options.store;
    this.runner = options.runner;
    this.channelManager = options.channelManager;
    this.orchestrator = options.orchestrator;
    this.taskQueue = options.taskQueue;
    this.nameResolver =
      options.nameResolver ??
      new NameResolver({
        store: options.store,
        resolveFromPlatform: (botId, req) => options.channelManager.resolveEntityName(botId, req),
      });
  }

  get url(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  async start(): Promise<string> {
    if (this.server) {
      return this.url;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (address && typeof address === "object") {
      this.boundPort = address.port;
    }

    this.server = server;
    return this.url;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const active = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
    });
  }

  private serializeBot(bot: BotConfig) {
    const adapter = this.registry.get(bot.platform);
    return {
      ...bot,
      platformDisplayName: adapter?.displayName ?? bot.platform,
      supportsProactiveSend: Boolean(adapter?.supportsProactiveSend),
      credentials: this.registry.maskCredentials(bot.platform, bot.credentials),
      runtimeStatus: this.channelManager.getStatus(bot.id),
      workspaceInspect: this.store.inspectWorkspaceDir(bot.workspaceDir),
      logSummary: this.store.getBotRunLogSummary(bot.id),
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", `http://${this.host}:${this.boundPort}`);
    const pathname = parsedUrl.pathname;

    try {
      if (pathname.startsWith("/api/")) {
        await this.handleApi(method, pathname, parsedUrl, req, res);
        return;
      }

      if (method === "GET" || method === "HEAD") {
        this.serveStatic(pathname, res, method === "HEAD");
        return;
      }

      sendJson(res, 405, { error: "Method Not Allowed" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: message });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  private async handleApi(
    method: string,
    pathname: string,
    parsedUrl: URL,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    // GET /api/health
    if (method === "GET" && pathname === "/api/health") {
      const runnerHealth = this.runner.checkHealth
        ? await this.runner.checkHealth()
        : { ok: true, detail: this.runner.name };
      sendJson(res, 200, {
        ok: runnerHealth.ok,
        runner: {
          name: this.runner.name,
          ...runnerHealth,
        },
        channels: this.registry.listDescriptors(),
        dataDir: this.store.dataDir,
        queue: this.taskQueue.getGlobalStats(),
      });
      return;
    }

    // GET /api/channels
    if (method === "GET" && pathname === "/api/channels") {
      sendJson(res, 200, {
        channels: this.registry.listDescriptors(),
      });
      return;
    }

    // POST /api/channels/:platform/qr/generate
    const qrGenMatch = pathname.match(/^\/api\/channels\/([^/]+)\/qr\/generate$/);
    if (method === "POST" && qrGenMatch) {
      const platform = decodeURIComponent(qrGenMatch[1]);
      const adapter = this.registry.get(platform);
      if (!adapter) {
        sendJson(res, 404, { error: `未知的 IM 平台：${platform}` });
        return;
      }
      if (!adapter.qrOnboarding) {
        sendJson(res, 400, { error: `平台 "${adapter.displayName}" 不支持扫码绑定` });
        return;
      }
      try {
        const qr = await adapter.qrOnboarding.generate();
        sendJson(res, 200, qr);
      } catch (err) {
        sendJson(res, 502, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // GET /api/channels/:platform/qr/status?scode=...
    const qrStatusMatch = pathname.match(/^\/api\/channels\/([^/]+)\/qr\/status$/);
    if (method === "GET" && qrStatusMatch) {
      const platform = decodeURIComponent(qrStatusMatch[1]);
      const adapter = this.registry.get(platform);
      if (!adapter) {
        sendJson(res, 404, { error: `未知的 IM 平台：${platform}` });
        return;
      }
      if (!adapter.qrOnboarding) {
        sendJson(res, 400, { error: `平台 "${adapter.displayName}" 不支持扫码绑定` });
        return;
      }
      const scode = parsedUrl.searchParams.get("scode") ?? "";
      const result = await adapter.qrOnboarding.poll(scode);
      sendJson(res, 200, result);
      return;
    }

    // POST /api/workspace/inspect
    if (method === "POST" && pathname === "/api/workspace/inspect") {
      const body = await readJsonBody(req);
      const dirPath = typeof body.path === "string" ? body.path : "";
      sendJson(res, 200, this.store.inspectWorkspaceDir(dirPath));
      return;
    }

    // GET /api/logs
    if (method === "GET" && pathname === "/api/logs") {
      const botConfigId = parsedUrl.searchParams.get("botConfigId") || undefined;
      const chatType = parseChatType(parsedUrl.searchParams.get("chatType"));
      const chatId = parsedUrl.searchParams.get("chatId") || undefined;
      const userId = parsedUrl.searchParams.get("userId") || undefined;
      const status = parseLogStatus(parsedUrl.searchParams.get("status"));
      const keyword = parsedUrl.searchParams.get("q") || undefined;
      const limitRaw = Number(parsedUrl.searchParams.get("limit"));
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : 150;
      const logs = this.store.listRunLogs({
        botConfigId,
        chatType,
        chatId,
        userId,
        status,
        keyword,
        limit,
      });
      const facets = this.store.getRunLogFacets(botConfigId);
      sendJson(res, 200, { logs, facets });
      return;
    }

    // GET /api/bots
    if (method === "GET" && pathname === "/api/bots") {
      const bots = this.store.listBots().map((bot) => this.serializeBot(bot));
      sendJson(res, 200, { bots });
      return;
    }

    // POST /api/bots
    if (method === "POST" && pathname === "/api/bots") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const platform = typeof body.platform === "string" ? body.platform.trim() : "";
      const workspaceDir = typeof body.workspaceDir === "string" ? body.workspaceDir.trim() : "";
      const enabled = Boolean(body.enabled);
      const permissionProfile = parsePermissionProfile(body.permissionProfile);

      if (!name) {
        sendJson(res, 400, { error: "请填写机器人名称" });
        return;
      }
      const adapter = this.registry.get(platform);
      if (!adapter) {
        sendJson(res, 400, { error: `不支持的 IM 平台：${platform || "(空)"}` });
        return;
      }
      if (!workspaceDir) {
        sendJson(res, 400, { error: "请填写绑定的本地项目目录" });
        return;
      }
      const inspect = this.store.inspectWorkspaceDir(workspaceDir);
      if (!inspect.exists || !inspect.isDirectory) {
        sendJson(res, 400, { error: `工作区目录不存在或不是目录：${workspaceDir}` });
        return;
      }

      const rawCredentials =
        body.credentials && typeof body.credentials === "object" && !Array.isArray(body.credentials)
          ? (body.credentials as Record<string, unknown>)
          : {};
      const credentials: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawCredentials)) {
        if (typeof v === "string") {
          credentials[k] = v.trim();
        }
      }

      const hasAnyCredential = Object.values(credentials).some((v) => v.length > 0);
      if (enabled || hasAnyCredential) {
        const credErr = adapter.validateCredentials(credentials);
        if (credErr) {
          sendJson(res, 400, { error: credErr });
          return;
        }
      }

      const created = this.store.createBot({
        name,
        platform,
        credentials,
        workspaceDir: inspect.resolvedPath,
        permissionProfile,
        model: typeof body.model === "string" ? body.model.trim() || undefined : undefined,
        thinking: parseThinking(body.thinking),
        welcomeMessage:
          typeof body.welcomeMessage === "string"
            ? body.welcomeMessage
            : "你好！我是本地项目助手，直接发消息即可提问；发送 /new 开启新对话，发送 /bind 切换项目会话。",
        enabled,
      });

      if (created.enabled) {
        try {
          await this.channelManager.startBotConfig(created);
        } catch {
          // status already records error; return created bot with status
        }
      }

      sendJson(res, 201, { bot: this.serializeBot(created) });
      return;
    }

    // PUT /api/bots/:id
    const botIdMatch = pathname.match(/^\/api\/bots\/([^/]+)$/);
    if (method === "PUT" && botIdMatch) {
      const id = decodeURIComponent(botIdMatch[1]);
      const existing = this.store.getBot(id);
      if (!existing) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }

      const body = await readJsonBody(req);
      const nextPlatform =
        typeof body.platform === "string" && body.platform.trim()
          ? body.platform.trim()
          : existing.platform;
      const adapter = this.registry.get(nextPlatform);
      if (!adapter) {
        sendJson(res, 400, { error: `不支持的 IM 平台：${nextPlatform}` });
        return;
      }

      let nextWorkspaceDir = existing.workspaceDir;
      if (typeof body.workspaceDir === "string" && body.workspaceDir.trim()) {
        const inspect = this.store.inspectWorkspaceDir(body.workspaceDir);
        if (!inspect.exists || !inspect.isDirectory) {
          sendJson(res, 400, { error: `工作区目录不存在或不是目录：${body.workspaceDir}` });
          return;
        }
        nextWorkspaceDir = inspect.resolvedPath;
      }

      // Preserve existing password credentials when omitted or left blank in edit form
      const mergedCredentials: Record<string, string> =
        nextPlatform === existing.platform ? { ...existing.credentials } : {};
      if (
        body.credentials &&
        typeof body.credentials === "object" &&
        !Array.isArray(body.credentials)
      ) {
        const passwordKeys = new Set(
          adapter.credentialFields.filter((f) => f.type === "password").map((f) => f.key)
        );
        for (const [k, v] of Object.entries(body.credentials as Record<string, unknown>)) {
          if (typeof v !== "string") continue;
          const trimmed = v.trim();
          if (passwordKeys.has(k) && trimmed === "") {
            continue;
          }
          mergedCredentials[k] = trimmed;
        }
      }

      const nextEnabled =
        body.enabled !== undefined ? Boolean(body.enabled) : existing.enabled;
      if (nextEnabled) {
        const credErr = adapter.validateCredentials(mergedCredentials);
        if (credErr) {
          sendJson(res, 400, { error: credErr });
          return;
        }
      }

      const updated = this.store.updateBot(id, {
        name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing.name,
        platform: nextPlatform,
        credentials: mergedCredentials,
        workspaceDir: nextWorkspaceDir,
        permissionProfile:
          body.permissionProfile !== undefined
            ? parsePermissionProfile(body.permissionProfile)
            : existing.permissionProfile,
        model:
          body.model !== undefined
            ? typeof body.model === "string"
              ? body.model.trim() || undefined
              : undefined
            : existing.model,
        thinking:
          body.thinking !== undefined ? parseThinking(body.thinking) : existing.thinking,
        welcomeMessage:
          typeof body.welcomeMessage === "string"
            ? body.welcomeMessage
            : existing.welcomeMessage,
        enabled: nextEnabled,
      });

      const workspaceChanged =
        path.resolve(existing.workspaceDir) !== path.resolve(updated.workspaceDir);
      const unboundSessions = workspaceChanged
        ? this.orchestrator.unbindBotSessions(id)
        : 0;

      const credentialsChanged =
        nextPlatform !== existing.platform ||
        JSON.stringify(existing.credentials) !== JSON.stringify(updated.credentials);
      if (credentialsChanged) {
        this.nameResolver.clearBotFailureCache(id);
      }

      const currentStatus = this.channelManager.getStatus(id);
      if (updated.enabled) {
        try {
          await this.channelManager.restartBot(id);
        } catch {
          // status captures error
        }
      } else if (currentStatus.state !== "stopped") {
        await this.channelManager.stopBot(id);
      }

      sendJson(res, 200, {
        bot: this.serializeBot(updated),
        unboundSessions,
      });
      return;
    }

    // DELETE /api/bots/:id
    if (method === "DELETE" && botIdMatch) {
      const id = decodeURIComponent(botIdMatch[1]);
      const existing = this.store.getBot(id);
      if (!existing) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      await this.channelManager.stopBot(id);
      this.orchestrator.unbindBotSessions(id);
      this.store.deleteBot(id);
      sendJson(res, 200, { ok: true, id });
      return;
    }

    // POST /api/bots/:id/start
    const startMatch = pathname.match(/^\/api\/bots\/([^/]+)\/start$/);
    if (method === "POST" && startMatch) {
      const id = decodeURIComponent(startMatch[1]);
      const existing = this.store.getBot(id);
      if (!existing) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      const updated = this.store.updateBot(id, { enabled: true });
      try {
        await this.channelManager.startBotConfig(updated);
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : String(err),
          bot: this.serializeBot(updated),
        });
        return;
      }
      sendJson(res, 200, { bot: this.serializeBot(updated) });
      return;
    }

    // POST /api/bots/:id/stop
    const stopMatch = pathname.match(/^\/api\/bots\/([^/]+)\/stop$/);
    if (method === "POST" && stopMatch) {
      const id = decodeURIComponent(stopMatch[1]);
      const existing = this.store.getBot(id);
      if (!existing) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      const updated = this.store.updateBot(id, { enabled: false });
      await this.channelManager.stopBot(id);
      sendJson(res, 200, { bot: this.serializeBot(updated) });
      return;
    }

    // POST /api/bots/:id/send
    const sendMatch = pathname.match(/^\/api\/bots\/([^/]+)\/send$/);
    if (method === "POST" && sendMatch) {
      const id = decodeURIComponent(sendMatch[1]);
      const bot = this.store.getBot(id);
      if (!bot) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }

      const body = await readJsonBody(req);
      const chatId = typeof body.chatId === "string" ? body.chatId.trim() : "";
      const content = typeof body.content === "string" ? body.content : "";

      let chatType: OutboundChatType | undefined;
      if (body.chatType !== undefined && body.chatType !== null && body.chatType !== "") {
        if (body.chatType === "single" || body.chatType === "group") {
          chatType = body.chatType;
        } else {
          sendJson(res, 400, { error: `不支持的 chatType：${String(body.chatType)}（可选 single 或 group）` });
          return;
        }
      }

      let messageType: OutboundMessageType | undefined;
      if (body.type !== undefined && body.type !== null && body.type !== "") {
        if (body.type === "markdown" || body.type === "text") {
          messageType = body.type;
        } else {
          sendJson(res, 400, { error: `不支持的消息类型：${String(body.type)}（可选 markdown 或 text）` });
          return;
        }
      }

      try {
        const result = await this.channelManager.sendMessage(bot.id, {
          chatId,
          chatType,
          type: messageType,
          content,
        });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        if (err instanceof ChannelSendError) {
          const statusByCode: Record<typeof err.code, number> = {
            BOT_NOT_FOUND: 404,
            INVALID_ARGUMENT: 400,
            NOT_SUPPORTED: 400,
            NOT_CONNECTED: 409,
            SEND_FAILED: 502,
          };
          sendJson(res, statusByCode[err.code] ?? 500, {
            error: err.message,
            code: err.code,
          });
          return;
        }
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // GET /api/bots/:id/conversations
    const conversationsMatch = pathname.match(/^\/api\/bots\/([^/]+)\/conversations$/);
    if (method === "GET" && conversationsMatch) {
      const id = decodeURIComponent(conversationsMatch[1]);
      const bot = this.store.getBot(id);
      if (!bot) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      const chatType = parseChatType(parsedUrl.searchParams.get("chatType"));
      const keyword = parsedUrl.searchParams.get("q") || undefined;
      const tree = this.store.getBotConversationsTree(bot.id, { chatType, keyword });
      sendJson(res, 200, tree);
      return;
    }

    // GET /api/bots/:id/names
    const namesMatch = pathname.match(/^\/api\/bots\/([^/]+)\/names$/);
    if (method === "GET" && namesMatch) {
      const id = decodeURIComponent(namesMatch[1]);
      const bot = this.store.getBot(id);
      if (!bot) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      sendJson(res, 200, {
        names: this.store.listEntityNameRecords(bot.id),
      });
      return;
    }

    // PUT /api/bots/:id/names
    if (method === "PUT" && namesMatch) {
      const id = decodeURIComponent(namesMatch[1]);
      const bot = this.store.getBot(id);
      if (!bot) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      const body = await readJsonBody(req);
      const kind = body.kind === "group" || body.kind === "user" ? (body.kind as NameEntityKind) : null;
      const entityId = typeof body.id === "string" ? body.id.trim() : "";
      const alias = typeof body.alias === "string" ? body.alias : "";
      if (!kind) {
        sendJson(res, 400, { error: "参数 kind 必须是 user 或 group" });
        return;
      }
      if (!entityId) {
        sendJson(res, 400, { error: "参数 id 不能为空" });
        return;
      }
      const result = this.nameResolver.setAlias(bot.id, kind, entityId, alias);
      sendJson(res, 200, {
        ok: true,
        ...result,
      });
      return;
    }

    // POST /api/bots/:id/names/refresh
    const namesRefreshMatch = pathname.match(/^\/api\/bots\/([^/]+)\/names\/refresh$/);
    if (method === "POST" && namesRefreshMatch) {
      const id = decodeURIComponent(namesRefreshMatch[1]);
      const bot = this.store.getBot(id);
      if (!bot) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      const body = await readJsonBody(req);
      let explicitTargets: Array<{ kind: NameEntityKind; id: string }> | undefined;
      if (Array.isArray(body.targets)) {
        explicitTargets = [];
        for (const item of body.targets) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const kind = rec.kind === "group" || rec.kind === "user" ? (rec.kind as NameEntityKind) : null;
          const targetId = typeof rec.id === "string" ? rec.id.trim() : "";
          if (kind && targetId) {
            explicitTargets.push({ kind, id: targetId });
          }
        }
      }
      const summary = await this.nameResolver.refreshBotEntities(bot.id, explicitTargets);
      sendJson(res, 200, {
        ok: true,
        summary,
      });
      return;
    }

    // GET /api/bots/:id/conversations/messages
    const convMessagesMatch = pathname.match(/^\/api\/bots\/([^/]+)\/conversations\/messages$/);
    if (method === "GET" && convMessagesMatch) {
      const id = decodeURIComponent(convMessagesMatch[1]);
      const bot = this.store.getBot(id);
      if (!bot) {
        sendJson(res, 404, { error: `机器人不存在：${id}` });
        return;
      }
      const chatType = parseChatType(parsedUrl.searchParams.get("chatType"));
      const chatId = parsedUrl.searchParams.get("chatId") || "";
      const sessionId = parsedUrl.searchParams.get("sessionId") || "";
      if (!chatType || !chatId || !sessionId) {
        sendJson(res, 400, { error: "缺少必要参数：chatType、chatId、sessionId" });
        return;
      }
      const messages = this.store.listSessionMessages({
        botConfigId: bot.id,
        chatType,
        chatId,
        sessionId,
      });
      sendJson(res, 200, { messages });
      return;
    }

    sendJson(res, 404, { error: `API 路径不存在：${pathname}` });
  }

  private serveStatic(pathname: string, res: ServerResponse, headOnly: boolean): void {
    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    const normalized = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, "");
    const resolvedPublic = path.resolve(this.publicDir);
    const fullPath = path.resolve(resolvedPublic, `.${normalized.startsWith("/") ? normalized : `/${normalized}`}`);

    if (!fullPath.startsWith(resolvedPublic)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const content = fs.readFileSync(fullPath);

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": content.byteLength,
      "Cache-Control": "no-cache",
    });
    if (headOnly) {
      res.end();
    } else {
      res.end(content);
    }
  }
}
