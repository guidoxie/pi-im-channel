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

export interface WorkspaceSessionSummary {
  sessionId: string;
  /** Session title (custom session_info name, or truncated first user message) */
  title: string;
  /** Number of user turns in this session */
  turnCount: number;
  /** Creation timestamp (epoch ms) */
  createdAt: number;
  /** Last activity timestamp (epoch ms) */
  updatedAt: number;
  /** Truncated last user message preview */
  lastUserMessage?: string;
  /** Truncated last assistant reply preview */
  lastAssistantMessage?: string;
}

export interface AgentRunner {
  readonly name: string;
  checkHealth?(): Promise<AgentRunnerHealth>;
  listSessions?(
    sessionDir: string
  ): Promise<WorkspaceSessionSummary[]> | WorkspaceSessionSummary[];
  run(req: AgentRunRequest): Promise<AgentRunResult>;
}
