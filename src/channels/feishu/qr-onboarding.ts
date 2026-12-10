import QRCode from "qrcode";
import type {
  ChannelQrGenerateResult,
  ChannelQrOnboarding,
  ChannelQrPollResult,
} from "../types.js";
import { FEISHU_ACCOUNTS_BASE_URL } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MAX_PENDING_SESSIONS = 100;

export interface FeishuQrOnboardingOptions {
  baseUrl?: string;
  archetype?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  respectPollInterval?: boolean;
}

interface LooseRecord {
  [key: string]: unknown;
}

interface PollSessionState {
  intervalMs: number;
  nextAllowedAt: number;
  expiresAt: number;
}

function asRecord(val: unknown): LooseRecord | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as LooseRecord) : null;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export class FeishuQrOnboarding implements ChannelQrOnboarding {
  private readonly baseUrl: string;
  private readonly archetype: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly respectPollInterval: boolean;
  private readonly pollSessions = new Map<string, PollSessionState>();

  constructor(options: FeishuQrOnboardingOptions = {}) {
    const rawBase =
      options.baseUrl ??
      process.env.FEISHU_REGISTRATION_BASE_URL?.trim() ??
      FEISHU_ACCOUNTS_BASE_URL;
    this.baseUrl = rawBase.replace(/\/+$/, "");
    this.archetype = options.archetype?.trim() || "PersonalAgent";
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.respectPollInterval = options.respectPollInterval ?? true;
  }

  private get registrationUrl(): string {
    return `${this.baseUrl}/oauth/v1/app/registration`;
  }

  async generate(): Promise<ChannelQrGenerateResult> {
    const initRes = await this.postForm({ action: "init" });
    if (!initRes.ok) {
      throw new Error(
        `初始化飞书扫码绑定失败（HTTP ${initRes.status}）：${
          firstString(initRes.data?.error_description, initRes.data?.error, initRes.rawText) ||
          "未知错误"
        }`
      );
    }

    const beginRes = await this.postForm({
      action: "begin",
      archetype: this.archetype,
      auth_method: "client_secret",
      request_user_info: "open_id",
    });

    if (!beginRes.ok || !beginRes.data) {
      throw new Error(
        `生成飞书二维码失败（HTTP ${beginRes.status}）：${
          firstString(beginRes.data?.error_description, beginRes.data?.error, beginRes.rawText) ||
          "未知错误"
        }`
      );
    }

    const deviceCode = firstString(beginRes.data.device_code, beginRes.data.deviceCode);
    const authUrl = firstString(
      beginRes.data.verification_uri_complete,
      beginRes.data.verificationUriComplete,
      beginRes.data.verification_uri,
      beginRes.data.verificationUri
    );

    if (!deviceCode || !authUrl) {
      throw new Error("生成飞书二维码失败：接口未返回有效的 device_code 或授权链接");
    }

    const intervalSec =
      typeof beginRes.data.interval === "number" && beginRes.data.interval > 0
        ? beginRes.data.interval
        : DEFAULT_POLL_INTERVAL_MS / 1000;
    const expiresSec =
      typeof beginRes.data.expires_in === "number" && beginRes.data.expires_in > 0
        ? beginRes.data.expires_in
        : 3600;

    this.rememberSession(deviceCode, intervalSec * 1000, expiresSec * 1000);

    const qrDataUrl = await QRCode.toDataURL(authUrl, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: "M",
    });

    return {
      scode: deviceCode,
      authUrl,
      qrDataUrl,
    };
  }

  async poll(scode: string): Promise<ChannelQrPollResult> {
    const trimmed = scode.trim();
    if (!trimmed) {
      return { status: "error", message: "缺少 scode 参数" };
    }

    const now = Date.now();
    const session = this.pollSessions.get(trimmed);
    if (session && session.expiresAt <= now) {
      this.pollSessions.delete(trimmed);
      return { status: "expired", message: "二维码已过期，请刷新重试" };
    }
    if (this.respectPollInterval && session && now < session.nextAllowedAt) {
      return { status: "pending", message: "等待飞书扫码确认..." };
    }

    let res: { ok: boolean; status: number; data: LooseRecord | null; rawText: string };
    try {
      res = await this.postForm({
        action: "poll",
        device_code: trimmed,
      });
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const json = res.data ?? {};
    const clientId = firstString(json.client_id, json.clientId, json.app_id, json.appId);
    const clientSecret = firstString(
      json.client_secret,
      json.clientSecret,
      json.app_secret,
      json.appSecret
    );

    if (clientId && clientSecret) {
      this.pollSessions.delete(trimmed);
      const userInfo = asRecord(json.user_info);
      const tenantBrand = firstString(userInfo?.tenant_brand, json.tenant_brand)?.toLowerCase();
      const credentials: Record<string, string> = {
        appId: clientId,
        appSecret: clientSecret,
      };
      if (tenantBrand === "lark") {
        credentials.domain = "lark";
      }
      const suggestedName = firstString(json.app_name, json.appName, json.bot_name, json.name);
      return {
        status: "confirmed",
        credentials,
        suggestedName,
        message: "已成功获取飞书机器人凭证",
      };
    }

    const errorCode = firstString(json.error)?.toLowerCase() ?? "";
    const errorDesc = firstString(json.error_description, json.msg, json.message);

    if (errorCode === "authorization_pending") {
      if (session) {
        session.nextAllowedAt = Date.now() + session.intervalMs;
      }
      return { status: "pending", message: "等待飞书扫码确认..." };
    }

    if (errorCode === "slow_down") {
      if (session) {
        session.intervalMs = Math.min(session.intervalMs + 5_000, 30_000);
        session.nextAllowedAt = Date.now() + session.intervalMs;
      }
      return { status: "pending", message: "等待飞书扫码确认..." };
    }

    if (errorCode === "expired_token") {
      this.pollSessions.delete(trimmed);
      return { status: "expired", message: "二维码已过期，请刷新重试" };
    }

    if (errorCode === "access_denied" || errorCode === "invalid_grant") {
      this.pollSessions.delete(trimmed);
      return {
        status: "error",
        message: errorDesc || "已取消授权或二维码已失效，请刷新重试",
      };
    }

    if (!res.ok) {
      return {
        status: "error",
        message: errorDesc || `飞书扫码轮询失败（HTTP ${res.status}）`,
      };
    }

    return { status: "pending", message: "等待飞书扫码确认..." };
  }

  private rememberSession(deviceCode: string, intervalMs: number, expiresInMs: number): void {
    const now = Date.now();
    this.pollSessions.set(deviceCode, {
      intervalMs,
      nextAllowedAt: now,
      expiresAt: now + expiresInMs,
    });
    if (this.pollSessions.size > MAX_PENDING_SESSIONS) {
      const oldest = this.pollSessions.keys().next().value;
      if (oldest !== undefined) {
        this.pollSessions.delete(oldest);
      }
    }
  }

  private async postForm(
    params: Record<string, string>
  ): Promise<{ ok: boolean; status: number; data: LooseRecord | null; rawText: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(this.registrationUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      });

      const rawText = await res.text();
      let data: LooseRecord | null = null;
      if (rawText.trim()) {
        try {
          data = asRecord(JSON.parse(rawText));
        } catch {
          data = null;
        }
      }

      return {
        ok: res.ok,
        status: res.status,
        data,
        rawText,
      };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error("请求飞书扫码接口超时，请检查网络或改用手动填写凭证");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
