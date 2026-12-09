import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BotConfig,
  BotConfigInput,
  PermissionProfile,
  PersistedSessionRecord,
  RunLogEntry,
  WorkspaceInspectResult,
} from "../types.js";

const ALLOWED_SCRIPT_EXTENSIONS = new Set([".py", ".js", ".mjs", ".sh"]);
const SKIP_SCAN_DIRS = new Set(["node_modules", ".git", "dist", ".next", ".venv", "__pycache__"]);
const MAX_SCAN_ENTRIES = 5000;

export function resolveDefaultDataDir(overrideDir?: string): string {
  const configured = overrideDir ?? process.env.IM_CHANNEL_DATA_DIR;
  if (configured && configured.trim()) {
    return path.resolve(configured.trim());
  }
  return path.resolve(process.cwd(), "data");
}

function sanitizeFileSegment(segment: string): string {
  const cleaned = segment.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "default";
}

function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === "readonly" || value === "scripts" || value === "workspace_rw";
}

function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

export function inspectWorkspaceDir(dirPath: string): WorkspaceInspectResult {
  const trimmed = dirPath.trim();
  const resolvedPath = trimmed ? path.resolve(trimmed) : "";

  const empty: WorkspaceInspectResult = {
    exists: false,
    isDirectory: false,
    resolvedPath,
    hasAgentsMd: false,
    hasClaudeMd: false,
    isGitRepo: false,
    markdownFileCount: 0,
    scripts: [],
  };

  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    return empty;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return empty;
  }

  if (!stat.isDirectory()) {
    return {
      ...empty,
      exists: true,
      isDirectory: false,
    };
  }

  const hasAgentsMd = fs.existsSync(path.join(resolvedPath, "AGENTS.md"));
  const hasClaudeMd = fs.existsSync(path.join(resolvedPath, "CLAUDE.md"));
  const isGitRepo = fs.existsSync(path.join(resolvedPath, ".git"));

  let markdownFileCount = 0;
  let scannedEntries = 0;

  const scanDir = (currentDir: string, depth: number): void => {
    if (depth > 8 || scannedEntries >= MAX_SCAN_ENTRIES) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (scannedEntries >= MAX_SCAN_ENTRIES) {
        return;
      }
      scannedEntries += 1;

      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) {
          continue;
        }
        scanDir(path.join(currentDir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        markdownFileCount += 1;
      }
    }
  };

  scanDir(resolvedPath, 0);

  const scripts: string[] = [];
  const scriptsDir = path.join(resolvedPath, "scripts");
  if (fs.existsSync(scriptsDir)) {
    try {
      const scriptsStat = fs.statSync(scriptsDir);
      if (scriptsStat.isDirectory()) {
        const entries = fs.readdirSync(scriptsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const ext = path.extname(entry.name).toLowerCase();
          if (ALLOWED_SCRIPT_EXTENSIONS.has(ext)) {
            scripts.push(entry.name);
          }
        }
        scripts.sort();
      }
    } catch {
      // ignore unreadable scripts directory
    }
  }

  return {
    exists: true,
    isDirectory: true,
    resolvedPath,
    hasAgentsMd,
    hasClaudeMd,
    isGitRepo,
    markdownFileCount,
    scripts,
  };
}

export class DataStore {
  readonly dataDir: string;
  private readonly botsFile: string;
  private readonly sessionsStateFile: string;
  private readonly logsDir: string;
  private readonly sessionsDir: string;

  constructor(dataDir?: string) {
    this.dataDir = resolveDefaultDataDir(dataDir);
    this.botsFile = path.join(this.dataDir, "bots.json");
    this.sessionsStateFile = path.join(this.dataDir, "sessions-state.json");
    this.logsDir = path.join(this.dataDir, "logs");
    this.sessionsDir = path.join(this.dataDir, "sessions");
    this.ensureDirs();
  }

  ensureDirs(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.logsDir, { recursive: true });
    fs.mkdirSync(this.sessionsDir, { recursive: true });
  }

  getBotSessionDir(botConfigId: string): string {
    const dir = path.join(this.sessionsDir, sanitizeFileSegment(botConfigId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  listBots(): BotConfig[] {
    if (!fs.existsSync(this.botsFile)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(this.botsFile, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.map((item) => this.normalizeBot(item));
    } catch {
      return [];
    }
  }

  getBot(id: string): BotConfig | undefined {
    return this.listBots().find((bot) => bot.id === id);
  }

  createBot(input: BotConfigInput): BotConfig {
    const bots = this.listBots();
    const now = new Date().toISOString();
    const id = input.id?.trim() || `bot_${crypto.randomBytes(6).toString("hex")}`;

    if (bots.some((b) => b.id === id)) {
      throw new Error(`Bot with id "${id}" already exists`);
    }

    const bot: BotConfig = {
      id,
      name: input.name.trim(),
      platform: input.platform.trim(),
      credentials: { ...input.credentials },
      workspaceDir: path.resolve(input.workspaceDir.trim()),
      permissionProfile: isPermissionProfile(input.permissionProfile)
        ? input.permissionProfile
        : "readonly",
      model: input.model?.trim() || undefined,
      thinking: input.thinking || undefined,
      sessionIdleMinutes:
        typeof input.sessionIdleMinutes === "number" && input.sessionIdleMinutes > 0
          ? Math.floor(input.sessionIdleMinutes)
          : 30,
      welcomeMessage: input.welcomeMessage ?? "",
      enabled: Boolean(input.enabled),
      createdAt: now,
      updatedAt: now,
    };

    bots.push(bot);
    this.saveBots(bots);
    return bot;
  }

  updateBot(
    id: string,
    patch: Partial<Omit<BotConfig, "id" | "createdAt" | "updatedAt">>
  ): BotConfig {
    const bots = this.listBots();
    const index = bots.findIndex((b) => b.id === id);
    if (index === -1) {
      throw new Error(`Bot "${id}" not found`);
    }

    const existing = bots[index];
    const updated: BotConfig = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() : existing.name,
      platform: patch.platform !== undefined ? patch.platform.trim() : existing.platform,
      credentials:
        patch.credentials !== undefined ? { ...patch.credentials } : { ...existing.credentials },
      workspaceDir:
        patch.workspaceDir !== undefined
          ? path.resolve(patch.workspaceDir.trim())
          : existing.workspaceDir,
      permissionProfile:
        patch.permissionProfile !== undefined && isPermissionProfile(patch.permissionProfile)
          ? patch.permissionProfile
          : existing.permissionProfile,
      model:
        patch.model !== undefined
          ? patch.model.trim() || undefined
          : existing.model,
      thinking: patch.thinking !== undefined ? patch.thinking || undefined : existing.thinking,
      sessionIdleMinutes:
        patch.sessionIdleMinutes !== undefined && patch.sessionIdleMinutes > 0
          ? Math.floor(patch.sessionIdleMinutes)
          : existing.sessionIdleMinutes,
      welcomeMessage:
        patch.welcomeMessage !== undefined ? patch.welcomeMessage : existing.welcomeMessage,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
      updatedAt: new Date().toISOString(),
    };

    bots[index] = updated;
    this.saveBots(bots);
    return updated;
  }

  deleteBot(id: string): boolean {
    const bots = this.listBots();
    const next = bots.filter((b) => b.id !== id);
    if (next.length === bots.length) {
      return false;
    }
    this.saveBots(next);
    return true;
  }

  private saveBots(bots: BotConfig[]): void {
    atomicWriteFileSync(this.botsFile, JSON.stringify(bots, null, 2) + "\n");
  }

  private normalizeBot(raw: Record<string, unknown>): BotConfig {
    const now = new Date().toISOString();
    const credentials: Record<string, string> = {};
    if (raw.credentials && typeof raw.credentials === "object") {
      for (const [k, v] of Object.entries(raw.credentials as Record<string, unknown>)) {
        if (typeof v === "string") {
          credentials[k] = v;
        }
      }
    }
    return {
      id: String(raw.id ?? ""),
      name: String(raw.name ?? ""),
      platform: String(raw.platform ?? ""),
      credentials,
      workspaceDir: String(raw.workspaceDir ?? ""),
      permissionProfile: isPermissionProfile(raw.permissionProfile)
        ? raw.permissionProfile
        : "readonly",
      model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined,
      thinking:
        typeof raw.thinking === "string" && raw.thinking.trim()
          ? (raw.thinking.trim() as BotConfig["thinking"])
          : undefined,
      sessionIdleMinutes:
        typeof raw.sessionIdleMinutes === "number" && raw.sessionIdleMinutes > 0
          ? Math.floor(raw.sessionIdleMinutes)
          : 30,
      welcomeMessage: typeof raw.welcomeMessage === "string" ? raw.welcomeMessage : "",
      enabled: Boolean(raw.enabled),
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
    };
  }

  loadSessionsState(): Record<string, PersistedSessionRecord> {
    if (!fs.existsSync(this.sessionsStateFile)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(this.sessionsStateFile, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      return parsed as Record<string, PersistedSessionRecord>;
    } catch {
      return {};
    }
  }

  saveSessionsState(state: Record<string, PersistedSessionRecord>): void {
    atomicWriteFileSync(this.sessionsStateFile, JSON.stringify(state, null, 2) + "\n");
  }

  appendRunLog(entry: RunLogEntry): void {
    this.ensureDirs();
    const logPath = path.join(this.logsDir, `${sanitizeFileSegment(entry.botConfigId)}.jsonl`);
    fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
  }

  listRunLogs(options?: { botConfigId?: string; limit?: number }): RunLogEntry[] {
    const limit = options?.limit && options.limit > 0 ? options.limit : 100;
    this.ensureDirs();

    let files: string[] = [];
    if (options?.botConfigId) {
      const singleFile = path.join(
        this.logsDir,
        `${sanitizeFileSegment(options.botConfigId)}.jsonl`
      );
      if (fs.existsSync(singleFile)) {
        files = [singleFile];
      }
    } else {
      try {
        files = fs
          .readdirSync(this.logsDir)
          .filter((name) => name.endsWith(".jsonl"))
          .map((name) => path.join(this.logsDir, name));
      } catch {
        files = [];
      }
    }

    const entries: RunLogEntry[] = [];
    for (const filePath of files) {
      let content: string;
      try {
        content = fs.readFileSync(filePath, "utf8");
      } catch {
        continue;
      }
      const lines = content.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as RunLogEntry;
          entries.push(parsed);
        } catch {
          // ignore malformed line
        }
      }
    }

    entries.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    return entries.slice(0, limit);
  }

  inspectWorkspaceDir(dirPath: string): WorkspaceInspectResult {
    return inspectWorkspaceDir(dirPath);
  }
}
