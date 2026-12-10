import os from "node:os";
import WebSocket from "ws";
import {
  DINGTALK_API_BASE_URL,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkFetchFn,
  type DingTalkGatewayOpenResponse,
  type DingTalkLogger,
  type DingTalkRobotCallbackPayload,
  type DingTalkStreamAckFrame,
  type DingTalkStreamDownFrame,
  type DingTalkWebSocketFactory,
  type DingTalkWebSocketLike,
} from "./types.js";

const WS_OPEN_STATE = 1;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_INITIAL_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;

export interface DingTalkStreamClientOptions {
  clientId: string;
  clientSecret: string;
  apiBaseUrl?: string;
  keepAliveIntervalMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  openTimeoutMs?: number;
  fetchFn?: DingTalkFetchFn;
  createWebSocket?: DingTalkWebSocketFactory;
  logger?: DingTalkLogger;
  onConnected?: () => void;
  onReconnecting?: (reason?: string) => void;
  onError?: (error: Error) => void;
  onRobotMessage: (
    payload: DingTalkRobotCallbackPayload,
    frame: DingTalkStreamDownFrame
  ) => void;
}

function getLocalIp(): string {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal) {
        return entry.address;
      }
    }
  }
  return "127.0.0.1";
}

function defaultWebSocketFactory(url: string): DingTalkWebSocketLike {
  return new WebSocket(url);
}

function createDefaultLogger(): DingTalkLogger {
  return {
    debug: () => {},
    info: () => {},
    warn: (msg, ...args) => console.warn(msg, ...args),
    error: (msg, ...args) => console.error(msg, ...args),
  };
}

export function buildStreamSocketUrl(endpoint: string, ticket: string): string {
  const url = new URL(endpoint);
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

export function formatStreamGatewayError(status: number, bodyText: string): string {
  let detail = bodyText.trim();
  try {
    const parsed = JSON.parse(bodyText) as {
      code?: unknown;
      message?: unknown;
      errmsg?: unknown;
      errcode?: unknown;
    };
    const parts = [
      typeof parsed.code === "string" ? parsed.code : undefined,
      typeof parsed.errcode === "number" ? `errcode=${parsed.errcode}` : undefined,
      typeof parsed.message === "string"
        ? parsed.message
        : typeof parsed.errmsg === "string"
          ? parsed.errmsg
          : undefined,
    ].filter(Boolean);
    if (parts.length > 0) {
      detail = parts.join(" ");
    }
  } catch {
    // keep raw text
  }
  return detail
    ? `钉钉 Stream 网关握手失败（HTTP ${status}）：${detail}`
    : `钉钉 Stream 网关握手失败（HTTP ${status}）`;
}

export class DingTalkStreamClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly apiBaseUrl: string;
  private readonly keepAliveIntervalMs: number;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly openTimeoutMs: number;
  private readonly fetchFn: DingTalkFetchFn;
  private readonly createWebSocket: DingTalkWebSocketFactory;
  private readonly logger: DingTalkLogger;
  private readonly onConnected?: () => void;
  private readonly onReconnecting?: (reason?: string) => void;
  private readonly onError?: (error: Error) => void;
  private readonly onRobotMessage: (
    payload: DingTalkRobotCallbackPayload,
    frame: DingTalkStreamDownFrame
  ) => void;

  private socket: DingTalkWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openAbortController: AbortController | null = null;
  private awaitingPong = false;
  private reconnectAttempt = 0;
  private connected = false;
  private stopped = true;

  constructor(options: DingTalkStreamClientOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.apiBaseUrl = (options.apiBaseUrl ?? DINGTALK_API_BASE_URL).replace(/\/+$/, "");
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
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
    this.onRobotMessage = options.onRobotMessage;
  }

  get isConnected(): boolean {
    return this.connected && !this.stopped && this.socket?.readyState === WS_OPEN_STATE;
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
    if (this.openAbortController) {
      this.openAbortController.abort();
      this.openAbortController = null;
    }
    this.teardownSocket(true);
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.awaitingPong = false;
  }

  private teardownSocket(forceTerminate: boolean): void {
    const active = this.socket;
    this.socket = null;
    this.connected = false;
    this.clearHeartbeat();

    if (!active) return;

    try {
      active.removeAllListeners?.();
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

  private async openGatewayConnection(): Promise<DingTalkGatewayOpenResponse> {
    const controller = new AbortController();
    this.openAbortController = controller;
    const timeout = setTimeout(() => controller.abort(), this.openTimeoutMs);

    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}/v1.0/gateway/connections/open`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          clientId: this.clientId,
          clientSecret: this.clientSecret,
          subscriptions: [
            {
              type: "CALLBACK",
              topic: DINGTALK_TOPIC_ROBOT,
            },
          ],
          ua: "pi-im-channel/dingtalk-stream",
          localIp: getLocalIp(),
        }),
        signal: controller.signal,
      });

      const bodyText = await response.text();
      if (!response.ok) {
        throw new Error(formatStreamGatewayError(response.status, bodyText));
      }

      let parsed: Partial<DingTalkGatewayOpenResponse>;
      try {
        parsed = JSON.parse(bodyText) as Partial<DingTalkGatewayOpenResponse>;
      } catch {
        throw new Error(`钉钉 Stream 网关返回了无效 JSON：${bodyText.slice(0, 200)}`);
      }

      if (!parsed.endpoint || !parsed.ticket) {
        throw new Error("钉钉 Stream 网关响应缺少 endpoint 或 ticket，请检查 Client ID / Secret");
      }

      return {
        endpoint: parsed.endpoint,
        ticket: parsed.ticket,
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

    let gateway: DingTalkGatewayOpenResponse;
    try {
      gateway = await this.openGatewayConnection();
    } catch (err) {
      if (this.stopped) return;
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.warn("DingTalk Stream gateway handshake failed:", error.message);
      this.onError?.(error);
      this.scheduleReconnect(error.message);
      return;
    }

    if (this.stopped) return;

    const wsUrl = buildStreamSocketUrl(gateway.endpoint, gateway.ticket);
    const ws = this.createWebSocket(wsUrl);
    this.socket = ws;

    ws.on("open", () => {
      if (this.stopped || this.socket !== ws) return;
      this.connected = true;
      this.reconnectAttempt = 0;
      this.startHeartbeat(ws);
      this.logger.info("DingTalk Stream connected");
      this.onConnected?.();
    });

    ws.on("pong", () => {
      if (this.stopped || this.socket !== ws) return;
      this.awaitingPong = false;
    });

    ws.on("message", (raw: unknown) => {
      if (this.stopped || this.socket !== ws) return;
      this.awaitingPong = false;
      this.handleRawMessage(ws, raw);
    });

    ws.on("error", (rawErr: unknown) => {
      if (this.stopped || this.socket !== ws) return;
      const error = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
      this.logger.warn("DingTalk Stream WebSocket error:", error.message);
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

  private startHeartbeat(ws: DingTalkWebSocketLike): void {
    this.clearHeartbeat();
    if (this.keepAliveIntervalMs <= 0) return;

    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || this.socket !== ws) {
        this.clearHeartbeat();
        return;
      }
      if (ws.readyState !== WS_OPEN_STATE) {
        return;
      }
      if (this.awaitingPong) {
        this.logger.warn("DingTalk Stream heartbeat timeout, reconnecting...");
        this.teardownSocket(true);
        this.scheduleReconnect("心跳超时，正在重连");
        return;
      }
      if (typeof ws.ping === "function") {
        this.awaitingPong = true;
        try {
          ws.ping();
        } catch {
          this.awaitingPong = false;
        }
      }
    }, this.keepAliveIntervalMs);
  }

  private scheduleReconnect(reason?: string, immediate = false): void {
    if (this.stopped) return;
    if (this.reconnectTimer !== null) return;

    const delayMs = immediate
      ? 100
      : Math.min(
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

  private sendAck(ws: DingTalkWebSocketLike, messageId: string, data: string): void {
    if (ws.readyState !== WS_OPEN_STATE) return;
    const ack: DingTalkStreamAckFrame = {
      code: 200,
      headers: {
        contentType: "application/json",
        messageId,
      },
      message: "OK",
      data,
    };
    try {
      ws.send(JSON.stringify(ack));
    } catch (err) {
      this.logger.warn("DingTalk Stream ACK send failed:", err);
    }
  }

  private handleRawMessage(ws: DingTalkWebSocketLike, raw: unknown): void {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString("utf8");
    } else if (Array.isArray(raw)) {
      text = Buffer.concat(raw as Buffer[]).toString("utf8");
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString("utf8");
    } else {
      return;
    }

    let frame: DingTalkStreamDownFrame;
    try {
      frame = JSON.parse(text) as DingTalkStreamDownFrame;
    } catch {
      this.logger.warn("Received invalid JSON frame from DingTalk Stream");
      return;
    }

    const messageId = frame.headers?.messageId;
    const topic = frame.headers?.topic;

    if (frame.type === "SYSTEM") {
      if (topic === "ping") {
        if (messageId) {
          this.sendAck(ws, messageId, frame.data ?? "");
        }
        return;
      }

      if (topic === "disconnect") {
        if (messageId) {
          this.sendAck(ws, messageId, frame.data ?? "");
        }
        this.logger.info("DingTalk Stream server requested disconnect, reconnecting...");
        this.teardownSocket(false);
        this.scheduleReconnect("钉钉服务端要求切换连接，正在重连", true);
        return;
      }

      if (messageId) {
        this.sendAck(ws, messageId, frame.data ?? "");
      }
      return;
    }

    if (frame.type === "CALLBACK" && topic === DINGTALK_TOPIC_ROBOT) {
      // Acknowledge immediately so DingTalk does not retry during long Agent runs
      if (messageId) {
        this.sendAck(ws, messageId, JSON.stringify({ response: null }));
      }

      let payload: DingTalkRobotCallbackPayload;
      try {
        payload =
          typeof frame.data === "string"
            ? (JSON.parse(frame.data) as DingTalkRobotCallbackPayload)
            : (frame.data as unknown as DingTalkRobotCallbackPayload);
      } catch {
        this.logger.warn("Failed to parse DingTalk robot callback payload");
        return;
      }

      if (payload && typeof payload === "object") {
        this.onRobotMessage(payload, frame);
      }
      return;
    }

    // Acknowledge unknown topics cleanly so gateway doesn't hang waiting
    if (messageId) {
      this.sendAck(ws, messageId, JSON.stringify({ response: null }));
    }
  }
}
