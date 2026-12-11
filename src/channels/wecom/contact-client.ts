import type { ChannelNameResolveRequest, ChannelNameResolveResult } from "../types.js";

export const WECOM_CORP_API_BASE_URL = "https://qyapi.weixin.qq.com";
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const INVALID_TOKEN_ERRCODES = new Set([40014, 41001, 42001]);
const PERMISSION_ERRCODES = new Set([40001, 40013, 48002, 60011, 60020, 60021]);

export type WeComFetchFn = typeof fetch;

export interface WeComContactClientOptions {
  corpId: string;
  corpSecret: string;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  fetchFn?: WeComFetchFn;
}

export class WeComCorpApiError extends Error {
  readonly status?: number;
  readonly errcode?: number;

  constructor(
    message: string,
    details?: { status?: number; errcode?: number; cause?: unknown }
  ) {
    super(message, details?.cause ? { cause: details.cause } : undefined);
    this.name = "WeComCorpApiError";
    this.status = details?.status;
    this.errcode = details?.errcode;
  }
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

function hintForWeComErrcode(errcode: number | undefined): string {
  switch (errcode) {
    case 40001:
      return "（自建应用 Secret 无效，请检查配置）";
    case 40013:
      return "（企业 CorpID 无效，请检查配置）";
    case 48002:
      return "（自建应用无该接口调用权限）";
    case 60011:
    case 60021:
      return "（该成员不在企业微信自建应用可见范围内）";
    case 60020:
      return "（当前出口 IP 不在企业微信自建应用可信 IP 白名单内）";
    default:
      return "";
  }
}

export class WeComContactClient {
  readonly corpId: string;
  private readonly corpSecret: string;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: WeComFetchFn;

  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inFlightToken: Promise<string> | null = null;

  constructor(options: WeComContactClientOptions) {
    this.corpId = options.corpId.trim();
    this.corpSecret = options.corpSecret.trim();
    this.apiBaseUrl = (options.apiBaseUrl ?? WECOM_CORP_API_BASE_URL).replace(/\/+$/, "");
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
      const url = `${this.apiBaseUrl}/cgi-bin/gettoken?corpid=${encodeURIComponent(
        this.corpId
      )}&corpsecret=${encodeURIComponent(this.corpSecret)}`;
      const response = await this.fetchFn(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText);
      const errcode = typeof parsed?.errcode === "number" ? parsed.errcode : undefined;

      if (!response.ok || (errcode !== undefined && errcode !== 0)) {
        const errmsg =
          typeof parsed?.errmsg === "string" && parsed.errmsg.trim()
            ? parsed.errmsg.trim()
            : bodyText.trim() || "未知错误";
        throw new WeComCorpApiError(
          `获取企业微信自建应用 access_token 失败（HTTP ${response.status}${
            errcode !== undefined ? ` errcode=${errcode}` : ""
          }）：${errmsg}${hintForWeComErrcode(errcode)}`,
          { status: response.status, errcode }
        );
      }

      const token = typeof parsed?.access_token === "string" ? parsed.access_token : "";
      if (!token) {
        throw new WeComCorpApiError("获取企业微信自建应用 access_token 失败：响应缺少 access_token");
      }

      const expiresIn =
        typeof parsed?.expires_in === "number" && parsed.expires_in > 0 ? parsed.expires_in : 7200;

      this.cachedToken = {
        token,
        expiresAt: Date.now() + expiresIn * 1000,
      };
      return token;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getUserName(userId: string, retryOnAuthError = true): Promise<string | undefined> {
    const token = await this.getAccessToken(false);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const url = `${this.apiBaseUrl}/cgi-bin/user/get?access_token=${encodeURIComponent(
        token
      )}&userid=${encodeURIComponent(userId)}`;
      const response = await this.fetchFn(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      const bodyText = await response.text();
      const parsed = parseJsonSafe(bodyText);
      const errcode = typeof parsed?.errcode === "number" ? parsed.errcode : undefined;

      if (!response.ok || (errcode !== undefined && errcode !== 0)) {
        if (
          retryOnAuthError &&
          (response.status === 401 ||
            (errcode !== undefined && INVALID_TOKEN_ERRCODES.has(errcode)))
        ) {
          this.invalidateToken();
          return this.getUserName(userId, false);
        }

        const errmsg =
          typeof parsed?.errmsg === "string" && parsed.errmsg.trim()
            ? parsed.errmsg.trim()
            : bodyText.trim() || "未知错误";
        throw new WeComCorpApiError(
          `企业微信查询成员失败（HTTP ${response.status}${
            errcode !== undefined ? ` errcode=${errcode}` : ""
          }）：${errmsg}${hintForWeComErrcode(errcode)}`,
          { status: response.status, errcode }
        );
      }

      const name = typeof parsed?.name === "string" ? parsed.name.trim() : "";
      const alias = typeof parsed?.alias === "string" ? parsed.alias.trim() : "";
      return name || alias || undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  async resolveEntityName(
    request: ChannelNameResolveRequest
  ): Promise<ChannelNameResolveResult> {
    const id = request.id.trim();
    if (!id) {
      return { status: "unsupported", detail: "无效的 ID" };
    }
    if (request.kind === "group") {
      return {
        status: "unsupported",
        detail: "企业微信不支持通过 API 查询普通群名称，请在控制台手动设置备注名",
      };
    }

    try {
      const name = await this.getUserName(id);
      return { status: "ok", name };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (err instanceof WeComCorpApiError) {
        if (
          err.status === 403 ||
          (err.errcode !== undefined && PERMISSION_ERRCODES.has(err.errcode))
        ) {
          return { status: "permission_denied", detail };
        }
      }
      return { status: "error", detail };
    }
  }
}
