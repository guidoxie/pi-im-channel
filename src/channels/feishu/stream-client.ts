import WebSocket from "ws";
import { decodeFeishuFrame, encodeFeishuFrame } from "./protobuf.js";
import {
  FEISHU_API_BASE_URL,
  FEISHU_FRAME_METHOD_CONTROL,
  FEISHU_FRAME_METHOD_DATA,
  type FeishuEventEnvelope,
  type FeishuFetchFn,
  type FeishuLogger,
  type FeishuProtoFrame,
  type FeishuWebSocketFactory,
  type FeishuWebSocketLike,
  type FeishuWsClientConfig,
  type FeishuWsEndpointResponse,
} from "./types.js";

const WS_OPEN_STATE = 1;
const DEFAULT_PING_INTERVAL_MS = 120_000;
const DEFAULT_PING_TIMEOUT_MS = 30_000;
const DEFAULT_INITIAL_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;
const FRAGMENT_TTL_MS = 30_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export interface FeishuStreamClientOptions {
  appId: string;
  appSecret: string;
  apiBaseUrl?: string;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  openTimeoutMs?: number;
  fetchFn?: FeishuFetchFn;
  createWebSocket?: FeishuWebSocketFactory;
  logger?: FeishuLogger;
  onConnected?: () => void;
  onReconnecting?: (reason?: string) => void;
  onError?: (error: Error) => void;
  onEvent: (envelope: FeishuEventEnvelope, frame: FeishuProtoFrame) => void;
}

interface FragmentBucket {
  chunks: Array<Uint8Array | undefined>;
  received: number;
  expiresAt: number;
}

function defaultWebSocketFactory(url: string): FeishuWebSocketLike {
  return new WebSocket(url);
}

function createDefaultLogger(): FeishuLogger {
  return {
    debug: () => {},
    info: () => {},
    warn: (msg, ...args) => console.warn(msg, ...args),
    error: (msg, ...args) => console.error(msg, ...args),
  };
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) {
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    const buffers = raw.filter((item): item is Buffer => Buffer.isBuffer(item));
    if (buffers.length === 0) return null;
    const merged = Buffer.concat(buffers);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (typeof raw === "string") {
    return textEncoder.encode(raw);
  }
  return null;
}

export function extractFeishuServiceId(wsUrl: string): number {
  try {
    const url = new URL(wsUrl);
    const raw = url.searchParams.get("service_id");
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

export function formatFeishuEndpointError(status: number, bodyText: string): string {
  let detail = bodyText.trim();
  try {
    const parsed = JSON.parse(bodyText) as {
      code?: unknown;
      msg?: unknown;
      message?: unknown;
    };
    const parts = [
      typeof parsed.code === "number" ? `code=${parsed.code}` : undefined,
      typeof parsed.msg === "string"
        ? parsed.msg
        : typeof parsed.message === "string"
          ? parsed.message
          : undefined,
    ].filter(Boolean);
    if (parts.length > 0) {
      detail = parts.join(" ");
    }
  } catch {
    // keep raw text
  }
  return detail
    ? `飞书长连接网关握手失败（HTTP ${status}）：${detail}`
    : `飞书长连接网关握手失败（HTTP ${status}）`;
}

export class FeishuStreamClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBaseUrl: string;
  private readonly pingIntervalOverrideMs?: number;
  private readonly pingTimeoutMs: number;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly openTimeoutMs: number;
  private readonly fetchFn: FeishuFetchFn;
  private readonly createWebSocket: FeishuWebSocketFactory;
  private readonly logger: FeishuLogger;
  private readonly onConnected?: () => void;
  private readonly onReconnecting?: (reason?: string) => void;
  private readonly onError?: (error: Error) => void;
  private readonly onEvent: (envelope: FeishuEventEnvelope, frame: FeishuProtoFrame) => void;

  private socket: FeishuWebSocketLike | null = null;
  private serviceId = 0;
  private serverPingIntervalMs = DEFAULT_PING_INTERVAL_MS;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private pongWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openAbortController: AbortController | null = null;
  private reconnectAttempt = 0;
  private connected = false;
  private stopped = true;
  private readonly fragments = new Map<string, FragmentBucket>();

  constructor(options: FeishuStreamClientOptions) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.apiBaseUrl = (options.apiBaseUrl ?? FEISHU_API_BASE_URL).replace(/\/+$/, "");
    this.pingIntervalOverrideMs = options.pingIntervalMs;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.initialReconnectDelayMs =
      options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;
    this.openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
    this.logger = options.logger ?? createDefaultLogger();
    this.onConnected = options.onConnected;
    this.onReconnecting = options.onReconnecting;
    this.onError = options.onError;
    this.onEvent = options.onEvent;
  }

  get isConnected(): boolean {
    return this.connected && !this.stopped && this.socket?.readyState === WS_OPEN_STATE;
  }

  get currentPingIntervalMs(): number {
    return this.pingIntervalOverrideMs ?? this.serverPingIntervalMs;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.reconnectAttempt = 0;
    void this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    this.clearTimers();
    this.fragments.clear();
    if (this.openAbortController) {
      this.openAbortController.abort();
      this.openAbortController = null;
    }
    this.teardownSocket(true);
  }

  private clearHeartbeat(): void {
    if (this.pingTimer !== null) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearPongWatchdog();
  }

  private clearPongWatchdog(): void {
    if (this.pongWatchdogTimer !== null) {
      clearTimeout(this.pongWatchdogTimer);
      this.pongWatchdogTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private teardownSocket(forceTerminate: boolean): void {
    const active = this.socket;
    this.socket = null;
    this.connected = false;
    this.clearHeartbeat();

    if (!active) return;

    try {
      active.removeAllListeners?.();
      // Keep a noop error listener so async abort/reset errors from ws never crash the process
      active.on("error", () => {});
    } catch {
      // ignore
    }

    try {
      if (forceTerminate && typeof active.terminate === "function") {
        active.terminate();
      } else {
        active.close(1000, "client closing");
      }
    } catch {
      // ignore close errors
    }
  }

  private applyClientConfig(config?: FeishuWsClientConfig): void {
    if (!config || typeof config !== "object") return;
    if (typeof config.PingInterval === "number" && config.PingInterval > 0) {
      this.serverPingIntervalMs = config.PingInterval * 1000;
    }
  }

  private async fetchWsEndpoint(): Promise<{ url: string; config?: FeishuWsClientConfig }> {
    const controller = new AbortController();
    this.openAbortController = controller;
    const timeout = setTimeout(() => controller.abort(), this.openTimeoutMs);

    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}/callback/ws/endpoint`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          locale: "zh",
        },
        body: JSON.stringify({
          AppID: this.appId,
          AppSecret: this.appSecret,
        }),
        signal: controller.signal,
      });

      const bodyText = await response.text();
      if (!response.ok) {
        throw new Error(formatFeishuEndpointError(response.status, bodyText));
      }

      let parsed: FeishuWsEndpointResponse;
      try {
        parsed = JSON.parse(bodyText) as FeishuWsEndpointResponse;
      } catch {
        throw new Error(`飞书长连接网关返回了无效 JSON：${bodyText.slice(0, 200)}`);
      }

      if (typeof parsed.code === "number" && parsed.code !== 0) {
        const msg = parsed.msg || `code=${parsed.code}`;
        throw new Error(`飞书长连接鉴权失败（code=${parsed.code}）：${msg}`);
      }

      const url = parsed.data?.URL?.trim();
      if (!url) {
        throw new Error("飞书长连接网关响应缺少有效 URL，请检查 App ID / App Secret 及长连接配置");
      }

      return {
        url,
        config: parsed.data?.ClientConfig,
      };
    } finally {
      clearTimeout(timeout);
      if (this.openAbortController === controller) {
        this.openAbortController = null;
      }
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;

    this.teardownSocket(true);

    let endpoint: { url: string; config?: FeishuWsClientConfig };
    try {
      endpoint = await this.fetchWsEndpoint();
    } catch (err) {
      if (this.stopped) return;
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.warn("Feishu WS endpoint handshake failed:", error.message);
      this.onError?.(error);
      this.scheduleReconnect(error.message);
      return;
    }

    if (this.stopped) return;

    this.applyClientConfig(endpoint.config);
    this.serviceId = extractFeishuServiceId(endpoint.url);

    const ws = this.createWebSocket(endpoint.url);
    this.socket = ws;

    ws.on("open", () => {
      if (this.stopped || this.socket !== ws) return;
      this.connected = true;
      this.reconnectAttempt = 0;
      this.scheduleNextPing(ws);
      this.logger.info("Feishu WebSocket long connection established");
      this.onConnected?.();
    });

    ws.on("message", (raw: unknown) => {
      if (this.stopped || this.socket !== ws) return;
      this.clearPongWatchdog();
      this.handleRawMessage(ws, raw);
    });

    ws.on("error", (rawErr: unknown) => {
      if (this.stopped || this.socket !== ws) return;
      const error = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
      this.logger.warn("Feishu WebSocket error:", error.message);
      this.onError?.(error);
    });

    ws.on("close", (code: unknown, reasonBuf: unknown) => {
      if (this.stopped || this.socket !== ws) return;
      const reasonText =
        typeof reasonBuf === "string"
          ? reasonBuf
          : Buffer.isBuffer(reasonBuf)
            ? reasonBuf.toString("utf8")
            : "";
      const summary = reasonText
        ? `连接已断开（code=${String(code ?? "")} ${reasonText}），正在重连`
        : `连接已断开（code=${String(code ?? "")}），正在重连`;
      this.teardownSocket(false);
      this.scheduleReconnect(summary);
    });
  }

  private scheduleNextPing(ws: FeishuWebSocketLike): void {
    this.clearHeartbeat();
    const intervalMs = this.currentPingIntervalMs;
    if (intervalMs <= 0) return;

    this.pingTimer = setTimeout(() => {
      this.pingTimer = null;
      if (this.stopped || this.socket !== ws) return;
      if (ws.readyState === WS_OPEN_STATE) {
        this.sendPingFrame(ws);
        this.armPongWatchdog(ws);
      }
      this.scheduleNextPing(ws);
    }, intervalMs);
  }

  private sendPingFrame(ws: FeishuWebSocketLike): void {
    const pingBytes = encodeFeishuFrame({
      SeqID: 0n,
      LogID: 0n,
      service: this.serviceId,
      method: FEISHU_FRAME_METHOD_CONTROL,
      headers: [{ key: "type", value: "ping" }],
    });
    try {
      ws.send(pingBytes);
    } catch (err) {
      this.logger.warn("Feishu WS ping send failed:", err);
    }
  }

  private armPongWatchdog(ws: FeishuWebSocketLike): void {
    this.clearPongWatchdog();
    if (this.pingTimeoutMs <= 0) return;

    this.pongWatchdogTimer = setTimeout(() => {
      this.pongWatchdogTimer = null;
      if (this.stopped || this.socket !== ws) return;
      this.logger.warn("Feishu WS heartbeat timeout, reconnecting...");
      this.teardownSocket(true);
      this.scheduleReconnect("心跳超时，正在重连");
    }, this.pingTimeoutMs);
  }

  private scheduleReconnect(reason?: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer !== null) return;

    const delayMs = Math.min(
      this.maxReconnectDelayMs,
      this.initialReconnectDelayMs * 2 ** Math.min(this.reconnectAttempt, 6)
    );
    this.reconnectAttempt += 1;

    this.onReconnecting?.(reason);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      void this.connectOnce();
    }, delayMs);
  }

  private mergeFragments(
    messageId: string | undefined,
    sum: number,
    seq: number,
    chunk: Uint8Array
  ): Uint8Array | null {
    if (!Number.isFinite(sum) || sum <= 1 || !messageId) {
      return chunk;
    }
    if (!Number.isFinite(seq) || seq < 0 || seq >= sum) {
      this.logger.warn(`Invalid Feishu frame fragment index seq=${seq}, sum=${sum}`);
      return null;
    }

    const now = Date.now();
    for (const [key, entry] of this.fragments.entries()) {
      if (entry.expiresAt <= now) {
        this.fragments.delete(key);
      }
    }

    let bucket = this.fragments.get(messageId);
    if (!bucket || bucket.chunks.length !== sum) {
      bucket = {
        chunks: new Array<Uint8Array | undefined>(sum),
        received: 0,
        expiresAt: now + FRAGMENT_TTL_MS,
      };
      this.fragments.set(messageId, bucket);
    }

    if (bucket.chunks[seq] === undefined) {
      bucket.received += 1;
    }
    bucket.chunks[seq] = chunk;
    bucket.expiresAt = now + FRAGMENT_TTL_MS;

    if (bucket.received < sum) {
      return null;
    }

    this.fragments.delete(messageId);
    const totalLength = bucket.chunks.reduce((acc, part) => acc + (part?.byteLength ?? 0), 0);
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of bucket.chunks) {
      if (part) {
        merged.set(part, offset);
        offset += part.byteLength;
      }
    }
    return merged;
  }

  private sendAckFrame(ws: FeishuWebSocketLike, frame: FeishuProtoFrame, elapsedMs: number): void {
    if (ws.readyState !== WS_OPEN_STATE) return;
    const ackBytes = encodeFeishuFrame({
      SeqID: frame.SeqID,
      LogID: frame.LogID,
      service: frame.service,
      method: frame.method,
      headers: [
        ...frame.headers,
        { key: "biz_rt", value: String(Math.max(0, Math.round(elapsedMs))) },
      ],
      payloadEncoding: frame.payloadEncoding,
      payloadType: frame.payloadType,
      LogIDNew: frame.LogIDNew,
      payload: textEncoder.encode(JSON.stringify({ code: 200 })),
    });
    try {
      ws.send(ackBytes);
    } catch (err) {
      this.logger.warn("Feishu WS ACK send failed:", err);
    }
  }

  private handleRawMessage(ws: FeishuWebSocketLike, raw: unknown): void {
    const bytes = toUint8Array(raw);
    if (!bytes || bytes.byteLength === 0) return;

    let frame: FeishuProtoFrame;
    try {
      frame = decodeFeishuFrame(bytes);
    } catch (err) {
      this.logger.warn("Failed to decode Feishu protobuf frame:", err);
      return;
    }

    const headerMap = new Map<string, string>();
    for (const h of frame.headers) {
      headerMap.set(h.key, h.value);
    }
    const frameType = headerMap.get("type") ?? "";

    if (frame.method === FEISHU_FRAME_METHOD_CONTROL) {
      if (frameType === "pong" && frame.payload && frame.payload.byteLength > 0) {
        try {
          const parsed = JSON.parse(textDecoder.decode(frame.payload)) as FeishuWsClientConfig;
          this.applyClientConfig(parsed);
        } catch {
          this.logger.warn("Received invalid JSON in Feishu pong payload");
        }
      }
      return;
    }

    if (frame.method !== FEISHU_FRAME_METHOD_DATA) {
      return;
    }

    const startMs = Date.now();
    const messageId = headerMap.get("message_id");
    const sum = Number.parseInt(headerMap.get("sum") ?? "1", 10);
    const seq = Number.parseInt(headerMap.get("seq") ?? "0", 10);
    const mergedPayload = this.mergeFragments(
      messageId,
      sum,
      seq,
      frame.payload ?? new Uint8Array(0)
    );

    // Wait until all chunks of a multi-part frame have arrived
    if (!mergedPayload) {
      return;
    }

    // Acknowledge immediately so Feishu never retries during slow Agent runs
    this.sendAckFrame(ws, frame, Date.now() - startMs);

    if (frameType !== "event") {
      return;
    }

    let envelope: FeishuEventEnvelope;
    try {
      envelope = JSON.parse(textDecoder.decode(mergedPayload)) as FeishuEventEnvelope;
    } catch {
      this.logger.warn("Failed to parse Feishu event JSON payload");
      return;
    }

    if (envelope && typeof envelope === "object") {
      this.onEvent(envelope, frame);
    }
  }
}
