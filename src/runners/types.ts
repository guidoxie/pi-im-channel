import type { BotConfig } from "../types.js";

export interface AgentRunRequest {
  bot: BotConfig;
  sessionId: string;
  sessionDir: string;
  prompt: string;
  appendSystemPrompt?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string, accumulated: string) => void;
  onToolStart?: (toolName: string, args: unknown) => void;
  onToolEnd?: (toolName: string, isError: boolean) => void;
}

export interface AgentRunResult {
  text: string;
  toolsUsed: string[];
  durationMs: number;
  stopReason?: string;
}

export interface AgentRunnerHealth {
  ok: boolean;
  detail: string;
}

export interface AgentRunner {
  readonly name: string;
  checkHealth?(): Promise<AgentRunnerHealth>;
  run(req: AgentRunRequest): Promise<AgentRunResult>;
}
