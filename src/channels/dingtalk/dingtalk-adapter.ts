import crypto from "node:crypto";
import type { BotConfig } from "../../types.js";
import type {
  ChannelAdapter,
  ChannelCallbacks,
  ChannelConnection,
  ChannelCredentialField,
  ChannelNameResolveRequest,
  ChannelNameResolveResult,
  ChannelQrOnboarding,
  InboundMessage,
  OutboundChatType,
  OutboundMessage,
  OutboundMessageTarget,
  ReplyStreamHandle,
} from "../types.js";
import { DingTalkApiClient, formatDingTalkError } from "./api-client.js";
import { DingTalkQrOnboarding, type DingTalkQrOnboardingOptions } from "./qr-onboarding.js";
import { DingTalkStreamClient } from "./stream-client.js";
import type {
  DingTalkFetchFn,
  DingTalkLogger,
  DingTalkRobotCallbackPayload,
  DingTalkStreamDownFrame,
  DingTalkWebSocketFactory,
} from "./types.js";

const DINGTALK_MAX_CONTENT_BYTES = 19_500;
const DEDUP_CACHE_LIMIT = 500;
const KNOWN_CHAT_CACHE_LIMIT = 500;
const SESSION_WEBHOOK_EXPIRY_BUFFER_MS = 5_000;
const DEFAULT_CARD_CONTENT_KEY = "content";

export interface DingTalkAdapterOptions {
  apiBaseUrl?: string;
  oapiBaseUrl?: string;
  fetchFn?: DingTalkFetchFn;
  createWebSocket?: DingTalkWebSocketFactory;
  keepAliveIntervalMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  qrOnboarding?: ChannelQrOnboarding | DingTalkQrOnboardingOptions;
}

export function stripDingTalkMentions(text: string, chatType: "single" | "group"): string {
  const trimmed = text.trim();
  if (chatType !== "group") {
    return trimmed;
  }
  // DingTalk group mentions may use standard spaces or \u2005 after @Name
  return trimmed.replace(/(?:^|\s)@[^\s\u2005]+[\s\u2005]*/g, " ").trim();
}

export function extractDingTalkMessageText(payload: DingTalkRobotCallbackPayload): string {
  const msgtype = (payload.msgtype ?? "").trim();

  if (msgtype === "richText" || Array.isArray(payload.content?.richText)) {
    const items = payload.content?.richText ?? [];
    const parts: string[] = [];
    for (const item of items) {
      if (item && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
    const joined = parts.join("").trim();
    if (joined) {
      return joined;
    }
  }

  if (msgtype === "text" || typeof payload.text?.content === "string") {
    const text = payload.text?.content?.trim() ?? "";
    if (text) {
      return text;
    }
  }

  if (msgtype === "markdown") {
    const md = payload.markdown?.text?.trim() || payload.content?.text?.trim() || "";
    if (md) {
      return md;
    }
  }

  if (msgtype === "audio" && typeof payload.content?.recognition === "string") {
    return payload.content.recognition.trim();
  }

  if (typeof payload.content?.text === "string") {
    return payload.content.text.trim();
  }

  return "";
}

export function deriveDingTalkTitle(content: string, fallback = "AI 回复"): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
        .replace(/^\s*>\s*/, "")
        .replace(/[`*_~]/g, "")
        .trim()
    )
    .filter(Boolean);

  const first = lines[0];
  if (!first) {
    return fallback;
  }
  return first.length > 40 ? `${first.slice(0, 40)}...` : first;
}

export function truncateDingTalkBytes(text: string, maxBytes = DINGTALK_MAX_CONTENT_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return text;
  }
  const suffix = "\n\n...(内容过长，已截断)";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const target = Math.max(0, maxBytes - suffixBytes);

  let end = target;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8") + suffix;
}

export function inferDingTalkChatType(
  chatId: string,
  knownChatTypes?: ReadonlyMap<string, OutboundChatType>
): OutboundChatType {
  const known = knownChatTypes?.get(chatId);
  if (known) {
    return known;
  }
  return chatId.startsWith("cid") ? "group" : "single";
}

function createDingTalkLogger(botName: string): DingTalkLogger {
  const prefix = `[dingtalk:${botName}]`;
  return {
    debug: () => {},
    info: (msg, ...args) => {
      if (process.env.DEBUG_DINGTALK === "1") {
        console.info(prefix, msg, ...args);
      }
    },
    warn: (msg, ...args) => console.warn(prefix, msg, ...args),
    error: (msg, ...args) => console.error(prefix, msg, ...args),
  };
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly platform = "dingtalk";
  readonly displayName = "钉钉";
  readonly credentialFields: ChannelCredentialField[] = [
    {
      key: "clientId",
      label: "Client ID (AppKey)",
      type: "text",
      required: true,
      placeholder: "钉钉企业内部应用 Client ID / AppKey",
    },
    {
      key: "clientSecret",
      label: "Client Secret (AppSecret)",
      type: "password",
      required: true,
      placeholder: "钉钉企业内部应用 Client Secret / AppSecret",
    },
    {
      key: "robotCode",
      label: "Robot Code（可选）",
      type: "text",
      required: false,
      placeholder: "留空默认与 Client ID 相同",
    },
    {
      key: "cardTemplateId",
      label: "AI 卡片模板 ID（可选）",
      type: "text",
      required: false,
      placeholder: "填写后启用 AI 卡片流式回复，留空自动使用 Markdown 回复",
    },
    {
      key: "cardContentKey",
      label: "AI 卡片内容变量名（可选）",
      type: "text",
      required: false,
      placeholder: "留空默认 content（对应卡片模板内的流式文本变量名）",
    },
  ];
  readonly qrOnboarding: ChannelQrOnboarding;
  readonly supportsProactiveSend = true;

  private readonly options: DingTalkAdapterOptions;

  constructor(options: DingTalkAdapterOptions = {}) {
    this.options = options;
    if (
      options.qrOnboarding &&
      typeof (options.qrOnboarding as ChannelQrOnboarding).generate === "function" &&
      typeof (options.qrOnboarding as ChannelQrOnboarding).poll === "function"
    ) {
      this.qrOnboarding = options.qrOnboarding as ChannelQrOnboarding;
    } else {
      const qrOpts = (options.qrOnboarding as DingTalkQrOnboardingOptions | undefined) ?? {};
      this.qrOnboarding = new DingTalkQrOnboarding({
        ...qrOpts,
        fetchFn: qrOpts.fetchFn ?? options.fetchFn,
      });
    }
  }

  validateCredentials(credentials: Record<string, string>): string | null {
    const clientId = (credentials.clientId ?? "").trim();
    const clientSecret = (credentials.clientSecret ?? "").trim();
    if (!clientId) {
      return "请填写钉钉 Client ID (AppKey)";
    }
    if (!clientSecret) {
      return "请填写钉钉 Client Secret (AppSecret)";
    }
    return null;
  }

  createConnection(bot: BotConfig, callbacks: ChannelCallbacks): ChannelConnection {
    const clientId = (bot.credentials.clientId ?? "").trim();
    const clientSecret = (bot.credentials.clientSecret ?? "").trim();
    const robotCode = (bot.credentials.robotCode ?? "").trim() || clientId;
    const cardTemplateId = (bot.credentials.cardTemplateId ?? "").trim();
    const cardContentKey =
      (bot.credentials.cardContentKey ?? "").trim() || DEFAULT_CARD_CONTENT_KEY;
    const logger = createDingTalkLogger(bot.name);

    const api = new DingTalkApiClient({
      clientId,
      clientSecret,
      robotCode,
      apiBaseUrl: this.options.apiBaseUrl,
      oapiBaseUrl: this.options.oapiBaseUrl,
      fetchFn: this.options.fetchFn,
    });

    let streamClient: DingTalkStreamClient | null = null;
    let stopped = false;

    const seenMsgIds = new Set<string>();
    const knownChatTypes = new Map<string, OutboundChatType>();

    const rememberMsgId = (msgId: string | undefined): boolean => {
      if (!msgId) return false;
      if (seenMsgIds.has(msgId)) return true;
      seenMsgIds.add(msgId);
      if (seenMsgIds.size > DEDUP_CACHE_LIMIT) {
        const oldest = seenMsgIds.values().next().value;
        if (oldest !== undefined) {
          seenMsgIds.delete(oldest);
        }
      }
      return false;
    };

    const rememberChatType = (chatId: string, chatType: OutboundChatType): void => {
      knownChatTypes.set(chatId, chatType);
      if (knownChatTypes.size > KNOWN_CHAT_CACHE_LIMIT) {
        const oldest = knownChatTypes.keys().next().value;
        if (oldest !== undefined) {
          knownChatTypes.delete(oldest);
        }
      }
    };

    const createReplyHandle = (ctx: {
      chatType: OutboundChatType;
      chatId: string;
      sessionWebhook?: string;
      sessionWebhookExpiredTime?: number;
    }): ReplyStreamHandle => {
      let opChain: Promise<void> = Promise.resolve();
      let cardTrackId: string | null = null;
      let cardFailed = false;

      const enqueue = (task: () => Promise<void>): Promise<void> => {
        const next = opChain.then(task);
        // Keep the chain alive even if an individual step throws
        opChain = next.catch(() => {});
        return next;
      };

      const deliverFallbackMarkdown = async (content: string): Promise<void> => {
        const safe = truncateDingTalkBytes(content);
        const title = deriveDingTalkTitle(safe);
        const webhookValid =
          Boolean(ctx.sessionWebhook) &&
          (!ctx.sessionWebhookExpiredTime ||
            Date.now() < ctx.sessionWebhookExpiredTime - SESSION_WEBHOOK_EXPIRY_BUFFER_MS);

        if (webhookValid && ctx.sessionWebhook) {
          try {
            await api.replyBySessionWebhook({
              sessionWebhook: ctx.sessionWebhook,
              messageType: "markdown",
              title,
              content: safe,
            });
            return;
          } catch (err) {
            logger.warn(
              "sessionWebhook reply failed, falling back to OpenAPI send:",
              formatDingTalkError(err)
            );
          }
        }

        await api.sendProactiveMessage({
          chatType: ctx.chatType,
          chatId: ctx.chatId,
          messageType: "markdown",
          title,
          content: safe,
        });
      };

      const finalizeReply = async (content: string, isError: boolean): Promise<void> => {
        if (stopped) return;
        const safe = truncateDingTalkBytes(
          content || (isError ? "处理失败" : "（无回复内容）")
        );

        if (cardTrackId && !cardFailed) {
          try {
            await api.streamAiCard({
              outTrackId: cardTrackId,
              key: cardContentKey,
              content: safe,
              isFull: true,
              isFinalize: true,
              isError,
            });
            // Best-effort flowStatus update for templates explicitly bound to flowStatus
            try {
              await api.updateAiCardInstance({
                outTrackId: cardTrackId,
                contentKey: cardContentKey,
                content: safe,
                flowStatus: isError ? "5" : "3",
              });
            } catch (statusErr) {
              logger.warn(
                "AI card flowStatus finalize update failed (non-fatal):",
                formatDingTalkError(statusErr)
              );
            }
            return;
          } catch (err) {
            cardFailed = true;
            logger.warn(
              "AI card final streaming failed, falling back to Markdown reply:",
              formatDingTalkError(err)
            );
          }
        }

        await deliverFallbackMarkdown(safe);
      };

      return {
        update: (content: string) =>
          enqueue(async () => {
            if (stopped || !cardTemplateId || cardFailed) return;
            const safe = truncateDingTalkBytes(content);

            if (!cardTrackId) {
              const outTrackId = `card_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
              try {
                await api.createAndDeliverAiCard({
                  cardTemplateId,
                  outTrackId,
                  chatType: ctx.chatType,
                  chatId: ctx.chatId,
                  contentKey: cardContentKey,
                  initialContent: safe,
                  flowStatus: "2",
                });
                cardTrackId = outTrackId;
              } catch (err) {
                cardFailed = true;
                logger.warn(
                  "AI card createAndDeliver failed, falling back to sessionWebhook Markdown:",
                  formatDingTalkError(err)
                );
              }
              return;
            }

            try {
              await api.streamAiCard({
                outTrackId: cardTrackId,
                key: cardContentKey,
                content: safe,
                isFull: true,
                isFinalize: false,
                isError: false,
              });
            } catch (err) {
              logger.warn(
                "AI card streaming update failed (will retry on next frame/finalize):",
                formatDingTalkError(err)
              );
            }
          }),

        finish: (content: string) => enqueue(() => finalizeReply(content, false)),

        fail: (errorMessage: string) => enqueue(() => finalizeReply(errorMessage, true)),
      };
    };

    const handleRobotMessage = (
      payload: DingTalkRobotCallbackPayload,
      frame: DingTalkStreamDownFrame
    ): void => {
      if (stopped) return;

      const dedupId = payload.msgId || frame.headers?.messageId;
      if (rememberMsgId(dedupId)) return;

      const chatType: OutboundChatType = payload.conversationType === "2" ? "group" : "single";
      const userId = payload.senderStaffId || payload.senderId || "unknown";
      const chatId =
        chatType === "group"
          ? payload.openConversationId || payload.conversationId || userId
          : payload.senderStaffId || payload.senderId || payload.conversationId || "unknown";

      rememberChatType(chatId, chatType);

      const rawText = extractDingTalkMessageText(payload);
      const text = stripDingTalkMentions(rawText, chatType);
      if (!text) return;

      const reply = createReplyHandle({
        chatType,
        chatId,
        sessionWebhook: payload.sessionWebhook,
        sessionWebhookExpiredTime: payload.sessionWebhookExpiredTime,
      });

      const userName = payload.senderNick?.trim() || undefined;
      const chatName =
        chatType === "group" ? payload.conversationTitle?.trim() || undefined : undefined;

      const inbound: InboundMessage = {
        botConfigId: bot.id,
        platform: this.platform,
        chatType,
        chatId,
        userId,
        ...(userName ? { userName } : {}),
        ...(chatName ? { chatName } : {}),
        text,
        raw: payload,
      };

      void callbacks.onMessage(inbound, reply);
    };

    return {
      start: () => {
        stopped = false;
        streamClient = new DingTalkStreamClient({
          clientId,
          clientSecret,
          apiBaseUrl: this.options.apiBaseUrl,
          fetchFn: this.options.fetchFn,
          createWebSocket: this.options.createWebSocket,
          keepAliveIntervalMs: this.options.keepAliveIntervalMs,
          initialReconnectDelayMs: this.options.initialReconnectDelayMs,
          maxReconnectDelayMs: this.options.maxReconnectDelayMs,
          logger,
          onConnected: () => {
            if (stopped) return;
            callbacks.onStatusChange({
              state: "connected",
              connectedAt: new Date().toISOString(),
              lastError: undefined,
            });
          },
          onReconnecting: (reason?: string) => {
            if (stopped) return;
            callbacks.onStatusChange({
              state: "reconnecting",
              lastError: reason || "连接已断开，正在重连",
            });
          },
          onError: (err: Error) => {
            if (stopped) return;
            callbacks.onStatusChange({
              state: "error",
              lastError: err.message || String(err),
            });
          },
          onRobotMessage: handleRobotMessage,
        });

        streamClient.start();
      },

      sendMessage: async (target: OutboundMessageTarget, message: OutboundMessage) => {
        if (stopped || !streamClient || !streamClient.isConnected) {
          throw new Error("钉钉 Stream 长连接尚未就绪，无法主动发送消息");
        }
        const chatId = target.chatId.trim();
        if (!chatId) {
          throw new Error("目标 chatId 不能为空");
        }
        const chatType = target.chatType ?? inferDingTalkChatType(chatId, knownChatTypes);
        const messageType = message.type ?? "markdown";
        const safe = truncateDingTalkBytes(message.content);
        const title = deriveDingTalkTitle(safe);

        try {
          const raw = await api.sendProactiveMessage({
            chatType,
            chatId,
            messageType,
            title,
            content: safe,
          });
          return { raw };
        } catch (err) {
          throw new Error(formatDingTalkError(err), { cause: err });
        }
      },

      resolveEntityName: (request: ChannelNameResolveRequest) => api.resolveEntityName(request),

      stop: () => {
        stopped = true;
        if (streamClient) {
          streamClient.stop();
          streamClient = null;
        }
      },
    };
  }

  async resolveEntityName(
    bot: BotConfig,
    request: ChannelNameResolveRequest
  ): Promise<ChannelNameResolveResult> {
    const validationErr = this.validateCredentials(bot.credentials);
    if (validationErr) {
      return { status: "unsupported", detail: validationErr };
    }
    const clientId = (bot.credentials.clientId ?? "").trim();
    const clientSecret = (bot.credentials.clientSecret ?? "").trim();
    const robotCode = (bot.credentials.robotCode ?? "").trim() || clientId;
    const api = new DingTalkApiClient({
      clientId,
      clientSecret,
      robotCode,
      apiBaseUrl: this.options.apiBaseUrl,
      oapiBaseUrl: this.options.oapiBaseUrl,
      fetchFn: this.options.fetchFn,
    });
    return api.resolveEntityName(request);
  }
}
