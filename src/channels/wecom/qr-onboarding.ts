import QRCode from "qrcode";
import type {
  ChannelQrGenerateResult,
  ChannelQrOnboarding,
  ChannelQrPollResult,
} from "../types.js";

const WECOM_QR_GENERATE_URL = "https://work.weixin.qq.com/ai/qc/generate";
const WECOM_QR_QUERY_URL = "https://work.weixin.qq.com/ai/qc/query_result";
const DEFAULT_QR_SOURCE = "pi-im-channel";

export interface WeComQrOnboardingOptions {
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

export class WeComQrOnboarding implements ChannelQrOnboarding {
  private readonly source: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: WeComQrOnboardingOptions = {}) {
    this.source = options.source ?? DEFAULT_QR_SOURCE;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10000;
  }

  async generate(): Promise<ChannelQrGenerateResult> {
    const url = `${WECOM_QR_GENERATE_URL}?source=${encodeURIComponent(this.source)}`;
    const json = await this.fetchJson(url);

    const data = asRecord(json.data) ?? json;
    const scode = firstString(data.scode, json.scode);
    const authUrl = firstString(data.auth_url, data.authUrl, json.auth_url, json.authUrl);

    if (!scode || !authUrl) {
      const errMsg = firstString(json.errmsg, data.errmsg, json.message) ?? "企业微信扫码接口未返回有效的 scode/auth_url";
      throw new Error(`生成企业微信二维码失败：${errMsg}`);
    }

    const qrDataUrl = await QRCode.toDataURL(authUrl, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: "M",
    });

    return { scode, authUrl, qrDataUrl };
  }

  async poll(scode: string): Promise<ChannelQrPollResult> {
    const trimmed = scode.trim();
    if (!trimmed) {
      return { status: "error", message: "缺少 scode 参数" };
    }

    const url = `${WECOM_QR_QUERY_URL}?scode=${encodeURIComponent(trimmed)}`;
    let json: LooseRecord;
    try {
      json = await this.fetchJson(url);
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const data = asRecord(json.data) ?? json;
    const botInfo = asRecord(data.bot_info) ?? asRecord(data.botInfo) ?? asRecord(json.bot_info) ?? {};

    const botId = firstString(
      botInfo.bot_id,
      botInfo.botId,
      botInfo.botid,
      botInfo.aibotid,
      data.bot_id,
      data.botId,
      data.botid
    );
    const secret = firstString(
      botInfo.secret,
      botInfo.bot_secret,
      data.secret,
      data.bot_secret
    );
    const suggestedName = firstString(botInfo.name, botInfo.bot_name, data.name);

    const rawStatus = String(data.status ?? json.status ?? "").toLowerCase();

    if (
      (rawStatus === "success" || rawStatus === "confirmed" || rawStatus === "done") ||
      (botId && secret)
    ) {
      if (!botId || !secret) {
        return {
          status: "error",
          message: "扫码已确认，但未获取到 botId / secret，请改用手动填写。",
        };
      }
      return {
        status: "confirmed",
        credentials: { botId, secret },
        suggestedName,
        message: "已成功获取机器人凭证",
      };
    }

    if (rawStatus === "expired" || rawStatus === "timeout") {
      return { status: "expired", message: "二维码已过期，请刷新重试" };
    }

    if (rawStatus === "scanned" || rawStatus === "confirming") {
      return { status: "scanned", message: "已扫码，请在企业微信手机端确认创建/授权" };
    }

    if (rawStatus === "waiting" || rawStatus === "pending" || rawStatus === "" || rawStatus === "init") {
      return { status: "pending", message: "等待企业微信扫码..." };
    }

    if (rawStatus === "error" || rawStatus === "failed" || rawStatus === "cancelled") {
      const msg = firstString(data.errmsg, json.errmsg, data.message, json.message) ?? `扫码状态异常：${rawStatus}`;
      return { status: "error", message: msg };
    }

    return { status: "pending", message: "等待企业微信扫码..." };
  }

  private async fetchJson(url: string): Promise<LooseRecord> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      const parsed = (await res.json()) as unknown;
      const record = asRecord(parsed);
      if (!record) {
        throw new Error("接口返回的不是有效的 JSON 对象");
      }

      const errcode = record.errcode;
      if (typeof errcode === "number" && errcode !== 0) {
        const errmsg = firstString(record.errmsg, record.message) ?? `errcode=${errcode}`;
        throw new Error(errmsg);
      }

      return record;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error("请求企业微信扫码接口超时，请检查网络或改用手动填写凭证");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
