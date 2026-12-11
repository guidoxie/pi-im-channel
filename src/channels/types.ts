import type { BotConfig, BotRuntimeStatus } from "../types.js";

export interface ChannelCredentialField {
  key: string;
  label: string;
  type: "text" | "password";
  required: boolean;
  placeholder?: string;
  hint?: string;
  advanced?: boolean;
}

export interface InboundMessage {
  botConfigId: string;
  platform: string;
  chatType: "single" | "group";
  chatId: string;
  userId: string;
  userName?: string;
  chatName?: string;
  text: string;
  raw?: unknown;
}

export type ChannelEntityKind = "user" | "group";

export interface ChannelNameResolveRequest {
  kind: ChannelEntityKind;
  id: string;
}

export type ChannelNameResolveStatus = "ok" | "permission_denied" | "unsupported" | "error";

export interface ChannelNameResolveResult {
  name?: string;
  status: ChannelNameResolveStatus;
  detail?: string;
}

export interface ReplyStreamHandle {
  update(content: string): Promise<void> | void;
  finish(content: string): Promise<void> | void;
  fail(errorMessage: string): Promise<void> | void;
}

export interface ChannelCallbacks {
  onStatusChange(status: Partial<BotRuntimeStatus>): void;
  onMessage(message: InboundMessage, reply: ReplyStreamHandle): Promise<void>;
}

export type OutboundChatType = "single" | "group";

export type OutboundMessageType = "markdown" | "text";

export interface OutboundMessageTarget {
  chatId: string;
  chatType?: OutboundChatType;
}

export interface OutboundMessage {
  type?: OutboundMessageType;
  content: string;
}

export interface SendMessageRequest {
  chatId: string;
  chatType?: OutboundChatType;
  type?: OutboundMessageType;
  content: string;
}

export interface SendMessageResult {
  botConfigId: string;
  platform: string;
  chatId: string;
  chatType?: OutboundChatType;
  type: OutboundMessageType;
  sentAt: string;
  raw?: unknown;
}

export interface ChannelConnection {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  sendMessage?(
    target: OutboundMessageTarget,
    message: OutboundMessage
  ): Promise<{ raw?: unknown } | void> | void;
  resolveEntityName?(request: ChannelNameResolveRequest): Promise<ChannelNameResolveResult>;
}

export interface ChannelQrGenerateResult {
  scode: string;
  authUrl: string;
  qrDataUrl: string;
}

export interface ChannelQrPollResult {
  status: "pending" | "scanned" | "confirmed" | "expired" | "error";
  credentials?: Record<string, string>;
  suggestedName?: string;
  message?: string;
}

export interface ChannelQrOnboarding {
  generate(): Promise<ChannelQrGenerateResult>;
  poll(scode: string): Promise<ChannelQrPollResult>;
}

export interface ChannelDescriptor {
  platform: string;
  displayName: string;
  credentialFields: ChannelCredentialField[];
  supportsQrOnboarding: boolean;
  supportsProactiveSend: boolean;
}

export interface ChannelAdapter {
  readonly platform: string;
  readonly displayName: string;
  readonly credentialFields: ChannelCredentialField[];
  readonly qrOnboarding?: ChannelQrOnboarding;
  readonly supportsProactiveSend?: boolean;
  validateCredentials(credentials: Record<string, string>): string | null;
  createConnection(bot: BotConfig, callbacks: ChannelCallbacks): ChannelConnection;
  resolveEntityName?(
    bot: BotConfig,
    request: ChannelNameResolveRequest
  ): Promise<ChannelNameResolveResult>;
}
