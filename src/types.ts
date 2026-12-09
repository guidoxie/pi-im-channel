export type PermissionProfile = "readonly" | "scripts" | "workspace_rw";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface BotConfig {
  id: string;
  name: string;
  platform: string;
  credentials: Record<string, string>;
  workspaceDir: string;
  permissionProfile: PermissionProfile;
  model?: string;
  thinking?: ThinkingLevel;
  sessionIdleMinutes: number;
  welcomeMessage: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type BotConfigInput = Omit<BotConfig, "id" | "createdAt" | "updatedAt"> & {
  id?: string;
};

export type BotRuntimeState = "stopped" | "connecting" | "connected" | "reconnecting" | "error";

export interface BotRuntimeStatus {
  state: BotRuntimeState;
  lastError?: string;
  connectedAt?: string;
  activeTasks: number;
  queuedTasks: number;
}

export interface WorkspaceInspectResult {
  exists: boolean;
  isDirectory: boolean;
  resolvedPath: string;
  hasAgentsMd: boolean;
  hasClaudeMd: boolean;
  isGitRepo: boolean;
  markdownFileCount: number;
  scripts: string[];
}

export type RunLogSource = "im" | "debug";
export type RunLogChatType = "single" | "group" | "debug";
export type RunLogStatus = "ok" | "error" | "reset";

export interface RunLogEntry {
  id: string;
  botConfigId: string;
  platform: string;
  source: RunLogSource;
  chatType: RunLogChatType;
  chatId: string;
  userId: string;
  sessionId: string;
  prompt: string;
  reply: string;
  toolsUsed: string[];
  durationMs: number;
  status: RunLogStatus;
  error?: string;
  createdAt: string;
}

export interface RunLogQueryOptions {
  botConfigId?: string;
  chatType?: RunLogChatType;
  chatId?: string;
  userId?: string;
  status?: RunLogStatus;
  keyword?: string;
  limit?: number;
}

export interface RunLogGroupFacet {
  chatId: string;
  botConfigIds: string[];
  count: number;
  errorCount: number;
  users: string[];
  lastAt: string;
  lastPrompt: string;
}

export interface RunLogUserFacet {
  userId: string;
  botConfigIds: string[];
  count: number;
  singleCount: number;
  groupCount: number;
  errorCount: number;
  lastAt: string;
  lastPrompt: string;
}

export interface RunLogDebugFacet {
  chatId: string;
  botConfigIds: string[];
  count: number;
  errorCount: number;
  lastAt: string;
  lastPrompt: string;
}

export interface RunLogFacets {
  counts: {
    all: number;
    group: number;
    single: number;
    debug: number;
    error: number;
  };
  groups: RunLogGroupFacet[];
  users: RunLogUserFacet[];
  debugChats: RunLogDebugFacet[];
}

export interface BotRunLogSummary {
  total: number;
  groupCount: number;
  singleCount: number;
  debugCount: number;
  distinctGroups: number;
  distinctUsers: number;
  errorCount: number;
  lastActiveAt?: string;
}

export interface ConversationSessionSummary {
  sessionId: string;
  generation?: number;
  title: string;
  turnCount: number;
  errorCount: number;
  hasReset: boolean;
  startedAt: string;
  lastAt: string;
}

export interface ConversationPeerSummary {
  key: string;
  chatType: RunLogChatType;
  chatId: string;
  displayName: string;
  participants: string[];
  turnCount: number;
  errorCount: number;
  lastAt: string;
  lastPreview: string;
  sessions: ConversationSessionSummary[];
}

export interface BotConversationsTree {
  botConfigId: string;
  counts: {
    all: number;
    group: number;
    single: number;
    debug: number;
  };
  conversations: ConversationPeerSummary[];
}

export interface PersistedSessionRecord {
  botConfigId: string;
  chatId: string;
  generation: number;
  sessionId: string;
  lastActiveAt: number;
}

export function createInitialRuntimeStatus(): BotRuntimeStatus {
  return {
    state: "stopped",
    activeTasks: 0,
    queuedTasks: 0,
  };
}
