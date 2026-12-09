import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PermissionProfile } from "../types.js";
import { JsonStreamParser } from "./json-stream-parser.js";
import type { AgentRunRequest, AgentRunResult, AgentRunner, AgentRunnerHealth } from "./types.js";

const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_STDERR_CHARS = 8192;

export interface PiCliRunnerOptions {
  piBinary?: string;
  guardExtensionPath?: string;
  timeoutMs?: number;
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
  guardExtensionPath: string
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
    req.sessionDir,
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
  private readonly timeoutMs: number;

  constructor(options: PiCliRunnerOptions = {}) {
    this.piBinary = options.piBinary ?? process.env.PI_BINARY ?? "pi";
    this.guardExtensionPath = options.guardExtensionPath ?? resolveDefaultGuardExtensionPath();
    const envTimeout = Number(process.env.IM_CHANNEL_RUN_TIMEOUT_MS);
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS);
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

    fs.mkdirSync(req.sessionDir, { recursive: true });

    const startedAt = Date.now();
    const args = buildPiCliArgs(req, this.guardExtensionPath);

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
