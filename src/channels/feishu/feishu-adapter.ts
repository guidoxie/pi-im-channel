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
import {
  buildFeishuMarkdownCard,
  FeishuApiClient,
  formatFeishuError,
} from "./api-client.js";
import { FeishuQrOnboarding, type FeishuQrOnboardingOptions } from "./qr-onboarding.js";
import { FeishuStreamClient } from "./stream-client.js";
import {
  FEISHU_EVENT_MESSAGE_RECEIVE,
  resolveFeishuApiBaseUrl,
  validateFeishuDomain,
  type FeishuEventEnvelope,
  type FeishuEventMessage,
  type FeishuFetchFn,
  type FeishuLogger,
  type FeishuMessageMention,
  type FeishuWebSocketFactory,
} from "./types.js";

const FEISHU_MAX_CONTENT_BYTES = 28_000;
const DEDUP_CACHE_LIMIT = 500;

export interface FeishuAdapterOptions {
  apiBaseUrl?: string;
  fetchFn?: FeishuFetchFn;
  createWebSocket?: FeishuWebSocketFactory;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  qrOnboarding?: ChannelQrOnboarding | FeishuQrOnboardingOptions;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractPostBody(body: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof body.title === "string" && body.title.trim()) {
    lines.push(body.title.trim());
  }

  const content = body.content;
  if (Array.isArray(content)) {
    for (const paragraph of content) {
      if (!Array.isArray(paragraph)) continue;
      const parts: string[] = [];
      for (const node of paragraph) {
        if (!node || typeof node !== "object") continue;
        const el = node as Record<string, unknown>;
        const tag = typeof el.tag === "string" ? el.tag : "";
        if ((tag === "text" || tag === "md" || tag === "code_block") && typeof el.text === "string") {
          parts.push(el.text);
        } else if (tag === "a") {
          const label = typeof el.text === "string" ? el.text.trim() : "";
          const href = typeof el.href === "string" ? el.href.trim() : "";
          if (label && href && label !== href) {
            parts.push(`${label} (${href})`);
          } else if (label || href) {
            parts.push(label || href);
          }
        } else if (tag === "at") {
          const key = typeof el.user_id === "string" ? el.user_id.trim() : "";
          const name = typeof el.user_name === "string" ? el.user_name.trim() : "";
          if (name) {
            parts.push(`@${name}`);
          } else if (key) {
            parts.push(`@${key}`);
          }
        }
      }
      const line = parts.join("").trim();
      if (line) {
        lines.push(line);
      }
    }
  }

  return lines.join("\n").trim();
}

export function extractFeishuMessageText(message: FeishuEventMessage): string {
  const rawContent = (message.content ?? "").trim();
  if (!rawContent) return "";

  const msgType = (message.message_type ?? "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return msgType === "text" || !msgType ? rawContent : "";
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "";
  }
  const obj = parsed as Record<string, unknown>;

  if (msgType === "text" || typeof obj.text === "string") {
    return typeof obj.text === "string" ? obj.text.trim() : "";
  }

  if (msgType === "post") {
    if (Array.isArray(obj.content) || typeof obj.title === "string") {
      return extractPostBody(obj);
    }
    for (const localeVal of Object.values(obj)) {
      if (localeVal && typeof localeVal === "object" && !Array.isArray(localeVal)) {
        const extracted = extractPostBody(localeVal as Record<string, unknown>);
        if (extracted) {
          return extracted;
        }
      }
    }
    return "";
  }

  return "";
}

export function isFeishuBotMentioned(
  mentions: FeishuMessageMention[] | undefined,
  botOpenId: string | undefined
): boolean {
  if (!botOpenId) {
    // When botOpenId is unknown, assume Feishu only delivered messages meant for this bot
    return true;
  }
  if (!Array.isArray(mentions) || mentions.length === 0) {
    return false;
  }
  return mentions.some((m) => m?.id?.open_id === botOpenId);
}

export function stripFeishuMentions(
  text: string,
  chatType: OutboundChatType,
  mentions?: FeishuMessageMention[],
  botOpenId?: string
): string {
  let result = text;

  if (Array.isArray(mentions) && mentions.length > 0) {
    for (const mention of mentions) {
      if (!mention?.key) continue;
      const pattern = new RegExp(`${escapeRegExp(mention.key)}[\\s\\u2005]*`, "g");
      const isBotMention = Boolean(botOpenId && mention.id?.open_id === botOpenId);
      if (isBotMention || !botOpenId) {
        result = result.replace(pattern, " ");
      } else if (mention.name) {
        result = result.replace(pattern, `@${mention.name} `);
      } else {
        result = result.replace(pattern, " ");
      }
    }
  }

  // Clean up any leftover Feishu @_user_N placeholders
  result = result.replace(/@_user_\d+[\s\u2005]*/g, " ");

  if (chatType === "group" && !mentions?.length) {
    result = result.replace(/(?:^|\s)@[^\s\u2005]+[\s\u2005]*/g, " ");
  }

  return result.replace(/[ \t]{2,}/g, " ").trim();
}

export function deriveFeishuSummary(content: string, fallback = "AI 回复"): string {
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
  if (!first) return fallback;
  return first.length > 50 ? `${first.slice(0, 50)}...` : first;
}

export function truncateFeishuBytes(text: string, maxBytes = FEISHU_MAX_CONTENT_BYTES): string {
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

function createFeishuLogger(botName: string): FeishuLogger {
  const prefix = `[feishu:${botName}]`;
  return {
    debug: () => {},
    info: (msg, ...args) => {
      if (process.env.DEBUG_FEISHU === "1") {
        console.info(prefix, msg, ...args);
      }
    },
    warn: (msg, ...args) => console.warn(prefix, msg, ...args),
    error: (msg, ...args) => console.error(prefix, msg, ...args),
  };
}

export class FeishuAdapter implements ChannelAdapter {
  readonly platform = "feishu";
  readonly displayName = "飞书";
  readonly credentialFields: ChannelCredentialField[] = [
    {
      key: "appId",
      label: "App ID",
      type: "text",
      required: true,
      placeholder: "飞书自建应用 App ID（cli_...）",
    },
    {
      key: "appSecret",
      label: "App Secret",
      type: "password",
      required: true,
      placeholder: "飞书自建应用 App Secret",
    },
    {
      key: "domain",
      label: "服务区域（可选）",
      type: "text",
      required: false,
      placeholder: "留空默认 feishu（飞书国内版），海外版填 lark 或自定义 OpenAPI 域名",
    },
  ];
  readonly qrOnboarding: ChannelQrOnboarding;
  readonly supportsProactiveSend = true;

  private readonly options: FeishuAdapterOptions;

  constructor(options: FeishuAdapterOptions = {}) {
    this.options = options;
    if (
      options.qrOnboarding &&
      typeof (options.qrOnboarding as ChannelQrOnboarding).generate === "function" &&
      typeof (options.qrOnboarding as ChannelQrOnboarding).poll === "function"
    ) {
      this.qrOnboarding = options.qrOnboarding as ChannelQrOnboarding;
    } else {
      const qrOpts = (options.qrOnboarding as FeishuQrOnboardingOptions | undefined) ?? {};
      this.qrOnboarding = new FeishuQrOnboarding({
        ...qrOpts,
        fetchFn: qrOpts.fetchFn ?? options.fetchFn,
      });
    }
  }

  validateCredentials(credentials: Record<string, string>): string | null {
    const appId = (credentials.appId ?? "").trim();
    const appSecret = (credentials.appSecret ?? "").trim();
    if (!appId) {
      return "请填写飞书 App ID";
    }
    if (!appSecret) {
      return "请填写飞书 App Secret";
    }
    const domainError = validateFeishuDomain(credentials.domain);
    if (domainError) {
      return domainError;
    }
    return null;
  }

  createConnection(bot: BotConfig, callbacks: ChannelCallbacks): ChannelConnection {
    const appId = (bot.credentials.appId ?? "").trim();
    const appSecret = (bot.credentials.appSecret ?? "").trim();
    const apiBaseUrl =
      this.options.apiBaseUrl ?? resolveFeishuApiBaseUrl(bot.credentials.domain);
    const logger = createFeishuLogger(bot.name);

    const api = new FeishuApiClient({
      appId,
      appSecret,
      apiBaseUrl,
      fetchFn: this.options.fetchFn,
    });

    let streamClient: FeishuStreamClient | null = null;
    let stopped = false;
    let botOpenId: string | undefined;
    let botInfoFetched = false;

    const seenMsgIds = new Set<string>();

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

    const createReplyHandle = (ctx: {
      chatId: string;
      messageId?: string;
    }): ReplyStreamHandle => {
      let opChain: Promise<void> = Promise.resolve();
      let cardId: string | null = null;
      let cardFailed = false;
      let sequence = 0;
      let lastStreamedContent = "";

      const enqueue = (task: () => Promise<void>): Promise<void> => {
        const next = opChain.then(task);
        opChain = next.catch(() => {});
        return next;
      };

      const deliverInteractive = async (contentJson: string): Promise<void> => {
        if (ctx.messageId) {
          try {
            await api.replyMessage({
              messageId: ctx.messageId,
              msgType: "interactive",
              content: contentJson,
            });
            return;
          } catch (err) {
            logger.warn(
              "replyMessage failed, falling back to sendMessage:",
              formatFeishuError(err)
            );
          }
        }
        await api.sendMessage({
          receiveIdType: ctx.chatId.startsWith("oc_") ? "chat_id" : "open_id",
          receiveId: ctx.chatId,
          msgType: "interactive",
          content: contentJson,
        });
      };

      const deliverFallbackMarkdown = async (content: string): Promise<void> => {
        const safe = truncateFeishuBytes(content);
        const summary = deriveFeishuSummary(safe);
        const cardJson = JSON.stringify(buildFeishuMarkdownCard(safe, summary));
        await deliverInteractive(cardJson);
      };

      const finalizeReply = async (content: string, isError: boolean): Promise<void> => {
        if (stopped) return;
        const safe = truncateFeishuBytes(
          content || (isError ? "处理失败" : "（无回复内容）")
        );
        const summary = deriveFeishuSummary(safe, isError ? "处理失败" : "AI 回复");

        if (cardId && !cardFailed) {
          try {
            if (safe !== lastStreamedContent) {
              sequence += 1;
              await api.streamCardContent({
                cardId,
                content: safe,
                sequence,
              });
              lastStreamedContent = safe;
            }
            sequence += 1;
            await api.finalizeStreamingCard({
              cardId,
              sequence,
              summary,
            });
            return;
          } catch (err) {
            cardFailed = true;
            logger.warn(
              "CardKit streaming finalize failed, falling back to interactive Markdown reply:",
              formatFeishuError(err)
            );
          }
        }

        await deliverFallbackMarkdown(safe);
      };

      return {
        update: (content: string) =>
          enqueue(async () => {
            if (stopped || cardFailed) return;
            const safe = truncateFeishuBytes(content);
            if (!safe) return;

            if (!cardId) {
              try {
                const createdCardId = await api.createStreamingCard({
                  initialContent: safe,
                  summary: deriveFeishuSummary(safe, "AI 正在回复..."),
                });
                await deliverInteractive(
                  JSON.stringify({
                    type: "card",
                    data: { card_id: createdCardId },
                  })
                );
                cardId = createdCardId;
                lastStreamedContent = safe;
              } catch (err) {
                cardFailed = true;
                cardId = null;
                logger.warn(
                  "CardKit streaming init failed, will fall back to interactive Markdown reply on finish:",
                  formatFeishuError(err)
                );
              }
              return;
            }

            if (safe === lastStreamedContent) return;
            try {
              sequence += 1;
              await api.streamCardContent({
                cardId,
                content: safe,
                sequence,
              });
              lastStreamedContent = safe;
            } catch (err) {
              logger.warn(
                "CardKit streaming update failed (will retry on next frame/finalize):",
                formatFeishuError(err)
              );
            }
          }),

        finish: (content: string) => enqueue(() => finalizeReply(content, false)),

        fail: (errorMessage: string) => enqueue(() => finalizeReply(errorMessage, true)),
      };
    };

    const handleEvent = (envelope: FeishuEventEnvelope): void => {
      if (stopped) return;
      if (envelope.header?.event_type !== FEISHU_EVENT_MESSAGE_RECEIVE) {
        return;
      }

      const event = envelope.event;
      const message = event?.message;
      const sender = event?.sender;
      if (!message) return;

      // Ignore messages sent by bots/apps to prevent self-reply loops
      if (sender?.sender_type && sender.sender_type !== "user") {
        return;
      }

      const dedupId = message.message_id || envelope.header?.event_id;
      if (rememberMsgId(dedupId)) return;

      const chatType: OutboundChatType = message.chat_type === "group" ? "group" : "single";
      if (chatType === "group" && !isFeishuBotMentioned(message.mentions, botOpenId)) {
        return;
      }

      const userId =
        sender?.sender_id?.open_id ||
        sender?.sender_id?.user_id ||
        sender?.sender_id?.union_id ||
        "unknown";
      const chatId = message.chat_id || userId;

      const rawText = extractFeishuMessageText(message);
      const text = stripFeishuMentions(rawText, chatType, message.mentions, botOpenId);
      if (!text) return;

      const reply = createReplyHandle({
        chatId,
        messageId: message.message_id,
      });

      const inbound: InboundMessage = {
        botConfigId: bot.id,
        platform: this.platform,
        chatType,
        chatId,
        userId,
        text,
        raw: envelope,
      };

      void callbacks.onMessage(inbound, reply);
    };

    return {
      start: () => {
        stopped = false;
        streamClient = new FeishuStreamClient({
          appId,
          appSecret,
          apiBaseUrl,
          fetchFn: this.options.fetchFn,
          createWebSocket: this.options.createWebSocket,
          pingIntervalMs: this.options.pingIntervalMs,
          pingTimeoutMs: this.options.pingTimeoutMs,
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
            if (!botInfoFetched) {
              botInfoFetched = true;
              void api
                .getBotInfo()
                .then((info) => {
                  if (!stopped && info.openId) {
                    botOpenId = info.openId;
                  }
                })
                .catch((err) => {
                  logger.info("Fetching bot info failed (non-fatal):", formatFeishuError(err));
                });
            }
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
          onEvent: handleEvent,
        });

        streamClient.start();
      },

      sendMessage: async (target: OutboundMessageTarget, message: OutboundMessage) => {
        if (stopped || !streamClient || !streamClient.isConnected) {
          throw new Error("飞书长连接尚未就绪，无法主动发送消息");
        }
        const chatId = target.chatId.trim();
        if (!chatId) {
          throw new Error("目标 chatId 不能为空");
        }
        const messageType = message.type ?? "markdown";
        const safe = truncateFeishuBytes(message.content);
        const summary = deriveFeishuSummary(safe);

        try {
          const raw = await api.sendProactiveMessage({
            chatId,
            messageType,
            content: safe,
            summary,
          });
          return { raw };
        } catch (err) {
          throw new Error(formatFeishuError(err), { cause: err });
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
    const appId = (bot.credentials.appId ?? "").trim();
    const appSecret = (bot.credentials.appSecret ?? "").trim();
    const apiBaseUrl =
      this.options.apiBaseUrl ?? resolveFeishuApiBaseUrl(bot.credentials.domain);
    const api = new FeishuApiClient({
      appId,
      appSecret,
      apiBaseUrl,
      fetchFn: this.options.fetchFn,
    });
    return api.resolveEntityName(request);
  }
}
