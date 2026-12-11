import crypto from "node:crypto";
import type {
  ChannelNameResolveRequest,
  ChannelNameResolveResult,
  OutboundMessageType,
} from "../types.js";
import {
  FEISHU_API_BASE_URL,
  type FeishuFetchFn,
  type FeishuReceiveIdType,
  type FeishuTenantAccessTokenResponse,
} from "./types.js";

const ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const INVALID_TOKEN_CODES = new Set([99991661, 99991663, 99991664, 99991668]);
const PERMISSION_DENIED_CODES = new Set([99991672, 99991679, 41050, 41001, 40003, 232005]);

export const FEISHU_STREAM_ELEMENT_ID = "content";

export interface FeishuApiClientOptions {
  appId: string;
  appSecret: string;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  fetchFn?: FeishuFetchFn;
}

export interface CreateStreamingCardParams {
  initialContent: string;
  summary?: string;
  elementId?: string;
}

export interface StreamCardContentParams {
  cardId: string;
  elementId?: string;
  content: string;
  sequence: number;
  uuid?: string;
}

export interface FinalizeStreamingCardParams {
  cardId: string;
  sequence: number;
  summary?: string;
  uuid?: string;
}

export interface ReplyFeishuMessageParams {
  messageId: string;
  msgType: "text" | "interactive" | "post";
  content: string;
  replyInThread?: boolean;
}

export interface SendFeishuMessageParams {
  receiveIdType: FeishuReceiveIdType;
  receiveId: string;
  msgType: "text" | "interactive" | "post";
  content: string;
}

export interface SendFeishuProactiveMessageParams {
  chatId: string;
  receiveIdType?: FeishuReceiveIdType;
  messageType: OutboundMessageType;
  content: string;
  summary?: string;
}

export interface FeishuBotInfo {
  openId?: string;
  appName?: string;
}

export class FeishuApiError extends Error {
  readonly status?: number;
  readonly code?: number;

  constructor(
    message: string,
    details?: { status?: number; code?: number; cause?: unknown }
  ) {
    super(message, details?.cause ? { cause: details.cause } : undefined);
    this.name = "FeishuApiError";
    this.status = details?.status;
    this.code = details?.code;
  }
}

export function formatFeishuError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (err && typeof err === "object") {
    const obj = err as { code?: unknown; msg?: unknown; message?: unknown };
    const code = typeof obj.code === "number" ? `code=${obj.code}` : undefined;
    const msg =
      typeof obj.msg === "string"
        ? obj.msg
        : typeof obj.message === "string"
          ? obj.message
          : undefined;
    if (code || msg) {
      return `飞书返回错误（${[code, msg].filter(Boolean).join(" ")}）`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

export function inferFeishuReceiveIdType(chatId: string): FeishuReceiveIdType {
  const trimmed = chatId.trim();
  if (trimmed.startsWith("oc_")) {
    return "chat_id";
  }
  if (trimmed.startsWith("ou_")) {
    return "open_id";
  }
  if (trimmed.startsWith("on_")) {
    return "union_id";
  }
  if (trimmed.includes("@")) {
    return "email";
  }
  return "user_id";
}

export function inferFeishuUserIdType(userId: string): "open_id" | "union_id" | "user_id" {
  const trimmed = userId.trim();
  if (trimmed.startsWith("ou_")) {
    return "open_id";
  }
  if (trimmed.startsWith("on_")) {
    return "union_id";
  }
  return "user_id";
}

export function buildFeishuMarkdownCard(
  content: string,
  summary?: string
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    width_mode: "fill",
    update_multi: true,
  };
  if (summary) {
    config.summary = { content: summary };
  }
  return {
    schema: "2.0",
    config,
    body: {
      elements: [
        {
          tag: "markdown",
          content,
        },
      ],
    },
  };
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isAuthRetryableError(status: number, parsed: Record<string, unknown> | null): boolean {
  if (status === 401) return true;
  const code = typeof parsed?.code === "number" ? parsed.code : undefined;
  return code !== undefined && INVALID_TOKEN_CODES.has(code);
}

export class FeishuApiClient {
  readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: FeishuFetchFn;

  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inFlightToken: Promise<string> | null = null;

  constructor(options: FeishuApiClientOptions) {
    this.appId = options.appId.trim();
    this.appSecret = options.appSecret.trim();
    this.apiBaseUrl = (options.apiBaseUrl ?? FEISHU_API_BASE_URL).replace(/\/+$/, "");
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  invalidateToken(): void {
    this.cachedToken = null;
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    if (
      !forceRefresh &&
      this.cachedToken &&
      Date.now() < this.cachedToken.expiresAt - ACCESS_TOKEN_REFRESH_BUFFER_MS
    ) {
      return this.cachedToken.token;
    }

    if (this.inFlightToken && !forceRefresh) {
      return this.inFlightToken;
    }

    const promise = this.fetchTenantAccessToken().finally(() => {
      if (this.inFlightToken === promise) {
        this.inFlightToken = null;
      }
    });
    this.inFlightToken = promise;
    return promise;
  }

  private async fetchTenantAccessToken(): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchFn(
        `${this.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Accept: "application/json",
          },
          body: JSON.stringify({
            app_id: this.appId,
            app_secret: this.appSecret,
          }),
          signal: controller.signal,
        }
      );

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText) as FeishuTenantAccessTokenResponse | null;
      const code = typeof parsed?.code === "number" ? parsed.code : undefined;

      if (!response.ok || (code !== undefined && code !== 0)) {
        const msg =
          typeof parsed?.msg === "string" && parsed.msg.trim()
            ? parsed.msg.trim()
            : bodyText.trim() || "未知错误";
        throw new FeishuApiError(
          `获取飞书 tenant_access_token 失败（HTTP ${response.status}${
            code !== undefined ? ` code=${code}` : ""
          }）：${msg}`,
          { status: response.status, code }
        );
      }

      if (!parsed?.tenant_access_token || typeof parsed.tenant_access_token !== "string") {
        throw new FeishuApiError(
          "获取飞书 tenant_access_token 失败：响应缺少 tenant_access_token"
        );
      }

      const expireSec =
        typeof parsed.expire === "number" && parsed.expire > 0 ? parsed.expire : 7200;

      this.cachedToken = {
        token: parsed.tenant_access_token,
        expiresAt: Date.now() + expireSec * 1000,
      };
      return parsed.tenant_access_token;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async requestOpenApi<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT" | "PATCH",
    endpointPath: string,
    payload?: unknown,
    retryOnAuthError = true
  ): Promise<T> {
    const accessToken = await this.getTenantAccessToken(false);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      };
      let body: string | undefined;
      if (payload !== undefined && method !== "GET") {
        headers["Content-Type"] = "application/json; charset=utf-8";
        body = JSON.stringify(payload);
      }

      const response = await this.fetchFn(`${this.apiBaseUrl}${endpointPath}`, {
        method,
        headers,
        body,
        signal: controller.signal,
      });

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText);
      const code = typeof parsed?.code === "number" ? parsed.code : undefined;

      if (!response.ok || (code !== undefined && code !== 0)) {
        if (retryOnAuthError && isAuthRetryableError(response.status, parsed)) {
          this.invalidateToken();
          return this.requestOpenApi<T>(method, endpointPath, payload, false);
        }

        const msg =
          typeof parsed?.msg === "string" && parsed.msg.trim()
            ? parsed.msg.trim()
            : typeof parsed?.message === "string" && parsed.message.trim()
              ? parsed.message.trim()
              : bodyText.trim() || "未知错误";

        const permissionHint =
          code === 99991672
            ? "（请在飞书开放平台为该应用开通相应接口权限并重新发布版本）"
            : "";

        throw new FeishuApiError(
          `飞书 OpenAPI 请求失败（${method} ${endpointPath} HTTP ${response.status}${
            code !== undefined ? ` code=${code}` : ""
          }）：${msg}${permissionHint}`,
          { status: response.status, code }
        );
      }

      return (parsed ?? {}) as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    const res = await this.requestOpenApi<{
      bot?: { open_id?: string; app_name?: string };
    }>("GET", "/open-apis/bot/v3/info");
    return {
      openId: typeof res.bot?.open_id === "string" ? res.bot.open_id : undefined,
      appName: typeof res.bot?.app_name === "string" ? res.bot.app_name : undefined,
    };
  }

  async createStreamingCard(params: CreateStreamingCardParams): Promise<string> {
    const elementId = params.elementId ?? FEISHU_STREAM_ELEMENT_ID;
    const cardJson = {
      schema: "2.0",
      config: {
        streaming_mode: true,
        width_mode: "fill",
        update_multi: true,
        ...(params.summary ? { summary: { content: params.summary } } : {}),
        streaming_config: {
          print_frequency_ms: { default: 50 },
          print_step: { default: 2 },
          print_strategy: "fast",
        },
      },
      body: {
        elements: [
          {
            tag: "markdown",
            element_id: elementId,
            content: params.initialContent,
          },
        ],
      },
    };

    const res = await this.requestOpenApi<{ data?: { card_id?: string } }>(
      "POST",
      "/open-apis/cardkit/v1/cards",
      {
        type: "card_json",
        data: JSON.stringify(cardJson),
      }
    );

    const cardId = res.data?.card_id;
    if (!cardId || typeof cardId !== "string") {
      throw new FeishuApiError("创建飞书流式卡片失败：响应缺少 card_id");
    }
    return cardId;
  }

  async streamCardContent(params: StreamCardContentParams): Promise<unknown> {
    const elementId = params.elementId ?? FEISHU_STREAM_ELEMENT_ID;
    return this.requestOpenApi(
      "PUT",
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(params.cardId)}/elements/${encodeURIComponent(
        elementId
      )}/content`,
      {
        content: params.content,
        sequence: params.sequence,
        uuid: params.uuid ?? crypto.randomUUID(),
      }
    );
  }

  async finalizeStreamingCard(params: FinalizeStreamingCardParams): Promise<unknown> {
    const settings = {
      config: {
        streaming_mode: false,
        width_mode: "fill",
        update_multi: true,
        ...(params.summary ? { summary: { content: params.summary } } : {}),
      },
    };

    return this.requestOpenApi(
      "PATCH",
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(params.cardId)}/settings`,
      {
        settings: JSON.stringify(settings),
        sequence: params.sequence,
        uuid: params.uuid ?? crypto.randomUUID(),
      }
    );
  }

  async replyMessage(params: ReplyFeishuMessageParams): Promise<unknown> {
    const body: Record<string, unknown> = {
      msg_type: params.msgType,
      content: params.content,
    };
    if (params.replyInThread) {
      body.reply_in_thread = true;
    }
    return this.requestOpenApi(
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(params.messageId)}/reply`,
      body
    );
  }

  async sendMessage(params: SendFeishuMessageParams): Promise<unknown> {
    return this.requestOpenApi(
      "POST",
      `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(params.receiveIdType)}`,
      {
        receive_id: params.receiveId,
        msg_type: params.msgType,
        content: params.content,
      }
    );
  }

  async sendProactiveMessage(params: SendFeishuProactiveMessageParams): Promise<unknown> {
    const receiveIdType = params.receiveIdType ?? inferFeishuReceiveIdType(params.chatId);
    const msgType = params.messageType === "text" ? "text" : "interactive";
    const content =
      params.messageType === "text"
        ? JSON.stringify({ text: params.content })
        : JSON.stringify(buildFeishuMarkdownCard(params.content, params.summary));

    return this.sendMessage({
      receiveIdType,
      receiveId: params.chatId,
      msgType,
      content,
    });
  }

  async getChatName(chatId: string): Promise<string | undefined> {
    const res = await this.requestOpenApi<{
      data?: { name?: string };
    }>("GET", `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    return typeof res.data?.name === "string" && res.data.name.trim()
      ? res.data.name.trim()
      : undefined;
  }

  async getUserName(userId: string): Promise<string | undefined> {
    const userIdType = inferFeishuUserIdType(userId);
    const res = await this.requestOpenApi<{
      data?: { user?: { name?: string; en_name?: string; nickname?: string } };
    }>(
      "GET",
      `/open-apis/contact/v3/users/${encodeURIComponent(userId)}?user_id_type=${encodeURIComponent(
        userIdType
      )}`
    );
    const user = res.data?.user;
    const candidate = user?.name || user?.nickname || user?.en_name;
    return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
  }

  async getUserNameBasicBatch(userId: string): Promise<string | undefined> {
    const userIdType = inferFeishuUserIdType(userId);
    const res = await this.requestOpenApi<{
      data?: {
        users?: Array<{
          user_id?: string;
          name?: string;
          i18n_name?: { zh_cn?: string; en_us?: string; ja_jp?: string };
        }>;
      };
    }>(
      "POST",
      `/open-apis/contact/v3/users/basic_batch?user_id_type=${encodeURIComponent(userIdType)}`,
      { user_ids: [userId] }
    );
    const users = res.data?.users ?? [];
    const item =
      users.find((u) => u.user_id === userId) ?? users.find((u) => !u.user_id);
    const candidate =
      item?.i18n_name?.zh_cn?.trim() ||
      item?.name?.trim() ||
      item?.i18n_name?.en_us?.trim() ||
      item?.i18n_name?.ja_jp?.trim();
    return candidate || undefined;
  }

  private classifyResolveError(err: unknown): ChannelNameResolveResult {
    const detail = formatFeishuError(err);
    if (err instanceof FeishuApiError) {
      if (
        err.status === 403 ||
        (err.code !== undefined && PERMISSION_DENIED_CODES.has(err.code)) ||
        /permission|权限|scope|visibility|not in chat|no user authority/i.test(detail)
      ) {
        return { status: "permission_denied", detail };
      }
    }
    return { status: "error", detail };
  }

  async resolveEntityName(
    request: ChannelNameResolveRequest
  ): Promise<ChannelNameResolveResult> {
    const id = request.id.trim();
    if (!id) {
      return { status: "unsupported", detail: "无效的 ID" };
    }
    if (request.kind === "group") {
      try {
        const name = await this.getChatName(id);
        return { status: "ok", name };
      } catch (err) {
        return this.classifyResolveError(err);
      }
    }

    // Prefer lightweight basic_batch (`contact:user.basic_profile:readonly`), which resolves
    // same-tenant users without hitting department visibility restrictions (code=41050).
    let primaryErr: unknown;
    try {
      const batchName = await this.getUserNameBasicBatch(id);
      if (batchName) {
        return { status: "ok", name: batchName };
      }
    } catch (err) {
      primaryErr = err;
    }

    // Fallback to GET /contact/v3/users/:id (`contact:user.base:readonly`).
    let fallbackErr: unknown;
    try {
      const name = await this.getUserName(id);
      if (name) {
        return { status: "ok", name };
      }
    } catch (err) {
      fallbackErr = err;
    }

    if (primaryErr) {
      return this.classifyResolveError(primaryErr);
    }
    if (fallbackErr) {
      return this.classifyResolveError(fallbackErr);
    }
    return {
      status: "permission_denied",
      detail:
        "飞书接口未返回用户姓名（请在飞书开放平台开通 contact:user.basic_profile:readonly 或 contact:user.base:readonly 权限并发布版本）",
    };
  }
}
