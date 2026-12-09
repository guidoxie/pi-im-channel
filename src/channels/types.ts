import type { BotConfig, BotRuntimeStatus } from "../types.js";

export interface ChannelCredentialField {
  key: string;
  label: string;
  type: "text" | "password";
  required: boolean;
  placeholder?: string;
}

export interface InboundMessage {
  botConfigId: string;
  platform: string;
  chatType: "single" | "group";
  chatId: string;
  userId: string;
  text: string;
  raw?: unknown;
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

export interface ChannelConnection {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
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
}

export interface ChannelAdapter {
  readonly platform: string;
  readonly displayName: string;
  readonly credentialFields: ChannelCredentialField[];
  readonly qrOnboarding?: ChannelQrOnboarding;
  validateCredentials(credentials: Record<string, string>): string | null;
  createConnection(bot: BotConfig, callbacks: ChannelCallbacks): ChannelConnection;
}
