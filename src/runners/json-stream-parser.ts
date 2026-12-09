import { StringDecoder } from "node:string_decoder";

export interface JsonStreamParserCallbacks {
  onTextDelta?: (delta: string, accumulated: string) => void;
  onToolStart?: (toolName: string, args: unknown) => void;
  onToolEnd?: (toolName: string, isError: boolean) => void;
  onEvent?: (event: Record<string, unknown>) => void;
}

export interface JsonStreamParseState {
  sessionId?: string;
  text: string;
  toolsUsed: string[];
  stopReason?: string;
  errorMessage?: string;
  settled: boolean;
  aborted: boolean;
  parseErrors: number;
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("");
}

/**
 * Strict LF-only JSONL stream parser for `pi --mode json`.
 *
 * Intentionally avoids Node.js `readline`, which splits on Unicode line/paragraph
 * separators (U+2028 / U+2029) that are valid inside JSON string values.
 */
export class JsonStreamParser {
  private readonly callbacks: JsonStreamParserCallbacks;
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  private sessionId?: string;
  private currentTextBlocks = new Map<number, string>();
  private lastCompletedAssistantText = "";
  private toolsUsed: string[] = [];
  private stopReason?: string;
  private errorMessage?: string;
  private settled = false;
  private aborted = false;
  private parseErrors = 0;

  constructor(callbacks: JsonStreamParserCallbacks = {}) {
    this.callbacks = callbacks;
  }

  push(chunk: Buffer | string): void {
    const str = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (!str) return;
    this.buffer += str;
    this.drainCompleteLines();
  }

  flush(): void {
    const trailing = this.decoder.end();
    if (trailing) {
      this.buffer += trailing;
    }
    this.drainCompleteLines();
    if (this.buffer.length > 0) {
      const line = this.stripTrailingCr(this.buffer);
      this.buffer = "";
      if (line.trim().length > 0) {
        this.processLine(line);
      }
    }
  }

  getState(): JsonStreamParseState {
    const currentStreamed = this.joinCurrentTextBlocks();
    const text =
      currentStreamed.length > 0 ? currentStreamed : this.lastCompletedAssistantText;

    return {
      sessionId: this.sessionId,
      text,
      toolsUsed: [...this.toolsUsed],
      stopReason: this.stopReason,
      errorMessage: this.errorMessage,
      settled: this.settled,
      aborted: this.aborted,
      parseErrors: this.parseErrors,
    };
  }

  private drainCompleteLines(): void {
    let lfIndex = this.buffer.indexOf("\n");
    while (lfIndex !== -1) {
      const rawLine = this.buffer.slice(0, lfIndex);
      this.buffer = this.buffer.slice(lfIndex + 1);
      const line = this.stripTrailingCr(rawLine);
      if (line.trim().length > 0) {
        this.processLine(line);
      }
      lfIndex = this.buffer.indexOf("\n");
    }
  }

  private stripTrailingCr(line: string): string {
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  }

  private joinCurrentTextBlocks(): string {
    if (this.currentTextBlocks.size === 0) return "";
    const indices = Array.from(this.currentTextBlocks.keys()).sort((a, b) => a - b);
    return indices.map((idx) => this.currentTextBlocks.get(idx) ?? "").join("");
  }

  private processLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.parseErrors += 1;
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const event = parsed as Record<string, unknown>;
    this.callbacks.onEvent?.(event);

    const type = event.type;
    if (typeof type !== "string") return;

    switch (type) {
      case "session": {
        if (typeof event.id === "string") {
          this.sessionId = event.id;
        }
        break;
      }

      case "message_start": {
        const msg = event.message as Record<string, unknown> | undefined;
        if (msg?.role === "assistant") {
          this.currentTextBlocks.clear();
        }
        break;
      }

      case "message_update": {
        const inner = event.assistantMessageEvent as Record<string, unknown> | undefined;
        if (!inner || typeof inner.type !== "string") break;

        if (inner.type === "text_start") {
          const idx = typeof inner.contentIndex === "number" ? inner.contentIndex : 0;
          if (!this.currentTextBlocks.has(idx)) {
            this.currentTextBlocks.set(idx, "");
          }
        } else if (inner.type === "text_delta") {
          const idx = typeof inner.contentIndex === "number" ? inner.contentIndex : 0;
          const delta = typeof inner.delta === "string" ? inner.delta : "";
          if (delta) {
            const prev = this.currentTextBlocks.get(idx) ?? "";
            this.currentTextBlocks.set(idx, prev + delta);
            this.callbacks.onTextDelta?.(delta, this.joinCurrentTextBlocks());
          }
        } else if (inner.type === "text_end") {
          const idx = typeof inner.contentIndex === "number" ? inner.contentIndex : 0;
          if (typeof inner.content === "string") {
            const prev = this.currentTextBlocks.get(idx) ?? "";
            this.currentTextBlocks.set(idx, inner.content);
            if (inner.content !== prev) {
              this.callbacks.onTextDelta?.("", this.joinCurrentTextBlocks());
            }
          }
        } else if (inner.type === "error") {
          const errObj = inner.error as Record<string, unknown> | undefined;
          const reason = typeof inner.reason === "string" ? inner.reason : "error";
          this.stopReason = reason;
          const msg =
            (typeof errObj?.errorMessage === "string" && errObj.errorMessage) ||
            (typeof errObj?.message === "string" && errObj.message) ||
            (typeof inner.error === "string" ? inner.error : undefined);
          if (msg) {
            this.errorMessage = msg;
          }
        }
        break;
      }

      case "message_end": {
        const msg = event.message as Record<string, unknown> | undefined;
        if (!msg || msg.role !== "assistant") break;

        const extracted = extractTextFromMessageContent(msg.content);
        if (extracted.length > 0) {
          this.lastCompletedAssistantText = extracted;
          this.currentTextBlocks.clear();
          this.currentTextBlocks.set(0, extracted);
        }

        if (typeof msg.stopReason === "string" && msg.stopReason) {
          this.stopReason = msg.stopReason;
        }
        if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
          this.errorMessage = msg.errorMessage.trim();
        }
        break;
      }

      case "tool_execution_start": {
        const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
        this.toolsUsed.push(toolName);
        this.callbacks.onToolStart?.(toolName, event.args);
        break;
      }

      case "tool_execution_end": {
        const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
        const isError = Boolean(event.isError);
        this.callbacks.onToolEnd?.(toolName, isError);
        break;
      }

      case "auto_retry_end": {
        if (event.success === false && typeof event.finalError === "string") {
          this.errorMessage = event.finalError;
        }
        break;
      }

      case "agent_settled": {
        this.settled = true;
        this.aborted = Boolean(event.aborted);
        break;
      }

      default:
        break;
    }
  }
}
