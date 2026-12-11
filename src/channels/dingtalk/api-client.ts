import crypto from "node:crypto";
import type {
  ChannelNameResolveRequest,
  ChannelNameResolveResult,
  OutboundChatType,
  OutboundMessageType,
} from "../types.js";
import {
  DINGTALK_API_BASE_URL,
  DINGTALK_OAPI_BASE_URL,
  type DingTalkAccessTokenResponse,
  type DingTalkAiCardFlowStatus,
  type DingTalkFetchFn,
} from "./types.js";

const ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const LEGACY_INVALID_TOKEN_ERRCODES = new Set([40014, 41001, 42001]);
const LEGACY_PERMISSION_ERRCODES = new Set([60011, 60020, 50004, 400015, 88]);

export interface DingTalkApiClientOptions {
  clientId: string;
  clientSecret: string;
  robotCode?: string;
  apiBaseUrl?: string;
  oapiBaseUrl?: string;
  requestTimeoutMs?: number;
  fetchFn?: DingTalkFetchFn;
}

export interface CreateAndDeliverAiCardParams {
  cardTemplateId: string;
  outTrackId: string;
  chatType: OutboundChatType;
  chatId: string;
  contentKey: string;
  initialContent: string;
  flowStatus?: DingTalkAiCardFlowStatus;
}

export interface StreamAiCardParams {
  outTrackId: string;
  key: string;
  content: string;
  isFull?: boolean;
  isFinalize?: boolean;
  isError?: boolean;
  guid?: string;
}

export interface UpdateAiCardInstanceParams {
  outTrackId: string;
  contentKey: string;
  content: string;
  flowStatus: DingTalkAiCardFlowStatus;
}

export interface SendRobotMessageParams {
  chatType: OutboundChatType;
  chatId: string;
  messageType: OutboundMessageType;
  title: string;
  content: string;
}

export interface SessionWebhookReplyParams {
  sessionWebhook: string;
  messageType: OutboundMessageType;
  title: string;
  content: string;
}

export class DingTalkApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly errcode?: number;

  constructor(
    message: string,
    details?: { status?: number; code?: string; errcode?: number; cause?: unknown }
  ) {
    super(message, details?.cause ? { cause: details.cause } : undefined);
    this.name = "DingTalkApiError";
    this.status = details?.status;
    this.code = details?.code;
    this.errcode = details?.errcode;
  }
}

export function formatDingTalkError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (err && typeof err === "object") {
    const obj = err as {
      code?: unknown;
      message?: unknown;
      errcode?: unknown;
      errmsg?: unknown;
    };
    const code =
      typeof obj.code === "string"
        ? obj.code
        : typeof obj.errcode === "number"
          ? `errcode=${obj.errcode}`
          : undefined;
    const msg =
      typeof obj.message === "string"
        ? obj.message
        : typeof obj.errmsg === "string"
          ? obj.errmsg
          : undefined;
    if (code || msg) {
      return `钉钉返回错误（${[code, msg].filter(Boolean).join(" ")}）`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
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
  const code = typeof parsed?.code === "string" ? parsed.code : "";
  return code === "InvalidAuthentication" || code === "invalidToken";
}

export class DingTalkApiClient {
  readonly clientId: string;
  readonly robotCode: string;
  private readonly clientSecret: string;
  private readonly apiBaseUrl: string;
  private readonly oapiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: DingTalkFetchFn;

  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inFlightToken: Promise<string> | null = null;

  constructor(options: DingTalkApiClientOptions) {
    this.clientId = options.clientId.trim();
    this.clientSecret = options.clientSecret.trim();
    this.robotCode = (options.robotCode ?? "").trim() || this.clientId;
    this.apiBaseUrl = (options.apiBaseUrl ?? DINGTALK_API_BASE_URL).replace(/\/+$/, "");
    this.oapiBaseUrl = (options.oapiBaseUrl ?? DINGTALK_OAPI_BASE_URL).replace(/\/+$/, "");
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  invalidateToken(): void {
    this.cachedToken = null;
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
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

    const promise = this.fetchAccessToken().finally(() => {
      if (this.inFlightToken === promise) {
        this.inFlightToken = null;
      }
    });
    this.inFlightToken = promise;
    return promise;
  }

  private async fetchAccessToken(): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}/v1.0/oauth2/accessToken`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          appKey: this.clientId,
          appSecret: this.clientSecret,
        }),
        signal: controller.signal,
      });

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText);

      if (!response.ok) {
        const code = typeof parsed?.code === "string" ? parsed.code : undefined;
        const msg =
          typeof parsed?.message === "string" ? parsed.message : bodyText.trim() || "未知错误";
        throw new DingTalkApiError(
          `获取钉钉 accessToken 失败（HTTP ${response.status}${code ? ` ${code}` : ""}）：${msg}`,
          { status: response.status, code }
        );
      }

      const tokenData = parsed as Partial<DingTalkAccessTokenResponse> | null;
      if (!tokenData?.accessToken || typeof tokenData.accessToken !== "string") {
        throw new DingTalkApiError("获取钉钉 accessToken 失败：响应缺少 accessToken");
      }

      const expireInSec =
        typeof tokenData.expireIn === "number" && tokenData.expireIn > 0
          ? tokenData.expireIn
          : 7200;

      this.cachedToken = {
        token: tokenData.accessToken,
        expiresAt: Date.now() + expireInSec * 1000,
      };
      return tokenData.accessToken;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async requestOpenApi<T = unknown>(
    method: "POST" | "PUT",
    endpointPath: string,
    payload: unknown,
    retryOnAuthError = true
  ): Promise<T> {
    const accessToken = await this.getAccessToken(false);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}${endpointPath}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-acs-dingtalk-access-token": accessToken,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText);

      if (!response.ok) {
        if (retryOnAuthError && isAuthRetryableError(response.status, parsed)) {
          this.invalidateToken();
          return this.requestOpenApi<T>(method, endpointPath, payload, false);
        }

        const code = typeof parsed?.code === "string" ? parsed.code : undefined;
        const msg =
          typeof parsed?.message === "string"
            ? parsed.message
            : typeof parsed?.errmsg === "string"
              ? parsed.errmsg
              : bodyText.trim() || "未知错误";
        throw new DingTalkApiError(
          `钉钉 OpenAPI 请求失败（${method} ${endpointPath} HTTP ${response.status}${
            code ? ` ${code}` : ""
          }）：${msg}`,
          { status: response.status, code }
        );
      }

      return (parsed ?? {}) as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  async replyBySessionWebhook(params: SessionWebhookReplyParams): Promise<unknown> {
    const payload =
      params.messageType === "text"
        ? {
            msgtype: "text",
            text: { content: params.content },
          }
        : {
            msgtype: "markdown",
            markdown: {
              title: params.title,
              text: params.content,
            },
          };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchFn(params.sessionWebhook, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText);

      if (!response.ok) {
        const msg =
          typeof parsed?.errmsg === "string"
            ? parsed.errmsg
            : typeof parsed?.message === "string"
              ? parsed.message
              : bodyText.trim() || "未知错误";
        throw new DingTalkApiError(
          `钉钉 sessionWebhook 回复失败（HTTP ${response.status}）：${msg}`,
          { status: response.status }
        );
      }

      const errcode = typeof parsed?.errcode === "number" ? parsed.errcode : 0;
      if (errcode !== 0) {
        const errmsg = typeof parsed?.errmsg === "string" ? parsed.errmsg : "未知错误";
        throw new DingTalkApiError(
          `钉钉 sessionWebhook 返回错误（errcode=${errcode} ${errmsg}）`,
          { errcode }
        );
      }

      return parsed ?? {};
    } finally {
      clearTimeout(timeout);
    }
  }

  async sendProactiveMessage(params: SendRobotMessageParams): Promise<unknown> {
    const msgKey = params.messageType === "text" ? "sampleText" : "sampleMarkdown";
    const msgParam =
      params.messageType === "text"
        ? JSON.stringify({ content: params.content })
        : JSON.stringify({ title: params.title, text: params.content });

    if (params.chatType === "group") {
      return this.requestOpenApi("POST", "/v1.0/robot/groupMessages/send", {
        robotCode: this.robotCode,
        openConversationId: params.chatId,
        msgKey,
        msgParam,
      });
    }

    return this.requestOpenApi("POST", "/v1.0/robot/oToMessages/batchSend", {
      robotCode: this.robotCode,
      userIds: [params.chatId],
      msgKey,
      msgParam,
    });
  }

  async createAndDeliverAiCard(params: CreateAndDeliverAiCardParams): Promise<unknown> {
    const cardParamMap: Record<string, string> = {
      config: JSON.stringify({ autoLayout: true }),
      flowStatus: params.flowStatus ?? "2",
      [params.contentKey]: params.initialContent,
    };

    const basePayload: Record<string, unknown> = {
      cardTemplateId: params.cardTemplateId,
      outTrackId: params.outTrackId,
      callbackType: "STREAM",
      cardData: {
        cardParamMap,
      },
    };

    if (params.chatType === "group") {
      basePayload.openSpaceId = `dtv1.card//IM_GROUP.${params.chatId}`;
      basePayload.imGroupOpenSpaceModel = { supportForward: true };
      basePayload.imGroupOpenDeliverModel = { robotCode: this.robotCode };
    } else {
      basePayload.openSpaceId = `dtv1.card//IM_ROBOT.${params.chatId}`;
      basePayload.imRobotOpenSpaceModel = { supportForward: true };
      basePayload.imRobotOpenDeliverModel = {
        spaceType: "IM_ROBOT",
        robotCode: this.robotCode,
      };
    }

    return this.requestOpenApi("POST", "/v1.0/card/instances/createAndDeliver", basePayload);
  }

  async streamAiCard(params: StreamAiCardParams): Promise<unknown> {
    return this.requestOpenApi("PUT", "/v1.0/card/streaming", {
      outTrackId: params.outTrackId,
      guid: params.guid ?? crypto.randomUUID(),
      key: params.key,
      content: params.content,
      isFull: params.isFull ?? true,
      isFinalize: params.isFinalize ?? false,
      isError: params.isError ?? false,
    });
  }

  async updateAiCardInstance(params: UpdateAiCardInstanceParams): Promise<unknown> {
    return this.requestOpenApi("PUT", "/v1.0/card/instances", {
      outTrackId: params.outTrackId,
      cardData: {
        cardParamMap: {
          config: JSON.stringify({ autoLayout: true }),
          flowStatus: params.flowStatus,
          [params.contentKey]: params.content,
        },
      },
    });
  }

  private async requestLegacyOapi<T = Record<string, unknown>>(
    endpointPath: string,
    payload: Record<string, unknown>,
    retryOnAuthError = true
  ): Promise<T> {
    const accessToken = await this.getAccessToken(false);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const sep = endpointPath.includes("?") ? "&" : "?";
      const response = await this.fetchFn(
        `${this.oapiBaseUrl}${endpointPath}${sep}access_token=${encodeURIComponent(accessToken)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Accept: "application/json",
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }
      );

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText);
      const errcode = typeof parsed?.errcode === "number" ? parsed.errcode : undefined;

      if (!response.ok || (errcode !== undefined && errcode !== 0)) {
        if (
          retryOnAuthError &&
          (response.status === 401 ||
            (errcode !== undefined && LEGACY_INVALID_TOKEN_ERRCODES.has(errcode)))
        ) {
          this.invalidateToken();
          return this.requestLegacyOapi<T>(endpointPath, payload, false);
        }

        const errmsg =
          typeof parsed?.errmsg === "string" && parsed.errmsg.trim()
            ? parsed.errmsg.trim()
            : typeof parsed?.message === "string" && parsed.message.trim()
              ? parsed.message.trim()
              : bodyText.trim() || "未知错误";

        throw new DingTalkApiError(
          `钉钉 OAPI 请求失败（POST ${endpointPath} HTTP ${response.status}${
            errcode !== undefined ? ` errcode=${errcode}` : ""
          }）：${errmsg}`,
          { status: response.status, errcode }
        );
      }

      return (parsed ?? {}) as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getUserName(userId: string): Promise<string | undefined> {
    const res = await this.requestLegacyOapi<{
      result?: { name?: string };
    }>("/topapi/v2/user/get", {
      userid: userId,
      language: "zh_CN",
    });
    return typeof res.result?.name === "string" && res.result.name.trim()
      ? res.result.name.trim()
      : undefined;
  }

  async getSceneGroupName(openConversationId: string): Promise<string | undefined> {
    const res = await this.requestLegacyOapi<{
      result?: { title?: string };
    }>("/topapi/im/chat/scenegroup/get", {
      open_conversation_id: openConversationId,
    });
    return typeof res.result?.title === "string" && res.result.title.trim()
      ? res.result.title.trim()
      : undefined;
  }

  async resolveEntityName(
    request: ChannelNameResolveRequest
  ): Promise<ChannelNameResolveResult> {
    const id = request.id.trim();
    if (!id) {
      return { status: "unsupported", detail: "无效的 ID" };
    }
    try {
      if (request.kind === "user") {
        const name = await this.getUserName(id);
        return { status: "ok", name };
      }
      const name = await this.getSceneGroupName(id);
      return { status: "ok", name };
    } catch (err) {
      const detail = formatDingTalkError(err);
      if (err instanceof DingTalkApiError) {
        if (
          err.status === 403 ||
          (err.errcode !== undefined && LEGACY_PERMISSION_ERRCODES.has(err.errcode)) ||
          /权限|permission|forbidden|not authorized/i.test(detail)
        ) {
          return { status: "permission_denied", detail };
        }
        if (
          request.kind === "group" &&
          (err.errcode === 300001 ||
            err.errcode === 400002 ||
            /场景群|scenegroup|not exist|不存在/i.test(detail))
        ) {
          return {
            status: "unsupported",
            detail: "非钉钉场景群，普通群名称将从消息回调自动获取或手动备注",
          };
        }
      }
      return { status: "error", detail };
    }
  }
}
