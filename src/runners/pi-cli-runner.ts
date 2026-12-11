import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeWorkspaceDir, resolveDefaultDataDir } from "../store/data-store.js";
import type { PermissionProfile } from "../types.js";
import { JsonStreamParser } from "./json-stream-parser.js";
import type {
  AgentRunRequest,
  AgentRunResult,
  AgentRunner,
  AgentRunnerHealth,
  WorkspaceSessionSummary,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_STDERR_CHARS = 8192;
const TITLE_MAX_CHARS = 40;
const LAST_USER_MAX_CHARS = 80;
const LAST_ASSISTANT_MAX_CHARS = 100;

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function summarizeInline(raw: string, maxChars: number): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

export function parsePiSessionFileSummary(filePath: string): WorkspaceSessionSummary | undefined {
  let stat: fs.Stats;
  let content: string;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return undefined;
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }

  let sessionId = "";
  let createdAt: number | undefined;
  let latestEntryAt: number | undefined;
  let sessionName = "";
  let firstUserText = "";
  let lastUserText = "";
  let lastAssistantText = "";
  let turnCount = 0;

  const lines = content.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;

    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryTs = parseTimestampMs(entry.timestamp);
    if (entryTs !== undefined && (latestEntryAt === undefined || entryTs > latestEntryAt)) {
      latestEntryAt = entryTs;
    }

    if (entry.type === "session") {
      if (typeof entry.id === "string" && entry.id.trim()) {
        sessionId = entry.id.trim();
      }
      if (entryTs !== undefined && createdAt === undefined) {
        createdAt = entryTs;
      }
      continue;
    }

    if (entry.type === "session_info") {
      if (typeof entry.name === "string" && entry.name.trim()) {
        sessionName = entry.name.trim();
      }
      continue;
    }

    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as Record<string, unknown>;
      const role = msg.role;
      const msgTs = parseTimestampMs(msg.timestamp);
      if (msgTs !== undefined && (latestEntryAt === undefined || msgTs > latestEntryAt)) {
        latestEntryAt = msgTs;
      }

      if (role === "user") {
        turnCount += 1;
        const text = extractTextFromMessageContent(msg.content).trim();
        if (text) {
          if (!firstUserText) {
            firstUserText = text;
          }
          lastUserText = text;
        }
      } else if (role === "assistant") {
        const text = extractTextFromMessageContent(msg.content).trim();
        if (text) {
          lastAssistantText = text;
        }
      }
    }
  }

  if (!sessionId) {
    return undefined;
  }

  const fallbackCreated = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
  const resolvedCreatedAt = createdAt ?? fallbackCreated;
  const resolvedUpdatedAt = latestEntryAt ?? stat.mtimeMs;
  const title =
    summarizeInline(sessionName, TITLE_MAX_CHARS) ||
    summarizeInline(firstUserText, TITLE_MAX_CHARS) ||
    "未命名会话";

  return {
    sessionId,
    title,
    turnCount,
    createdAt: resolvedCreatedAt,
    updatedAt: resolvedUpdatedAt,
    lastUserMessage: summarizeInline(lastUserText, LAST_USER_MAX_CHARS) || undefined,
    lastAssistantMessage: summarizeInline(lastAssistantText, LAST_ASSISTANT_MAX_CHARS) || undefined,
  };
}

export function listPiSessionsInDir(sessionDir: string): WorkspaceSessionSummary[] {
  if (!sessionDir || !fs.existsSync(sessionDir)) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const byId = new Map<string, WorkspaceSessionSummary>();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
      continue;
    }
    const summary = parsePiSessionFileSummary(path.join(sessionDir, entry.name));
    if (!summary) continue;

    const existing = byId.get(summary.sessionId);
    if (!existing || summary.updatedAt > existing.updatedAt) {
      byId.set(summary.sessionId, summary);
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return a.sessionId.localeCompare(b.sessionId);
  });
}

export interface PiCliRunnerOptions {
  piBinary?: string;
  guardExtensionPath?: string;
  sessionsRootDir?: string;
  timeoutMs?: number;
}

const MAX_SESSION_DIR_NAME_BYTES = 200;

function truncateUtf8ByBytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return input;
  }
  let usedBytes = 0;
  let result = "";
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}

export function buildWorkspaceSessionDirName(workspaceDir: string): string {
  const canonical = canonicalizeWorkspaceDir(workspaceDir);
  const stripped = canonical.replace(/^[/\\]+/, "").replace(/[/\\]+$/, "");
  const encoded = stripped.replace(/[/\\:*?"<>|\x00-\x1f]/g, "-") || "root";
  const candidate = `--${encoded}--`;
  if (Buffer.byteLength(candidate, "utf8") <= MAX_SESSION_DIR_NAME_BYTES) {
    return candidate;
  }

  const hash = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  const maxPrefixBytes = MAX_SESSION_DIR_NAME_BYTES - 17;
  const truncated = truncateUtf8ByBytes(encoded, maxPrefixBytes).replace(/-+$/, "");
  return truncated ? `--${truncated}-${hash}--` : `--${hash}--`;
}

export function resolveDefaultGuardExtensionPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  const jsCandidate = path.join(currentDir, "guard-extension.js");
  if (fs.existsSync(jsCandidate)) {
    return jsCandidate;
  }
  const tsCandidate = path.join(currentDir, "guard-extension.ts");
  if (fs.existsSync(tsCandidate)) {
    return tsCandidate;
  }
  return jsCandidate;
}

export function getToolsFlagForProfile(profile: PermissionProfile): string {
  switch (profile) {
    case "scripts":
      return "read,grep,find,ls,run_workspace_script";
    case "workspace_rw":
      return "read,grep,find,ls,edit,write";
    case "readonly":
    default:
      return "read,grep,find,ls";
  }
}

export function buildPiCliArgs(
  req: AgentRunRequest,
  guardExtensionPath: string,
  sessionDir: string
): string[] {
  const args = [
    "--mode",
    "json",
    "--no-mcp",
    "--no-skills",
    "--no-extensions",
    "--no-prompt-templates",
    "--no-themes",
    "--no-approve",
    "-e",
    guardExtensionPath,
    "--tools",
    getToolsFlagForProfile(req.bot.permissionProfile),
    "--session-dir",
    sessionDir,
    "--session-id",
    req.sessionId,
  ];

  if (req.bot.model?.trim()) {
    args.push("--model", req.bot.model.trim());
  }
  if (req.bot.thinking?.trim()) {
    args.push("--thinking", req.bot.thinking.trim());
  }
  if (req.appendSystemPrompt?.trim()) {
    args.push("--append-system-prompt", req.appendSystemPrompt.trim());
  }

  args.push("--", req.prompt);
  return args;
}

export class PiCliRunner implements AgentRunner {
  readonly name = "pi-cli";
  private readonly piBinary: string;
  private readonly guardExtensionPath: string;
  private readonly sessionsRootDir: string;
  private readonly timeoutMs: number;

  constructor(options: PiCliRunnerOptions = {}) {
    this.piBinary = options.piBinary ?? process.env.PI_BINARY ?? "pi";
    this.guardExtensionPath = options.guardExtensionPath ?? resolveDefaultGuardExtensionPath();
    this.sessionsRootDir = path.resolve(
      options.sessionsRootDir ?? path.join(resolveDefaultDataDir(), "sessions")
    );
    const envTimeout = Number(process.env.IM_CHANNEL_RUN_TIMEOUT_MS);
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS);
  }

  getWorkspaceSessionDir(workspaceDir: string): string {
    return path.join(this.sessionsRootDir, buildWorkspaceSessionDirName(workspaceDir));
  }

  listSessions(workspaceDir: string): WorkspaceSessionSummary[] {
    return listPiSessionsInDir(this.getWorkspaceSessionDir(workspaceDir));
  }

  async checkHealth(): Promise<AgentRunnerHealth> {
    if (!fs.existsSync(this.guardExtensionPath)) {
      return {
        ok: false,
        detail: `缺少内置安全守卫扩展：${this.guardExtensionPath}`,
      };
    }

    return new Promise((resolve) => {
      execFile(this.piBinary, ["--version"], { timeout: 5000 }, (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            detail: `无法执行 ${this.piBinary}：${stderr?.trim() || error.message}`,
          });
          return;
        }
        const version = stdout.trim() || "unknown";
        resolve({
          ok: true,
          detail: `pi v${version.replace(/^v/, "")}`,
        });
      });
    });
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const workspaceDir = path.resolve(req.bot.workspaceDir);
    if (!fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) {
      throw new Error(`绑定工作区目录不存在或不是目录：${workspaceDir}`);
    }

    const sessionDir = this.getWorkspaceSessionDir(workspaceDir);
    fs.mkdirSync(sessionDir, { recursive: true });

    const startedAt = Date.now();
    const args = buildPiCliArgs(req, this.guardExtensionPath, sessionDir);

    const parser = new JsonStreamParser({
      onTextDelta: req.onTextDelta,
      onToolStart: req.onToolStart,
      onToolEnd: req.onToolEnd,
    });

    return new Promise<AgentRunResult>((resolve, reject) => {
      const child = spawn(this.piBinary, args, {
        cwd: workspaceDir,
        env: {
          ...process.env,
          PI_IM_WORKSPACE_DIR: workspaceDir,
          PI_IM_PERMISSION_PROFILE: req.bot.permissionProfile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stderr = "";
      let timedOut = false;
      let abortedBySignal = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const terminateChild = (): void => {
        if (child.exitCode !== null || child.killed) return;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }
        }, 3000);
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, this.timeoutMs);

      const onAbort = (): void => {
        abortedBySignal = true;
        terminateChild();
      };

      if (req.signal) {
        if (req.signal.aborted) {
          onAbort();
        } else {
          req.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const cleanup = (): void => {
        clearTimeout(timeoutTimer);
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (req.signal) {
          req.signal.removeEventListener("abort", onAbort);
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        parser.push(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_CHARS) {
          stderr += chunk.toString("utf8");
          if (stderr.length > MAX_STDERR_CHARS) {
            stderr = stderr.slice(0, MAX_STDERR_CHARS);
          }
        }
      });

      child.on("error", (err) => {
        cleanup();
        reject(new Error(`启动 pi 进程失败：${err.message}`));
      });

      child.on("close", (code, signal) => {
        cleanup();
        parser.flush();
        const state = parser.getState();
        const durationMs = Date.now() - startedAt;

        if (timedOut) {
          reject(new Error(`Agent 执行超时（>${Math.round(this.timeoutMs / 1000)}s）`));
          return;
        }
        if (abortedBySignal || state.aborted) {
          reject(new Error("Agent 执行已被取消"));
          return;
        }
        if (state.stopReason === "error" || state.stopReason === "aborted") {
          reject(
            new Error(
              state.errorMessage || `Agent 异常中止（stopReason=${state.stopReason}）`
            )
          );
          return;
        }
        if (code !== 0) {
          const detail =
            state.errorMessage ||
            stderr.trim() ||
            `pi 进程非零退出（code=${code ?? "null"}, signal=${signal ?? "none"}）`;
          reject(new Error(detail));
          return;
        }
        if (!state.text && state.errorMessage) {
          reject(new Error(state.errorMessage));
          return;
        }

        resolve({
          text: state.text.trim(),
          toolsUsed: state.toolsUsed,
          durationMs,
          stopReason: state.stopReason,
        });
      });
    });
  }
}
