import {
  WSClient,
  generateReqId,
  type Logger,
  type TextMessage,
  type WsFrame,
} from "@wecom/aibot-node-sdk";
import type { BotConfig } from "../../types.js";
import type {
  ChannelAdapter,
  ChannelCallbacks,
  ChannelConnection,
  ChannelCredentialField,
  InboundMessage,
  OutboundMessage,
  OutboundMessageTarget,
  ReplyStreamHandle,
} from "../types.js";
import { WeComQrOnboarding } from "./qr-onboarding.js";

const WECOM_MAX_STREAM_BYTES = 20000;
const DEDUP_CACHE_LIMIT = 500;

export function stripWeComMentions(text: string, chatType: "single" | "group"): string {
  const trimmed = text.trim();
  if (chatType !== "group") {
    return trimmed;
  }
  // WeCom group mentions often use \u2005 (four-per-em space) or standard whitespace after @Name
  return trimmed.replace(/(?:^|\s)@[^\s\u2005]+[\s\u2005]*/g, " ").trim();
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return text;
  }
  const suffix = "\n\n...(内容过长，已截断)";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const target = Math.max(0, maxBytes - suffixBytes);

  // Slice carefully without splitting a multi-byte UTF-8 sequence
  let end = target;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8") + suffix;
}

export function formatWeComError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (err && typeof err === "object") {
    const frame = err as { errcode?: unknown; errmsg?: unknown; message?: unknown };
    const errcode = typeof frame.errcode === "number" ? frame.errcode : undefined;
    const errmsg =
      typeof frame.errmsg === "string"
        ? frame.errmsg
        : typeof frame.message === "string"
          ? frame.message
          : undefined;

    if (errcode !== undefined || errmsg) {
      const detail = [errcode !== undefined ? `errcode=${errcode}` : "", errmsg ?? ""]
        .filter(Boolean)
        .join(" ");

      if (errcode === 846607) {
        return `企业微信拒绝发送（${detail}）：请确认目标用户/群已先向该机器人发过消息，且未触发企业微信发送频率限制。`;
      }
      return `企业微信返回错误（${detail}）`;
    }

    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

function createSilentWeComLogger(botName: string): Logger {
  const prefix = `[wecom:${botName}]`;
  return {
    debug: () => {},
    info: (msg, ...args) => {
      if (process.env.DEBUG_WECOM === "1") {
        console.info(prefix, msg, ...args);
      }
    },
    warn: (msg, ...args) => console.warn(prefix, msg, ...args),
    error: (msg, ...args) => console.error(prefix, msg, ...args),
  };
}

export class WeComAdapter implements ChannelAdapter {
  readonly platform = "wecom";
  readonly displayName = "企业微信";
  readonly credentialFields: ChannelCredentialField[] = [
    {
      key: "botId",
      label: "Bot ID",
      type: "text",
      required: true,
      placeholder: "企业微信智能机器人 Bot ID",
    },
    {
      key: "secret",
      label: "Secret",
      type: "password",
      required: true,
      placeholder: "企业微信智能机器人 Secret",
    },
  ];
  readonly qrOnboarding = new WeComQrOnboarding();
  readonly supportsProactiveSend = true;

  validateCredentials(credentials: Record<string, string>): string | null {
    const botId = (credentials.botId ?? "").trim();
    const secret = (credentials.secret ?? "").trim();
    if (!botId) {
      return "请填写企业微信 Bot ID";
    }
    if (!secret) {
      return "请填写企业微信 Secret";
    }
    return null;
  }

  createConnection(bot: BotConfig, callbacks: ChannelCallbacks): ChannelConnection {
    const botId = (bot.credentials.botId ?? "").trim();
    const secret = (bot.credentials.secret ?? "").trim();

    let client: WSClient | null = null;
    let stopped = false;
    const seenMsgIds = new Set<string>();

    const rememberMsgId = (msgid: string | undefined): boolean => {
      if (!msgid) return false;
      if (seenMsgIds.has(msgid)) return true;
      seenMsgIds.add(msgid);
      if (seenMsgIds.size > DEDUP_CACHE_LIMIT) {
        const oldest = seenMsgIds.values().next().value;
        if (oldest !== undefined) {
          seenMsgIds.delete(oldest);
        }
      }
      return false;
    };

    return {
      start: () => {
        stopped = false;
        client = new WSClient({
          botId,
          secret,
          maxReconnectAttempts: -1,
          logger: createSilentWeComLogger(bot.name),
        });

        client.on("authenticated", () => {
          if (stopped) return;
          callbacks.onStatusChange({
            state: "connected",
            connectedAt: new Date().toISOString(),
            lastError: undefined,
          });
        });

        client.on("reconnecting", () => {
          if (stopped) return;
          callbacks.onStatusChange({ state: "reconnecting" });
        });

        client.on("disconnected", (reason: string) => {
          if (stopped) return;
          callbacks.onStatusChange({
            state: "reconnecting",
            lastError: reason || "连接已断开，正在重连",
          });
        });

        client.on("error", (err: Error) => {
          if (stopped) return;
          callbacks.onStatusChange({
            state: "error",
            lastError: err?.message || String(err),
          });
        });

        client.on("event.enter_chat", (frame) => {
          if (stopped || !client) return;
          const welcome = bot.welcomeMessage?.trim();
          if (!welcome) return;
          void client
            .replyWelcome(frame, {
              msgtype: "text",
              text: { content: welcome },
            })
            .catch((err) => {
              console.warn(`[wecom:${bot.name}] replyWelcome failed:`, err);
            });
        });

        client.on("message.text", (frame: WsFrame<TextMessage>) => {
          if (stopped || !client) return;
          const body = frame.body;
          if (!body) return;
          if (rememberMsgId(body.msgid)) return;

          const chatType: "single" | "group" = body.chattype === "group" ? "group" : "single";
          const userId = body.from?.userid || "unknown";
          const chatId = chatType === "group" ? body.chatid || userId : userId;
          const rawText = body.text?.content ?? "";
          const text = stripWeComMentions(rawText, chatType);

          if (!text) return;

          const activeClient = client;
          const streamId = generateReqId("stream");

          const reply: ReplyStreamHandle = {
            update: async (content: string) => {
              if (stopped) return;
              const safe = truncateUtf8Bytes(content, WECOM_MAX_STREAM_BYTES);
              await activeClient.replyStreamNonBlocking(frame, streamId, safe, false);
            },
            finish: async (content: string) => {
              if (stopped) return;
              const safe = truncateUtf8Bytes(content || "（无回复内容）", WECOM_MAX_STREAM_BYTES);
              await activeClient.replyStream(frame, streamId, safe, true);
            },
            fail: async (errorMessage: string) => {
              if (stopped) return;
              const safe = truncateUtf8Bytes(errorMessage || "处理失败", WECOM_MAX_STREAM_BYTES);
              await activeClient.replyStream(frame, streamId, safe, true);
            },
          };

          const inbound: InboundMessage = {
            botConfigId: bot.id,
            platform: this.platform,
            chatType,
            chatId,
            userId,
            text,
            raw: frame,
          };

          void callbacks.onMessage(inbound, reply);
        });

        client.connect();
      },

      sendMessage: async (target: OutboundMessageTarget, message: OutboundMessage) => {
        if (stopped || !client || !client.isConnected) {
          throw new Error("企业微信长连接尚未就绪，无法主动发送消息");
        }
        const chatId = target.chatId.trim();
        if (!chatId) {
          throw new Error("目标 chatId 不能为空");
        }
        const safe = truncateUtf8Bytes(message.content, WECOM_MAX_STREAM_BYTES);
        try {
          const ack = await client.sendMessage(chatId, {
            msgtype: "markdown",
            markdown: { content: safe },
          });
          return { raw: ack };
        } catch (err) {
          throw new Error(formatWeComError(err), { cause: err });
        }
      },

      stop: () => {
        stopped = true;
        if (client) {
          try {
            client.removeAllListeners();
            client.disconnect();
          } catch {
            // ignore disconnect error
          }
          client = null;
        }
      },
    };
  }
}
