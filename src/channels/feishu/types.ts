export const FEISHU_API_BASE_URL = "https://open.feishu.cn";
export const LARK_API_BASE_URL = "https://open.larksuite.com";
export const FEISHU_ACCOUNTS_BASE_URL = "https://accounts.feishu.cn";
export const LARK_ACCOUNTS_BASE_URL = "https://accounts.larksuite.com";

export const FEISHU_EVENT_MESSAGE_RECEIVE = "im.message.receive_v1";

export const FEISHU_FRAME_METHOD_CONTROL = 0;
export const FEISHU_FRAME_METHOD_DATA = 1;

export type FeishuReceiveIdType = "chat_id" | "open_id" | "union_id" | "user_id" | "email";

export interface FeishuFrameHeader {
  key: string;
  value: string;
}

export interface FeishuProtoFrame {
  SeqID: bigint;
  LogID: bigint;
  service: number;
  method: number;
  headers: FeishuFrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  LogIDNew?: string;
}

export interface FeishuWsClientConfig {
  ReconnectCount?: number;
  ReconnectInterval?: number;
  ReconnectNonce?: number;
  PingInterval?: number;
}

export interface FeishuWsEndpointResponse {
  code?: number;
  msg?: string;
  data?: {
    URL?: string;
    ClientConfig?: FeishuWsClientConfig;
  };
}

export interface FeishuUserIdSet {
  open_id?: string;
  union_id?: string;
  user_id?: string;
}

export interface FeishuMessageMention {
  key: string;
  id?: FeishuUserIdSet;
  name?: string;
  tenant_key?: string;
}

export interface FeishuEventMessage {
  message_id?: string;
  root_id?: string;
  parent_id?: string;
  create_time?: string;
  chat_id?: string;
  chat_type?: "p2p" | "group" | string;
  message_type?: string;
  content?: string;
  mentions?: FeishuMessageMention[];
}

export interface FeishuEventSender {
  sender_id?: FeishuUserIdSet;
  sender_type?: string;
  tenant_key?: string;
}

export interface FeishuMessageReceiveEvent {
  sender?: FeishuEventSender;
  message?: FeishuEventMessage;
}

export interface FeishuEventHeader {
  event_id?: string;
  event_type?: string;
  create_time?: string;
  token?: string;
  app_id?: string;
  tenant_key?: string;
}

export interface FeishuEventEnvelope {
  schema?: string;
  header?: FeishuEventHeader;
  event?: FeishuMessageReceiveEvent;
}

export interface FeishuTenantAccessTokenResponse {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
  expire?: number;
}

export type FeishuFetchFn = typeof fetch;

export interface FeishuWebSocketLike {
  readonly readyState: number;
  send(data: string | Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners?(): unknown;
}

export type FeishuWebSocketFactory = (url: string) => FeishuWebSocketLike;

export interface FeishuLogger {
  debug(msg: string, ...args: unknown[]): void;
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
  error(msg: string, ...args: unknown[]): void;
}

export function resolveFeishuApiBaseUrl(domainOrUrl?: string): string {
  const raw = (domainOrUrl ?? "").trim();
  if (!raw || raw.toLowerCase() === "feishu") {
    return FEISHU_API_BASE_URL;
  }
  if (raw.toLowerCase() === "lark") {
    return LARK_API_BASE_URL;
  }
  if (/^https?:\/\//i.test(raw)) {
    return raw.replace(/\/+$/, "");
  }
  return FEISHU_API_BASE_URL;
}

export function validateFeishuDomain(domainOrUrl?: string): string | null {
  const raw = (domainOrUrl ?? "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === "feishu" || lower === "lark") {
    return null;
  }
  if (/^https?:\/\//i.test(raw)) {
    try {
      new URL(raw);
      return null;
    } catch {
      return "服务区域域名格式无效，请填 feishu、lark 或合法的 https:// 域名";
    }
  }
  return "服务区域仅支持 feishu（飞书国内版）、lark（海外版）或 https:// 自定义域名";
}
