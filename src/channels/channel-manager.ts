import type { DataStore } from "../store/data-store.js";
import { createInitialRuntimeStatus, type BotConfig, type BotRuntimeStatus } from "../types.js";
import type { ChannelRegistry } from "./registry.js";
import type {
  ChannelConnection,
  ChannelNameResolveRequest,
  ChannelNameResolveResult,
  InboundMessage,
  OutboundMessageType,
  ReplyStreamHandle,
  SendMessageRequest,
  SendMessageResult,
} from "./types.js";

export type ChannelSendErrorCode =
  | "BOT_NOT_FOUND"
  | "INVALID_ARGUMENT"
  | "NOT_SUPPORTED"
  | "NOT_CONNECTED"
  | "SEND_FAILED";

function formatUnknownError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message;
    }
    if (typeof record.errmsg === "string" && record.errmsg.trim()) {
      const prefix = record.errcode !== undefined ? `errcode=${String(record.errcode)} ` : "";
      return `${prefix}${record.errmsg}`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

export class ChannelSendError extends Error {
  readonly code: ChannelSendErrorCode;

  constructor(code: ChannelSendErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ChannelSendError";
    this.code = code;
  }
}

export type ChannelMessageHandler = (
  message: InboundMessage,
  reply: ReplyStreamHandle
) => Promise<void>;

export interface ChannelManagerOptions {
  registry: ChannelRegistry;
  store: DataStore;
  onMessage?: ChannelMessageHandler;
  streamThrottleMs?: number;
}

export function createGuardedThrottledReplyHandle(
  inner: ReplyStreamHandle,
  throttleMs = 300
): { handle: ReplyStreamHandle; isFinalized: () => boolean } {
  let finalized = false;
  let lastSentAt = 0;
  let lastSentContent = "";
  let pendingContent: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flushUpdate = async (content: string): Promise<void> => {
    if (finalized) return;
    if (content === lastSentContent) return;
    lastSentContent = content;
    lastSentAt = Date.now();
    try {
      await inner.update(content);
    } catch {
      // Non-fatal intermediate update failure; finish/fail will still deliver final content.
    }
  };

  const handle: ReplyStreamHandle = {
    async update(content: string): Promise<void> {
      if (finalized) return;
      if (content === lastSentContent && pendingContent === null) return;

      const now = Date.now();
      const elapsed = now - lastSentAt;

      if (throttleMs <= 0 || elapsed >= throttleMs) {
        clearTimer();
        pendingContent = null;
        await flushUpdate(content);
        return;
      }

      pendingContent = content;
      if (timer === null) {
        const waitMs = Math.max(0, throttleMs - elapsed);
        timer = setTimeout(() => {
          timer = null;
          if (finalized || pendingContent === null) return;
          const next = pendingContent;
          pendingContent = null;
          void flushUpdate(next);
        }, waitMs);
      }
    },

    async finish(content: string): Promise<void> {
      if (finalized) return;
      finalized = true;
      clearTimer();
      pendingContent = null;
      await inner.finish(content);
    },

    async fail(errorMessage: string): Promise<void> {
      if (finalized) return;
      finalized = true;
      clearTimer();
      pendingContent = null;
      await inner.fail(errorMessage);
    },
  };

  return {
    handle,
    isFinalized: () => finalized,
  };
}

export class ChannelManager {
  private readonly registry: ChannelRegistry;
  private readonly store: DataStore;
  private onMessageHandler?: ChannelMessageHandler;
  private readonly streamThrottleMs: number;

  private readonly connections = new Map<string, ChannelConnection>();
  private readonly statuses = new Map<string, BotRuntimeStatus>();

  constructor(options: ChannelManagerOptions) {
    this.registry = options.registry;
    this.store = options.store;
    this.onMessageHandler = options.onMessage;
    this.streamThrottleMs = options.streamThrottleMs ?? 300;
  }

  setMessageHandler(handler: ChannelMessageHandler): void {
    this.onMessageHandler = handler;
  }

  getStatus(botId: string): BotRuntimeStatus {
    const existing = this.statuses.get(botId);
    if (existing) {
      return { ...existing };
    }
    return createInitialRuntimeStatus();
  }

  getAllStatuses(): Record<string, BotRuntimeStatus> {
    const result: Record<string, BotRuntimeStatus> = {};
    for (const bot of this.store.listBots()) {
      result[bot.id] = this.getStatus(bot.id);
    }
    for (const [id, status] of this.statuses.entries()) {
      result[id] = { ...status };
    }
    return result;
  }

  updateTaskCounts(botId: string, activeTasks: number, queuedTasks: number): void {
    const current = this.statuses.get(botId) ?? createInitialRuntimeStatus();
    this.statuses.set(botId, {
      ...current,
      activeTasks: Math.max(0, activeTasks),
      queuedTasks: Math.max(0, queuedTasks),
    });
  }

  private patchStatus(botId: string, patch: Partial<BotRuntimeStatus>): void {
    const current = this.statuses.get(botId) ?? createInitialRuntimeStatus();
    const next: BotRuntimeStatus = {
      ...current,
      ...patch,
    };
    if (patch.state === "connected") {
      next.lastError = undefined;
      next.connectedAt = patch.connectedAt ?? new Date().toISOString();
    } else if (patch.state === "stopped") {
      next.connectedAt = undefined;
    }
    this.statuses.set(botId, next);
  }

  async startBot(botId: string): Promise<BotRuntimeStatus> {
    const bot = this.store.getBot(botId);
    if (!bot) {
      throw new Error(`Bot "${botId}" not found`);
    }
    return this.startBotConfig(bot);
  }

  async startBotConfig(bot: BotConfig): Promise<BotRuntimeStatus> {
    if (this.connections.has(bot.id)) {
      await this.stopBot(bot.id);
    }

    const adapter = this.registry.get(bot.platform);
    if (!adapter) {
      const msg = `No channel adapter registered for platform "${bot.platform}"`;
      this.patchStatus(bot.id, { state: "error", lastError: msg });
      throw new Error(msg);
    }

    const validationError = adapter.validateCredentials(bot.credentials);
    if (validationError) {
      this.patchStatus(bot.id, { state: "error", lastError: validationError });
      throw new Error(validationError);
    }

    this.patchStatus(bot.id, { state: "connecting", lastError: undefined });

    const connection = adapter.createConnection(bot, {
      onStatusChange: (statusPatch) => {
        // Ignore stale callbacks from replaced connections
        if (this.connections.get(bot.id) !== connection) return;
        this.patchStatus(bot.id, statusPatch);
      },
      onMessage: async (message, rawReply) => {
        const guarded = createGuardedThrottledReplyHandle(rawReply, this.streamThrottleMs);
        try {
          if (!this.onMessageHandler) {
            await guarded.handle.fail("消息处理器尚未初始化");
            return;
          }
          await this.onMessageHandler(message, guarded.handle);
          if (!guarded.isFinalized()) {
            await guarded.handle.finish("已完成处理，但未生成文本回复。");
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!guarded.isFinalized()) {
            try {
              await guarded.handle.fail(`处理请求失败：${msg}`);
            } catch {
              // ignore secondary transport errors
            }
          }
        }
      },
    });

    this.connections.set(bot.id, connection);

    try {
      await connection.start();
    } catch (err) {
      this.connections.delete(bot.id);
      const msg = err instanceof Error ? err.message : String(err);
      this.patchStatus(bot.id, { state: "error", lastError: msg });
      throw err;
    }

    return this.getStatus(bot.id);
  }

  async stopBot(botId: string): Promise<BotRuntimeStatus> {
    const connection = this.connections.get(botId);
    this.connections.delete(botId);
    if (connection) {
      try {
        await connection.stop();
      } catch {
        // ignore stop errors
      }
    }
    this.patchStatus(botId, { state: "stopped", lastError: undefined });
    return this.getStatus(botId);
  }

  async restartBot(botId: string): Promise<BotRuntimeStatus> {
    await this.stopBot(botId);
    return this.startBot(botId);
  }

  async startEnabledBots(): Promise<void> {
    const bots = this.store.listBots().filter((b) => b.enabled);
    for (const bot of bots) {
      try {
        await this.startBotConfig(bot);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[channel-manager] Failed to start bot "${bot.name}" (${bot.id}): ${msg}`);
      }
    }
  }

  async sendMessage(botId: string, request: SendMessageRequest): Promise<SendMessageResult> {
    const bot = this.store.getBot(botId);
    if (!bot) {
      throw new ChannelSendError("BOT_NOT_FOUND", `找不到机器人配置（${botId}）`);
    }

    const chatId = typeof request.chatId === "string" ? request.chatId.trim() : "";
    if (!chatId) {
      throw new ChannelSendError("INVALID_ARGUMENT", "请填写目标 chatId");
    }

    if (
      request.chatType !== undefined &&
      request.chatType !== "single" &&
      request.chatType !== "group"
    ) {
      throw new ChannelSendError("INVALID_ARGUMENT", `不支持的 chatType：${String(request.chatType)}`);
    }

    if (request.type !== undefined && request.type !== "markdown" && request.type !== "text") {
      throw new ChannelSendError("INVALID_ARGUMENT", `不支持的消息类型：${String(request.type)}`);
    }

    const rawContent = typeof request.content === "string" ? request.content : "";
    if (!rawContent.trim()) {
      throw new ChannelSendError("INVALID_ARGUMENT", "消息内容不能为空");
    }

    const messageType: OutboundMessageType = request.type ?? "markdown";

    const adapter = this.registry.get(bot.platform);
    const connection = this.connections.get(botId);
    if (!connection) {
      if (adapter && !adapter.supportsProactiveSend) {
        throw new ChannelSendError(
          "NOT_SUPPORTED",
          `平台 "${adapter.displayName}" 暂不支持主动发送消息`
        );
      }
      throw new ChannelSendError("NOT_CONNECTED", "机器人尚未启动，请先启动 IM 长连接后再发送消息");
    }

    if (typeof connection.sendMessage !== "function") {
      const displayName = adapter?.displayName ?? bot.platform;
      throw new ChannelSendError("NOT_SUPPORTED", `平台 "${displayName}" 暂不支持主动发送消息`);
    }

    const status = this.getStatus(botId);
    if (status.state !== "connected") {
      throw new ChannelSendError(
        "NOT_CONNECTED",
        `机器人当前未在线（状态：${status.state}），请等待长连接就绪后重试`
      );
    }

    try {
      const res = await connection.sendMessage(
        {
          chatId,
          chatType: request.chatType,
        },
        {
          type: messageType,
          content: rawContent,
        }
      );

      return {
        botConfigId: bot.id,
        platform: bot.platform,
        chatId,
        chatType: request.chatType,
        type: messageType,
        sentAt: new Date().toISOString(),
        raw: res && typeof res === "object" && "raw" in res ? res.raw : undefined,
      };
    } catch (err) {
      if (err instanceof ChannelSendError) {
        throw err;
      }
      const msg = formatUnknownError(err);
      throw new ChannelSendError("SEND_FAILED", `主动发送消息失败：${msg}`, { cause: err });
    }
  }

  async resolveEntityName(
    botId: string,
    request: ChannelNameResolveRequest
  ): Promise<ChannelNameResolveResult> {
    const bot = this.store.getBot(botId);
    if (!bot) {
      return { status: "unsupported", detail: `找不到机器人配置（${botId}）` };
    }

    const connection = this.connections.get(botId);
    if (connection && typeof connection.resolveEntityName === "function") {
      try {
        return await connection.resolveEntityName(request);
      } catch (err) {
        return {
          status: "error",
          detail: formatUnknownError(err),
        };
      }
    }

    const adapter = this.registry.get(bot.platform);
    if (adapter && typeof adapter.resolveEntityName === "function") {
      try {
        return await adapter.resolveEntityName(bot, request);
      } catch (err) {
        return {
          status: "error",
          detail: formatUnknownError(err),
        };
      }
    }

    return {
      status: "unsupported",
      detail: `平台 "${adapter?.displayName ?? bot.platform}" 暂不支持自动查询名称`,
    };
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.connections.keys());
    await Promise.allSettled(ids.map((id) => this.stopBot(id)));
  }
}
