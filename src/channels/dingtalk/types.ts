export const DINGTALK_API_BASE_URL = "https://api.dingtalk.com";
export const DINGTALK_OAPI_BASE_URL = "https://oapi.dingtalk.com";
export const DINGTALK_TOPIC_ROBOT = "/v1.0/im/bot/messages/get";

export interface DingTalkStreamHeaders {
  appId?: string;
  connectionId?: string;
  contentType?: string;
  messageId?: string;
  time?: string;
  topic?: string;
}

export interface DingTalkStreamDownFrame {
  specVersion?: string;
  type: "SYSTEM" | "EVENT" | "CALLBACK" | string;
  headers: DingTalkStreamHeaders;
  data: string;
}

export interface DingTalkStreamAckFrame {
  code: number;
  headers: {
    contentType: string;
    messageId: string;
  };
  message: string;
  data: string;
}

export interface DingTalkAtUser {
  dingtalkId?: string;
  staffId?: string;
}

export interface DingTalkRichTextItem {
  text?: string;
  type?: string;
  downloadCode?: string;
  pictureDownloadCode?: string;
}

export interface DingTalkRobotCallbackPayload {
  conversationId?: string;
  openConversationId?: string;
  conversationType?: "1" | "2" | string;
  conversationTitle?: string;
  chatbotCorpId?: string;
  chatbotUserId?: string;
  msgId?: string;
  senderNick?: string;
  isAdmin?: boolean;
  senderStaffId?: string;
  senderId?: string;
  senderCorpId?: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  createAt?: number;
  isInAtList?: boolean;
  atUsers?: DingTalkAtUser[];
  robotCode?: string;
  msgtype?: string;
  text?: {
    content?: string;
  };
  markdown?: {
    title?: string;
    text?: string;
  };
  content?: {
    richText?: DingTalkRichTextItem[];
    recognition?: string;
    text?: string;
    downloadCode?: string;
  };
}

export interface DingTalkGatewayOpenResponse {
  endpoint: string;
  ticket: string;
}

export interface DingTalkAccessTokenResponse {
  accessToken: string;
  expireIn: number;
}

export type DingTalkAiCardFlowStatus = "1" | "2" | "3" | "4" | "5";

export type DingTalkFetchFn = typeof fetch;

export interface DingTalkWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  ping?(): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners?(): unknown;
}

export type DingTalkWebSocketFactory = (url: string) => DingTalkWebSocketLike;

export interface DingTalkLogger {
  debug(msg: string, ...args: unknown[]): void;
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
  error(msg: string, ...args: unknown[]): void;
}
