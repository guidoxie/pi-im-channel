import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { PermissionProfile } from "../types.js";

const READONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SCRIPTS_TOOLS = new Set(["read", "grep", "find", "ls", "run_workspace_script"]);
const WORKSPACE_RW_TOOLS = new Set(["read", "grep", "find", "ls", "edit", "write"]);

const PATH_REQUIRED_TOOLS = new Set(["read", "edit", "write"]);
const PATH_OPTIONAL_TOOLS = new Set(["grep", "find", "ls"]);
const ALLOWED_SCRIPT_EXTENSIONS = new Set([".py", ".js", ".mjs", ".sh"]);

const SCRIPT_TIMEOUT_MS = 15_000;
const SCRIPT_MAX_BUFFER = 1024 * 1024;
const SAFE_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TERM", "USER"];

export interface GuardConfig {
  workspaceDir: string;
  permissionProfile: PermissionProfile;
}

export interface GuardToolCallEvent {
  toolName: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
}

export interface GuardBlockResult {
  block: true;
  reason: string;
}

export interface GuardExtensionAPI {
  on(
    eventName: "tool_call",
    handler: (
      event: GuardToolCallEvent,
      ctx?: unknown
    ) => Promise<GuardBlockResult | undefined> | GuardBlockResult | undefined
  ): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: { script?: unknown; args?: unknown },
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown
    ) => Promise<{
      content: Array<{ type: "text"; text: string }>;
      details?: Record<string, unknown>;
      isError?: boolean;
    }>;
  }): void;
}

export function normalizePermissionProfile(raw: string | undefined): PermissionProfile {
  if (raw === "scripts" || raw === "workspace_rw" || raw === "readonly") {
    return raw;
  }
  return "readonly";
}

export function getAllowedToolsForProfile(profile: PermissionProfile): Set<string> {
  switch (profile) {
    case "scripts":
      return new Set(SCRIPTS_TOOLS);
    case "workspace_rw":
      return new Set(WORKSPACE_RW_TOOLS);
    case "readonly":
    default:
      return new Set(READONLY_TOOLS);
  }
}

function canonicalizePathPreservingMissingTail(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let probe = abs;

  while (true) {
    try {
      const realExisting = fs.realpathSync(probe);
      if (missingSegments.length === 0) {
        return realExisting;
      }
      return path.join(realExisting, ...missingSegments.reverse());
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return abs;
      }
      missingSegments.push(path.basename(probe));
      probe = parent;
    }
  }
}

export function isPathInsideWorkspace(workspaceReal: string, candidateReal: string): boolean {
  const rel = path.relative(workspaceReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveAndValidateWorkspacePath(
  workspaceDir: string,
  rawPath: string
): { ok: true; resolvedPath: string } | { ok: false; reason: string } {
  if (!workspaceDir || !workspaceDir.trim()) {
    return { ok: false, reason: "工作区目录未配置，拒绝文件访问" };
  }

  let workspaceReal: string;
  try {
    workspaceReal = fs.realpathSync(path.resolve(workspaceDir));
  } catch {
    return { ok: false, reason: `工作区目录不存在或无法访问：${workspaceDir}` };
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, reason: "路径参数不能为空" };
  }

  // Built-in pi tools strip a leading '@' prefix before resolving paths
  const cleaned = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!cleaned) {
    return { ok: false, reason: "路径参数不能为空" };
  }

  const candidateAbs = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(workspaceReal, cleaned);
  const candidateReal = canonicalizePathPreservingMissingTail(candidateAbs);

  if (!isPathInsideWorkspace(workspaceReal, candidateReal)) {
    return {
      ok: false,
      reason: `安全拦截：路径 "${rawPath}" 超出绑定工作区目录范围`,
    };
  }

  return { ok: true, resolvedPath: candidateReal };
}

export function validateToolCall(
  event: GuardToolCallEvent,
  config: GuardConfig
): GuardBlockResult | undefined {
  const toolName = String(event.toolName ?? "").trim();

  // Always block arbitrary shell execution tools regardless of profile
  if (toolName === "bash" || toolName === "powershell") {
    return {
      block: true,
      reason: `安全拦截：禁止调用 "${toolName}" 工具`,
    };
  }

  const allowed = getAllowedToolsForProfile(config.permissionProfile);
  if (!allowed.has(toolName)) {
    return {
      block: true,
      reason: `安全拦截：当前权限档位 "${config.permissionProfile}" 不允许调用 "${toolName}" 工具`,
    };
  }

  const input = event.input && typeof event.input === "object" ? event.input : {};

  if (PATH_REQUIRED_TOOLS.has(toolName)) {
    const rawPath = input.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      return {
        block: true,
        reason: `安全拦截：工具 "${toolName}" 缺少有效的 path 参数`,
      };
    }
    const check = resolveAndValidateWorkspacePath(config.workspaceDir, rawPath);
    if (!check.ok) {
      return { block: true, reason: check.reason };
    }
  } else if (PATH_OPTIONAL_TOOLS.has(toolName)) {
    const rawPath = input.path;
    if (rawPath !== undefined && rawPath !== null && rawPath !== "") {
      if (typeof rawPath !== "string") {
        return {
          block: true,
          reason: `安全拦截：工具 "${toolName}" 的 path 参数必须是字符串`,
        };
      }
      const check = resolveAndValidateWorkspacePath(config.workspaceDir, rawPath);
      if (!check.ok) {
        return { block: true, reason: check.reason };
      }
    }
  }

  return undefined;
}

function buildSanitizedEnv(workspaceReal: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") {
      env[key] = val;
    }
  }
  env.PI_IM_WORKSPACE_DIR = workspaceReal;
  return env;
}

function resolveScriptCommand(scriptRealPath: string): { command: string; prefixArgs: string[] } {
  const ext = path.extname(scriptRealPath).toLowerCase();
  switch (ext) {
    case ".py":
      return { command: "python3", prefixArgs: [scriptRealPath] };
    case ".js":
    case ".mjs":
      return { command: process.execPath, prefixArgs: [scriptRealPath] };
    case ".sh":
      return { command: "/bin/sh", prefixArgs: [scriptRealPath] };
    default:
      throw new Error(`不支持的脚本后缀：${ext}`);
  }
}

export async function executeWorkspaceScript(
  workspaceDir: string,
  scriptInput: string,
  argsInput: string[] = [],
  signal?: AbortSignal,
  timeoutMs = SCRIPT_TIMEOUT_MS
): Promise<{
  ok: boolean;
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}> {
  if (!workspaceDir || !workspaceDir.trim()) {
    return { ok: false, output: "错误：未配置工作区目录", exitCode: 1, timedOut: false };
  }

  let workspaceReal: string;
  try {
    workspaceReal = fs.realpathSync(path.resolve(workspaceDir));
  } catch {
    return {
      ok: false,
      output: `错误：工作区目录不存在：${workspaceDir}`,
      exitCode: 1,
      timedOut: false,
    };
  }

  const scriptsDirCandidate = path.join(workspaceReal, "scripts");
  if (!fs.existsSync(scriptsDirCandidate)) {
    return {
      ok: false,
      output: "错误：工作区中不存在 scripts/ 目录",
      exitCode: 1,
      timedOut: false,
    };
  }

  let scriptsDirReal: string;
  try {
    scriptsDirReal = fs.realpathSync(scriptsDirCandidate);
  } catch {
    return {
      ok: false,
      output: "错误：无法访问 scripts/ 目录",
      exitCode: 1,
      timedOut: false,
    };
  }

  if (!isPathInsideWorkspace(workspaceReal, scriptsDirReal)) {
    return {
      ok: false,
      output: "安全拦截：scripts/ 目录指向工作区外部",
      exitCode: 1,
      timedOut: false,
    };
  }

  let normalizedScript = scriptInput.trim();
  if (normalizedScript.startsWith("./")) {
    normalizedScript = normalizedScript.slice(2);
  }
  if (normalizedScript.startsWith("scripts/")) {
    normalizedScript = normalizedScript.slice("scripts/".length);
  }

  if (
    !normalizedScript ||
    path.isAbsolute(normalizedScript) ||
    normalizedScript.includes("..") ||
    normalizedScript.includes("/") ||
    normalizedScript.includes("\\")
  ) {
    return {
      ok: false,
      output: `安全拦截：仅允许执行 scripts/ 目录下的直接脚本文件名，收到 "${scriptInput}"`,
      exitCode: 1,
      timedOut: false,
    };
  }

  const ext = path.extname(normalizedScript).toLowerCase();
  if (!ALLOWED_SCRIPT_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      output: `安全拦截：脚本后缀 "${ext || "(无)"}" 不在白名单（仅允许 .py/.js/.mjs/.sh）`,
      exitCode: 1,
      timedOut: false,
    };
  }

  const scriptCandidate = path.join(scriptsDirReal, normalizedScript);
  if (!fs.existsSync(scriptCandidate)) {
    return {
      ok: false,
      output: `错误：脚本不存在：scripts/${normalizedScript}`,
      exitCode: 1,
      timedOut: false,
    };
  }

  let scriptReal: string;
  try {
    scriptReal = fs.realpathSync(scriptCandidate);
    const stat = fs.statSync(scriptReal);
    if (!stat.isFile()) {
      return {
        ok: false,
        output: `错误：目标不是普通文件：scripts/${normalizedScript}`,
        exitCode: 1,
        timedOut: false,
      };
    }
  } catch {
    return {
      ok: false,
      output: `错误：无法读取脚本文件：scripts/${normalizedScript}`,
      exitCode: 1,
      timedOut: false,
    };
  }

  if (!isPathInsideWorkspace(scriptsDirReal, scriptReal)) {
    return {
      ok: false,
      output: `安全拦截：脚本 "${scriptInput}" 软链接指向 scripts/ 目录外部`,
      exitCode: 1,
      timedOut: false,
    };
  }

  const sanitizedArgs = argsInput.map((item) => String(item));
  const { command, prefixArgs } = resolveScriptCommand(scriptReal);

  return new Promise((resolve) => {
    execFile(
      command,
      [...prefixArgs, ...sanitizedArgs],
      {
        cwd: workspaceReal,
        shell: false,
        timeout: timeoutMs,
        maxBuffer: SCRIPT_MAX_BUFFER,
        env: buildSanitizedEnv(workspaceReal),
        signal,
      },
      (error, stdout, stderr) => {
        const out = [stdout?.trim(), stderr?.trim()].filter(Boolean).join("\n");
        if (!error) {
          resolve({
            ok: true,
            output: out || "(脚本执行成功，无输出)",
            exitCode: 0,
            timedOut: false,
          });
          return;
        }

        const errObj = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string;
          code?: number | string;
        };
        const timedOut = Boolean(errObj.killed && errObj.signal === "SIGTERM");
        const exitCode = typeof errObj.code === "number" ? errObj.code : 1;
        const detail = timedOut
          ? `脚本执行超时（>${timeoutMs}ms）`
          : out || error.message || "脚本执行失败";

        resolve({
          ok: false,
          output: detail,
          exitCode,
          timedOut,
        });
      }
    );
  });
}

export default function guardExtension(pi: GuardExtensionAPI): void {
  const workspaceDir = process.env.PI_IM_WORKSPACE_DIR || process.cwd();
  const permissionProfile = normalizePermissionProfile(process.env.PI_IM_PERMISSION_PROFILE);

  const config: GuardConfig = {
    workspaceDir,
    permissionProfile,
  };

  pi.on("tool_call", async (event) => {
    return validateToolCall(event, config);
  });

  if (permissionProfile === "scripts") {
    pi.registerTool({
      name: "run_workspace_script",
      label: "Run Workspace Script",
      description:
        "Execute a whitelisted script (.py, .js, .mjs, .sh) inside the bound project's scripts/ directory without a shell.",
      promptSnippet:
        "Run a whitelisted script under this workspace's scripts/ directory (.py/.js/.mjs/.sh)",
      promptGuidelines: [
        "Use run_workspace_script when the user asks to run a deterministic validation or helper script located under scripts/.",
      ],
      parameters: {
        type: "object",
        properties: {
          script: {
            type: "string",
            description: "Script filename under scripts/ (e.g. check_sample.py)",
          },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Optional command-line arguments passed to the script",
          },
        },
        required: ["script"],
        additionalProperties: false,
      },
      async execute(_toolCallId, params, signal) {
        const script = typeof params?.script === "string" ? params.script : "";
        const args = Array.isArray(params?.args)
          ? params.args.map((a) => String(a))
          : [];

        const result = await executeWorkspaceScript(workspaceDir, script, args, signal);
        return {
          content: [{ type: "text", text: result.output }],
          details: {
            script,
            args,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
          },
          isError: !result.ok,
        };
      },
    });
  }
}
