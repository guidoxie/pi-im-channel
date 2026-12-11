import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BotConfig,
  BotConfigInput,
  BotConversationsTree,
  BotRunLogSummary,
  ConversationPeerSummary,
  ConversationSessionSummary,
  EntityNameRecord,
  NameEntityKind,
  PermissionProfile,
  PersistedSessionRecord,
  RunLogChatType,
  RunLogEntry,
  RunLogFacets,
  RunLogQueryOptions,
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

export function canonicalizeWorkspaceDir(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir.trim());
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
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
  private readonly entityNamesFile: string;
  private readonly logsDir: string;
  private entityNamesCache: Map<string, EntityNameRecord> | null = null;

  constructor(dataDir?: string) {
    this.dataDir = resolveDefaultDataDir(dataDir);
    this.botsFile = path.join(this.dataDir, "bots.json");
    this.sessionsStateFile = path.join(this.dataDir, "sessions-state.json");
    this.entityNamesFile = path.join(this.dataDir, "entity-names.json");
    this.logsDir = path.join(this.dataDir, "logs");
    this.ensureDirs();
  }

  ensureDirs(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.logsDir, { recursive: true });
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
    this.deleteBotEntityNames(id);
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

  // ---- Entity Names (Users & Groups Cache + Manual Aliases) ----

  private makeEntityNameKey(botConfigId: string, kind: NameEntityKind, id: string): string {
    return `${botConfigId}::${kind}::${id}`;
  }

  private loadEntityNamesMap(): Map<string, EntityNameRecord> {
    if (this.entityNamesCache) {
      return this.entityNamesCache;
    }
    const map = new Map<string, EntityNameRecord>();
    if (fs.existsSync(this.entityNamesFile)) {
      try {
        const raw = fs.readFileSync(this.entityNamesFile, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Partial<EntityNameRecord>;
            if (
              typeof rec.botConfigId !== "string" ||
              !rec.botConfigId.trim() ||
              (rec.kind !== "user" && rec.kind !== "group") ||
              typeof rec.id !== "string" ||
              !rec.id.trim()
            ) {
              continue;
            }
            const normalized: EntityNameRecord = {
              botConfigId: rec.botConfigId,
              kind: rec.kind,
              id: rec.id,
              alias: typeof rec.alias === "string" && rec.alias.trim() ? rec.alias.trim() : undefined,
              resolvedName:
                typeof rec.resolvedName === "string" && rec.resolvedName.trim()
                  ? rec.resolvedName.trim()
                  : undefined,
              resolvedSource:
                rec.resolvedSource === "callback" || rec.resolvedSource === "api"
                  ? rec.resolvedSource
                  : undefined,
              resolvedAt: typeof rec.resolvedAt === "number" ? rec.resolvedAt : undefined,
              expiresAt: typeof rec.expiresAt === "number" ? rec.expiresAt : undefined,
              lastFailureStatus:
                rec.lastFailureStatus === "permission_denied" ||
                rec.lastFailureStatus === "unsupported" ||
                rec.lastFailureStatus === "error"
                  ? rec.lastFailureStatus
                  : undefined,
              lastFailureDetail:
                typeof rec.lastFailureDetail === "string" ? rec.lastFailureDetail : undefined,
              failureRetryAfter:
                typeof rec.failureRetryAfter === "number" ? rec.failureRetryAfter : undefined,
              updatedAt:
                typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
            };
            map.set(
              this.makeEntityNameKey(normalized.botConfigId, normalized.kind, normalized.id),
              normalized
            );
          }
        }
      } catch {
        // ignore corrupt cache file
      }
    }
    this.entityNamesCache = map;
    return map;
  }

  private saveEntityNamesMap(map: Map<string, EntityNameRecord>): void {
    const list = [...map.values()];
    atomicWriteFileSync(this.entityNamesFile, JSON.stringify(list, null, 2) + "\n");
  }

  getEntityNameRecord(
    botConfigId: string,
    kind: NameEntityKind,
    id: string
  ): EntityNameRecord | undefined {
    const key = this.makeEntityNameKey(botConfigId, kind, id);
    const rec = this.loadEntityNamesMap().get(key);
    return rec ? { ...rec } : undefined;
  }

  listEntityNameRecords(botConfigId?: string): EntityNameRecord[] {
    const map = this.loadEntityNamesMap();
    const out: EntityNameRecord[] = [];
    for (const rec of map.values()) {
      if (botConfigId && rec.botConfigId !== botConfigId) continue;
      out.push({ ...rec });
    }
    out.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    return out;
  }

  upsertEntityNameRecord(record: EntityNameRecord): EntityNameRecord {
    const map = this.loadEntityNamesMap();
    const normalized: EntityNameRecord = {
      ...record,
      alias: record.alias?.trim() || undefined,
      resolvedName: record.resolvedName?.trim() || undefined,
      updatedAt: record.updatedAt || new Date().toISOString(),
    };
    const key = this.makeEntityNameKey(normalized.botConfigId, normalized.kind, normalized.id);
    map.set(key, normalized);
    this.saveEntityNamesMap(map);
    return { ...normalized };
  }

  setEntityAlias(
    botConfigId: string,
    kind: NameEntityKind,
    id: string,
    alias: string
  ): EntityNameRecord | null {
    const trimmedId = id.trim();
    if (!trimmedId) {
      throw new Error("实体 ID 不能为空");
    }
    const map = this.loadEntityNamesMap();
    const key = this.makeEntityNameKey(botConfigId, kind, trimmedId);
    const existing = map.get(key);
    const cleanAlias = alias.trim() || undefined;
    const nowIso = new Date().toISOString();

    if (!cleanAlias) {
      if (!existing) {
        return null;
      }
      if (!existing.resolvedName && !existing.lastFailureStatus) {
        map.delete(key);
        this.saveEntityNamesMap(map);
        return null;
      }
      const next: EntityNameRecord = {
        ...existing,
        alias: undefined,
        updatedAt: nowIso,
      };
      map.set(key, next);
      this.saveEntityNamesMap(map);
      return { ...next };
    }

    const next: EntityNameRecord = {
      ...(existing ?? {
        botConfigId,
        kind,
        id: trimmedId,
      }),
      alias: cleanAlias,
      updatedAt: nowIso,
    };
    map.set(key, next);
    this.saveEntityNamesMap(map);
    return { ...next };
  }

  clearBotEntityNameFailures(botConfigId: string): number {
    const map = this.loadEntityNamesMap();
    let cleared = 0;
    const nowIso = new Date().toISOString();

    for (const [key, rec] of map.entries()) {
      if (rec.botConfigId !== botConfigId) continue;
      if (
        rec.lastFailureStatus === undefined &&
        rec.lastFailureDetail === undefined &&
        rec.failureRetryAfter === undefined
      ) {
        continue;
      }
      cleared += 1;
      if (!rec.alias && !rec.resolvedName) {
        map.delete(key);
      } else {
        map.set(key, {
          ...rec,
          lastFailureStatus: undefined,
          lastFailureDetail: undefined,
          failureRetryAfter: undefined,
          updatedAt: nowIso,
        });
      }
    }

    if (cleared > 0) {
      this.saveEntityNamesMap(map);
    }
    return cleared;
  }

  deleteBotEntityNames(botConfigId: string): number {
    const map = this.loadEntityNamesMap();
    let removed = 0;
    for (const [key, rec] of map.entries()) {
      if (rec.botConfigId === botConfigId) {
        map.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.saveEntityNamesMap(map);
    }
    return removed;
  }

  resolveEntityDisplayName(
    botConfigId: string,
    kind: NameEntityKind,
    id: string,
    fallbackSnapshot?: string
  ): string | undefined {
    const trimmedId = id?.trim();
    if (!trimmedId) {
      return fallbackSnapshot?.trim() || undefined;
    }
    const rec = this.loadEntityNamesMap().get(
      this.makeEntityNameKey(botConfigId, kind, trimmedId)
    );
    return rec?.alias || rec?.resolvedName || fallbackSnapshot?.trim() || undefined;
  }

  private enrichRunLogEntry(entry: RunLogEntry): RunLogEntry {
    const resolvedUserName = this.resolveEntityDisplayName(
      entry.botConfigId,
      "user",
      entry.userId,
      entry.userName
    );
    const resolvedChatName =
      entry.chatType === "group"
        ? this.resolveEntityDisplayName(entry.botConfigId, "group", entry.chatId, entry.chatName)
        : undefined;

    if (resolvedUserName === entry.userName && resolvedChatName === entry.chatName) {
      return entry;
    }

    const enriched: RunLogEntry = { ...entry };
    if (resolvedUserName) {
      enriched.userName = resolvedUserName;
    }
    if (resolvedChatName) {
      enriched.chatName = resolvedChatName;
    }
    return enriched;
  }

  appendRunLog(entry: RunLogEntry): void {
    this.ensureDirs();
    const logPath = path.join(this.logsDir, `${sanitizeFileSegment(entry.botConfigId)}.jsonl`);
    fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
  }

  private readRunLogsRaw(botConfigId?: string): RunLogEntry[] {
    this.ensureDirs();

    let files: string[] = [];
    if (botConfigId) {
      const singleFile = path.join(
        this.logsDir,
        `${sanitizeFileSegment(botConfigId)}.jsonl`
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
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed.chatType !== "single" && parsed.chatType !== "group") {
            continue;
          }
          entries.push(parsed as unknown as RunLogEntry);
        } catch {
          // ignore malformed line
        }
      }
    }

    entries.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    return entries;
  }

  listRunLogs(options?: RunLogQueryOptions): RunLogEntry[] {
    const limit = options?.limit && options.limit > 0 ? options.limit : 100;
    const entries = this.readRunLogsRaw(options?.botConfigId).map((entry) =>
      this.enrichRunLogEntry(entry)
    );
    const keyword = options?.keyword?.trim().toLowerCase() || "";

    const filtered = entries.filter((entry) => {
      if (options?.chatType && entry.chatType !== options.chatType) {
        return false;
      }
      if (options?.chatId && entry.chatId !== options.chatId) {
        return false;
      }
      if (options?.userId && entry.userId !== options.userId) {
        return false;
      }
      if (options?.status && entry.status !== options.status) {
        return false;
      }
      if (keyword) {
        const haystack = [
          entry.prompt,
          entry.reply,
          entry.error,
          entry.userId,
          entry.userName,
          entry.chatId,
          entry.chatName,
          entry.sessionId,
          ...(entry.toolsUsed ?? []),
        ]
          .filter(Boolean)
          .join("\n")
          .toLowerCase();
        if (!haystack.includes(keyword)) {
          return false;
        }
      }
      return true;
    });

    return filtered.slice(0, limit);
  }

  getRunLogFacets(botConfigId?: string): RunLogFacets {
    const entries = this.readRunLogsRaw(botConfigId).map((entry) => this.enrichRunLogEntry(entry));

    const counts = {
      all: entries.length,
      group: 0,
      single: 0,
      error: 0,
    };

    const groupMap = new Map<
      string,
      {
        chatId: string;
        chatName?: string;
        botConfigIds: Set<string>;
        count: number;
        errorCount: number;
        users: Set<string>;
        lastAt: string;
        lastPrompt: string;
      }
    >();

    const userMap = new Map<
      string,
      {
        userId: string;
        userName?: string;
        botConfigIds: Set<string>;
        count: number;
        singleCount: number;
        groupCount: number;
        errorCount: number;
        lastAt: string;
        lastPrompt: string;
      }
    >();

    // Entries are already sorted newest-first, so first seen is latest
    for (const entry of entries) {
      if (entry.status === "error") counts.error += 1;

      if (entry.chatType === "group") {
        counts.group += 1;
        const chatKey = entry.chatId || "unknown-group";
        let g = groupMap.get(chatKey);
        if (!g) {
          g = {
            chatId: chatKey,
            chatName: entry.chatName,
            botConfigIds: new Set(),
            count: 0,
            errorCount: 0,
            users: new Set(),
            lastAt: entry.createdAt || "",
            lastPrompt: entry.prompt || "",
          };
          groupMap.set(chatKey, g);
        }
        if (!g.chatName && entry.chatName) {
          g.chatName = entry.chatName;
        }
        g.count += 1;
        if (entry.status === "error") g.errorCount += 1;
        if (entry.botConfigId) g.botConfigIds.add(entry.botConfigId);
        if (entry.userId) g.users.add(entry.userId);
      } else {
        counts.single += 1;
      }

      // Track people across IM chats (single & group)
      const userKey = entry.userId || entry.chatId || "unknown-user";
      let u = userMap.get(userKey);
      if (!u) {
        u = {
          userId: userKey,
          userName: entry.userName,
          botConfigIds: new Set(),
          count: 0,
          singleCount: 0,
          groupCount: 0,
          errorCount: 0,
          lastAt: entry.createdAt || "",
          lastPrompt: entry.prompt || "",
        };
        userMap.set(userKey, u);
      }
      if (!u.userName && entry.userName) {
        u.userName = entry.userName;
      }
      u.count += 1;
      if (entry.chatType === "single") u.singleCount += 1;
      if (entry.chatType === "group") u.groupCount += 1;
      if (entry.status === "error") u.errorCount += 1;
      if (entry.botConfigId) u.botConfigIds.add(entry.botConfigId);
    }

    return {
      counts,
      groups: [...groupMap.values()].map((g) => ({
        chatId: g.chatId,
        ...(g.chatName ? { chatName: g.chatName } : {}),
        botConfigIds: [...g.botConfigIds],
        count: g.count,
        errorCount: g.errorCount,
        users: [...g.users],
        lastAt: g.lastAt,
        lastPrompt: g.lastPrompt,
      })),
      users: [...userMap.values()].map((u) => ({
        userId: u.userId,
        ...(u.userName ? { userName: u.userName } : {}),
        botConfigIds: [...u.botConfigIds],
        count: u.count,
        singleCount: u.singleCount,
        groupCount: u.groupCount,
        errorCount: u.errorCount,
        lastAt: u.lastAt,
        lastPrompt: u.lastPrompt,
      })),
    };
  }

  getBotRunLogSummary(botConfigId: string): BotRunLogSummary {
    const facets = this.getRunLogFacets(botConfigId);
    const latestCandidates = [
      facets.groups[0]?.lastAt,
      facets.users[0]?.lastAt,
    ].filter((v): v is string => Boolean(v));
    latestCandidates.sort((a, b) => b.localeCompare(a));

    return {
      total: facets.counts.all,
      groupCount: facets.counts.group,
      singleCount: facets.counts.single,
      distinctGroups: facets.groups.length,
      distinctUsers: facets.users.length,
      errorCount: facets.counts.error,
      lastActiveAt: latestCandidates[0],
    };
  }

  getBotConversationsTree(
    botConfigId: string,
    options?: { chatType?: RunLogChatType; keyword?: string }
  ): BotConversationsTree {
    // Chronological order (oldest -> newest) makes earliest title/startedAt straightforward
    const chronological = [...this.readRunLogsRaw(botConfigId)]
      .reverse()
      .map((entry) => this.enrichRunLogEntry(entry));
    const keyword = options?.keyword?.trim().toLowerCase() || "";

    const entryMatchesKeyword = (entry: RunLogEntry): boolean => {
      if (!keyword) return true;
      const hay = [
        entry.prompt,
        entry.reply,
        entry.error,
        entry.userId,
        entry.userName,
        entry.chatId,
        entry.chatName,
        entry.sessionId,
        ...(entry.toolsUsed ?? []),
      ]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      return hay.includes(keyword);
    };

    type SessionBucket = {
      sessionId: string;
      firstPrompt: string;
      turnCount: number;
      errorCount: number;
      hasReset: boolean;
      startedAt: string;
      lastAt: string;
      matchedKeyword: boolean;
    };

    type PeerBucket = {
      key: string;
      chatType: RunLogChatType;
      chatId: string;
      entityKind: NameEntityKind;
      entityId: string;
      displayName: string;
      alias?: string;
      resolvedName?: string;
      participants: Set<string>;
      participantNames: Map<string, string>;
      turnCount: number;
      errorCount: number;
      lastAt: string;
      lastPreview: string;
      peerNameMatched: boolean;
      sessions: Map<string, SessionBucket>;
    };

    const peers = new Map<string, PeerBucket>();

    for (const entry of chronological) {
      const chatType: RunLogChatType = entry.chatType === "group" ? "group" : "single";
      const chatId = entry.chatId || entry.userId || "unknown";
      const peerKey = `${chatType}:${chatId}`;
      const entityKind: NameEntityKind = chatType === "group" ? "group" : "user";
      const nameLookupId = chatType === "single" ? entry.userId || chatId : chatId;
      const nameRec = this.getEntityNameRecord(botConfigId, entityKind, nameLookupId);
      const snapshotName = chatType === "group" ? entry.chatName : entry.userName;
      const displayName =
        nameRec?.alias || nameRec?.resolvedName || snapshotName || nameLookupId || chatId;

      let peer = peers.get(peerKey);
      if (!peer) {
        peer = {
          key: peerKey,
          chatType,
          chatId,
          entityKind,
          entityId: nameLookupId,
          displayName,
          alias: nameRec?.alias,
          resolvedName: nameRec?.resolvedName,
          participants: new Set<string>(),
          participantNames: new Map<string, string>(),
          turnCount: 0,
          errorCount: 0,
          lastAt: entry.createdAt || "",
          lastPreview: "",
          peerNameMatched:
            !keyword ||
            displayName.toLowerCase().includes(keyword) ||
            chatId.toLowerCase().includes(keyword) ||
            nameLookupId.toLowerCase().includes(keyword) ||
            Boolean(nameRec?.alias && nameRec.alias.toLowerCase().includes(keyword)) ||
            Boolean(nameRec?.resolvedName && nameRec.resolvedName.toLowerCase().includes(keyword)),
          sessions: new Map<string, SessionBucket>(),
        };
        peers.set(peerKey, peer);
      } else if (!nameRec?.alias && !nameRec?.resolvedName && snapshotName) {
        peer.displayName = snapshotName;
        if (keyword && snapshotName.toLowerCase().includes(keyword)) {
          peer.peerNameMatched = true;
        }
      }

      if (entry.userId) {
        peer.participants.add(entry.userId);
        const participantDisplay =
          this.resolveEntityDisplayName(botConfigId, "user", entry.userId, entry.userName) ||
          entry.userId;
        if (participantDisplay !== entry.userId) {
          peer.participantNames.set(entry.userId, participantDisplay);
        }
        if (
          keyword &&
          (entry.userId.toLowerCase().includes(keyword) ||
            participantDisplay.toLowerCase().includes(keyword))
        ) {
          peer.peerNameMatched = true;
        }
      }

      const isReset = entry.status === "reset";
      if (!isReset) {
        peer.turnCount += 1;
        if (entry.prompt?.trim()) {
          peer.lastPreview = entry.prompt.replace(/\s+/g, " ").trim();
        }
      }
      if (entry.status === "error") {
        peer.errorCount += 1;
      }
      if ((entry.createdAt || "") >= peer.lastAt) {
        peer.lastAt = entry.createdAt || peer.lastAt;
      }

      const sessionId = entry.sessionId?.trim() || "default";
      let session = peer.sessions.get(sessionId);
      if (!session) {
        session = {
          sessionId,
          firstPrompt: "",
          turnCount: 0,
          errorCount: 0,
          hasReset: false,
          startedAt: entry.createdAt || "",
          lastAt: entry.createdAt || "",
          matchedKeyword: false,
        };
        peer.sessions.set(sessionId, session);
      }

      if (isReset) {
        session.hasReset = true;
      } else {
        session.turnCount += 1;
        if (!session.firstPrompt && entry.prompt?.trim()) {
          session.firstPrompt = entry.prompt.replace(/\s+/g, " ").trim();
        }
      }
      if (entry.status === "error") {
        session.errorCount += 1;
      }
      if ((entry.createdAt || "") >= session.lastAt) {
        session.lastAt = entry.createdAt || session.lastAt;
      }
      if (!session.matchedKeyword && entryMatchesKeyword(entry)) {
        session.matchedKeyword = true;
      }
    }

    const allPeers: ConversationPeerSummary[] = [];
    const counts = { all: 0, group: 0, single: 0 };

    for (const peer of peers.values()) {
      const visibleSessions: ConversationSessionSummary[] = [...peer.sessions.values()]
        .filter((s) => !keyword || peer.peerNameMatched || s.matchedKeyword)
        .sort((a, b) => (b.lastAt || "").localeCompare(a.lastAt || ""))
        .map((s) => ({
          sessionId: s.sessionId,
          title: s.firstPrompt || (s.hasReset ? "新会话（暂无对话）" : "未命名会话"),
          turnCount: s.turnCount,
          errorCount: s.errorCount,
          hasReset: s.hasReset,
          startedAt: s.startedAt,
          lastAt: s.lastAt,
        }));

      if (visibleSessions.length === 0) continue;

      counts.all += 1;
      if (peer.chatType === "group") counts.group += 1;
      else counts.single += 1;

      const participantNamesObj =
        peer.participantNames.size > 0
          ? Object.fromEntries(peer.participantNames.entries())
          : undefined;

      allPeers.push({
        key: peer.key,
        chatType: peer.chatType,
        chatId: peer.chatId,
        entityKind: peer.entityKind,
        entityId: peer.entityId,
        displayName: peer.displayName,
        ...(peer.alias ? { alias: peer.alias } : {}),
        ...(peer.resolvedName ? { resolvedName: peer.resolvedName } : {}),
        participants: [...peer.participants],
        ...(participantNamesObj ? { participantNames: participantNamesObj } : {}),
        turnCount: peer.turnCount,
        errorCount: peer.errorCount,
        lastAt: peer.lastAt,
        lastPreview: peer.lastPreview || visibleSessions[0]?.title || "",
        sessions: visibleSessions,
      });
    }

    allPeers.sort((a, b) => (b.lastAt || "").localeCompare(a.lastAt || ""));

    const filteredPeers = options?.chatType
      ? allPeers.filter((p) => p.chatType === options.chatType)
      : allPeers;

    return {
      botConfigId,
      counts,
      conversations: filteredPeers,
    };
  }

  listSessionMessages(options: {
    botConfigId: string;
    chatType: RunLogChatType;
    chatId: string;
    sessionId: string;
  }): RunLogEntry[] {
    const entries = this.readRunLogsRaw(options.botConfigId);
    const targetSession = options.sessionId.trim() || "default";

    const matched = entries.filter((entry) => {
      const chatType: RunLogChatType = entry.chatType === "group" ? "group" : "single";
      const chatId = entry.chatId || entry.userId || "unknown";
      const sessionId = entry.sessionId?.trim() || "default";
      return (
        chatType === options.chatType &&
        chatId === options.chatId &&
        sessionId === targetSession
      );
    });

    // Chronological order (oldest -> newest) for chat timeline rendering
    matched.sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
    return matched.map((entry) => this.enrichRunLogEntry(entry));
  }

  inspectWorkspaceDir(dirPath: string): WorkspaceInspectResult {
    return inspectWorkspaceDir(dirPath);
  }
}
