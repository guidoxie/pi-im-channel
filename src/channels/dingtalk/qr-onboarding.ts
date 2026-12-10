import QRCode from "qrcode";
import type {
  ChannelQrGenerateResult,
  ChannelQrOnboarding,
  ChannelQrPollResult,
} from "../types.js";

const DEFAULT_DINGTALK_REGISTRATION_BASE_URL = "https://oapi.dingtalk.com";
const DEFAULT_DINGTALK_REGISTRATION_SOURCE = "DING_DWS_CLAW";
const DEFAULT_TIMEOUT_MS = 10_000;

export interface DingTalkQrOnboardingOptions {
  baseUrl?: string;
  source?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

interface LooseRecord {
  [key: string]: unknown;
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

export class DingTalkQrOnboarding implements ChannelQrOnboarding {
  private readonly baseUrl: string;
  private readonly source: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: DingTalkQrOnboardingOptions = {}) {
    const rawBase =
      options.baseUrl ??
      process.env.DINGTALK_REGISTRATION_BASE_URL?.trim() ??
      DEFAULT_DINGTALK_REGISTRATION_BASE_URL;
    this.baseUrl = rawBase.replace(/\/+$/, "");
    this.source =
      options.source ??
      process.env.DINGTALK_REGISTRATION_SOURCE?.trim() ??
      DEFAULT_DINGTALK_REGISTRATION_SOURCE;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async generate(): Promise<ChannelQrGenerateResult> {
    const initJson = await this.postJson(`${this.baseUrl}/app/registration/init`, {
      source: this.source,
    });
    const nonce = firstString(initJson.nonce);
    if (!nonce) {
      throw new Error("生成钉钉二维码失败：初始化接口未返回有效 nonce");
    }

    const beginJson = await this.postJson(`${this.baseUrl}/app/registration/begin`, {
      nonce,
    });
    const deviceCode = firstString(beginJson.device_code, beginJson.deviceCode);
    const authUrl = firstString(
      beginJson.verification_uri_complete,
      beginJson.verificationUriComplete,
      beginJson.verification_uri,
      beginJson.verificationUri
    );

    if (!deviceCode || !authUrl) {
      throw new Error("生成钉钉二维码失败：接口未返回有效的 device_code 或授权链接");
    }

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

    let json: LooseRecord;
    try {
      json = await this.postJson(`${this.baseUrl}/app/registration/poll`, {
        device_code: trimmed,
      });
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const rawStatus = String(json.status ?? "").trim().toUpperCase();
    const clientId = firstString(json.client_id, json.clientId);
    const clientSecret = firstString(json.client_secret, json.clientSecret);
    const suggestedName = firstString(json.app_name, json.appName, json.bot_name, json.name);

    if (rawStatus === "SUCCESS" || (clientId && clientSecret)) {
      if (!clientId || !clientSecret) {
        return {
          status: "error",
          message: "扫码已确认，但未获取到 Client ID / Client Secret，请改用手动填写。",
        };
      }
      return {
        status: "confirmed",
        credentials: { clientId, clientSecret },
        suggestedName,
        message: "已成功获取钉钉机器人凭证",
      };
    }

    if (rawStatus === "EXPIRED" || rawStatus === "TIMEOUT") {
      return { status: "expired", message: "二维码已过期，请刷新重试" };
    }

    if (rawStatus === "SCANNED" || rawStatus === "CONFIRMING") {
      return { status: "scanned", message: "已扫码，请在钉钉手机端确认创建/授权机器人" };
    }

    if (rawStatus === "WAITING" || rawStatus === "PENDING" || rawStatus === "INIT" || rawStatus === "") {
      return { status: "pending", message: "等待钉钉扫码确认..." };
    }

    if (rawStatus === "FAIL" || rawStatus === "FAILED" || rawStatus === "CANCELLED" || rawStatus === "ERROR") {
      const reason =
        firstString(json.fail_reason, json.failReason, json.errmsg, json.message) ??
        `扫码授权失败（${rawStatus}）`;
      return { status: "error", message: reason };
    }

    return { status: "pending", message: "等待钉钉扫码确认..." };
  }

  private async postJson(url: string, body: Record<string, unknown>): Promise<LooseRecord> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}${rawText ? `: ${rawText.slice(0, 160)}` : ""}`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error("接口返回的不是有效的 JSON 对象");
      }

      const record = asRecord(parsed);
      if (!record) {
        throw new Error("接口返回的不是有效的 JSON 对象");
      }

      const errcode = record.errcode;
      if (typeof errcode === "number" && errcode !== 0) {
        const errmsg = firstString(record.errmsg, record.message) ?? `errcode=${errcode}`;
        throw new Error(`钉钉扫码接口返回错误：${errmsg} (errcode=${errcode})`);
      }

      return record;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error("请求钉钉扫码接口超时，请检查网络或改用手动填写凭证");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
