import type { WorkspaceSessionSummary } from "../runners/types.js";
import type { BotConfig, RunLogStatus } from "../types.js";
import type { SessionManager } from "./session-manager.js";

const MAX_BIND_LIST_SIZE = 10;

export interface ChannelCommandContext {
  bot: BotConfig;
  source: "im";
  chatType: "single" | "group";
  chatId: string;
  userId: string;
  rawText: string;
  args: string;
  sessionManager: SessionManager;
  listWorkspaceSessions: () => Promise<WorkspaceSessionSummary[]>;
  commands: readonly ChannelCommand[];
}

export interface ChannelCommandResult {
  reply: string;
  sessionId?: string;
  logStatus?: RunLogStatus;
  reset?: boolean;
}

export interface ChannelCommand {
  /** Primary slash command, e.g. "/new" */
  command: string;
  /** Optional aliases, e.g. ["/reset"] */
  aliases?: string[];
  /** Human-readable description (automatically injected into model system prompt) */
  description: string;
  /** Command handler returning the reply sent back to the user */
  execute(ctx: ChannelCommandContext): Promise<ChannelCommandResult> | ChannelCommandResult;
}

export interface MatchedChannelCommand {
  command: ChannelCommand;
  args: string;
}

function normalizeCommandName(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error("Command name cannot be empty");
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatSessionTime(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) {
    return "未知时间";
  }
  const d = new Date(epochMs);
  const now = new Date();
  const datePart =
    d.getFullYear() === now.getFullYear()
      ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
      : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${datePart} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatSessionSummaryLines(session: WorkspaceSessionSummary): string[] {
  const lines = [
    `轮数：${session.turnCount} 轮 · 最近活跃：${formatSessionTime(session.updatedAt)}`,
  ];
  if (session.lastUserMessage) {
    lines.push(`最近提问：${session.lastUserMessage}`);
  }
  if (session.lastAssistantMessage) {
    lines.push(`最近回复：${session.lastAssistantMessage}`);
  }
  return lines;
}

export function createBuiltinChannelCommands(): ChannelCommand[] {
  return [
    {
      command: "/new",
      description: "清空当前会话绑定并开启新对话",
      execute(ctx) {
        const res = ctx.sessionManager.unbindSession(ctx.bot.id, ctx.chatId);
        return {
          reply: "已开启新会话，下一条消息将创建全新对话上下文。",
          sessionId: res.previousSessionId ?? "",
          logStatus: "reset",
          reset: true,
        };
      },
    },
    {
      command: "/bind",
      description: "查看项目会话列表，或使用 /bind <序号> 切换到指定会话继续聊天",
      async execute(ctx) {
        const sessions = await ctx.listWorkspaceSessions();
        const current = ctx.sessionManager.getSession(
          ctx.bot.id,
          ctx.chatId,
          ctx.bot.workspaceDir
        );
        const arg = ctx.args.trim();

        if (!arg) {
          const topSessions = sessions.slice(0, MAX_BIND_LIST_SIZE);
          ctx.sessionManager.setBindCandidates(
            ctx.bot.id,
            ctx.chatId,
            ctx.bot.workspaceDir,
            topSessions.map((item) => item.sessionId)
          );

          if (topSessions.length === 0) {
            return {
              reply: current
                ? "当前已绑定新会话（尚未产生对话记录），项目下暂无其他历史会话。"
                : "当前项目下暂无历史会话，直接发送消息即可自动创建并绑定新会话。",
              sessionId: current?.sessionId ?? "",
              logStatus: "ok",
            };
          }

          const currentSummary = current
            ? sessions.find((item) => item.sessionId === current.sessionId)
            : undefined;
          const header = current
            ? currentSummary
              ? `当前已绑定会话：${currentSummary.title}`
              : "当前已绑定新会话（尚未产生对话记录）"
            : "当前未绑定会话（发送消息将自动创建新会话）";

          const listLines = topSessions.map((item, idx) => {
            const owner = ctx.sessionManager.findSessionOwner(
              ctx.bot.workspaceDir,
              item.sessionId
            );
            let statusTag = "";
            if (current && current.sessionId === item.sessionId) {
              statusTag = " [当前]";
            } else if (owner) {
              statusTag = " [已占用]";
            }
            return `${idx + 1}. ${item.title}（${item.turnCount}轮 · ${formatSessionTime(
              item.updatedAt
            )}）${statusTag}`;
          });

          const extraHint =
            sessions.length > topSessions.length
              ? `项目会话列表（最近 ${topSessions.length} / 共 ${sessions.length} 条）：`
              : `项目会话列表（共 ${topSessions.length} 条）：`;

          return {
            reply: [
              header,
              "",
              extraHint,
              ...listLines,
              "",
              "发送 /bind <序号> 切换会话，发送 /unbind 解除绑定。",
            ].join("\n"),
            sessionId: current?.sessionId ?? "",
            logStatus: "ok",
          };
        }

        if (sessions.length === 0) {
          return {
            reply: "当前项目下暂无可绑定的历史会话。",
            sessionId: current?.sessionId ?? "",
            logStatus: "ok",
          };
        }

        let targetSession: WorkspaceSessionSummary | undefined;
        if (/^\d+$/.test(arg)) {
          const index = Number(arg);
          if (!Number.isSafeInteger(index) || index < 1) {
            return {
              reply: "请输入有效的会话序号（从 1 开始），可先发送 /bind 查看列表。",
              sessionId: current?.sessionId ?? "",
              logStatus: "ok",
            };
          }
          const candidates = ctx.sessionManager.getBindCandidates(
            ctx.bot.id,
            ctx.chatId,
            ctx.bot.workspaceDir
          );
          const targetId = candidates
            ? candidates[index - 1]
            : sessions.slice(0, MAX_BIND_LIST_SIZE)[index - 1]?.sessionId;
          targetSession = targetId
            ? sessions.find((item) => item.sessionId === targetId)
            : undefined;
          if (!targetSession) {
            return {
              reply: `未找到序号 ${arg} 对应的会话，请先发送 /bind 查看最新列表。`,
              sessionId: current?.sessionId ?? "",
              logStatus: "ok",
            };
          }
        } else {
          targetSession = sessions.find((item) => item.sessionId === arg);
          if (!targetSession) {
            return {
              reply: "未找到对应会话，请先发送 /bind 查看列表后使用 /bind <序号> 切换。",
              sessionId: current?.sessionId ?? "",
              logStatus: "ok",
            };
          }
        }

        const bindRes = ctx.sessionManager.bindSession(
          ctx.bot.id,
          ctx.chatId,
          ctx.bot.workspaceDir,
          targetSession.sessionId
        );

        if (!bindRes.ok) {
          if (bindRes.reason === "occupied") {
            return {
              reply: `绑定失败：会话「${targetSession.title}」当前已被其他对话绑定，请先在原对话执行 /unbind 后再试。`,
              sessionId: current?.sessionId ?? "",
              logStatus: "ok",
            };
          }
          return {
            reply: "绑定失败：目标会话标识无效。",
            sessionId: current?.sessionId ?? "",
            logStatus: "ok",
          };
        }

        if (bindRes.alreadyBound) {
          return {
            reply: [
              `当前已绑定会话：${targetSession.title}（无需重复切换）`,
              ...formatSessionSummaryLines(targetSession),
            ].join("\n"),
            sessionId: targetSession.sessionId,
            logStatus: "ok",
          };
        }

        return {
          reply: [
            `已切换到会话：${targetSession.title}`,
            ...formatSessionSummaryLines(targetSession),
            "",
            "现在可以直接继续聊天，发送 /unbind 可解除绑定。",
          ].join("\n"),
          sessionId: targetSession.sessionId,
          logStatus: "ok",
        };
      },
    },
    {
      command: "/unbind",
      description: "解除当前对话的会话绑定",
      execute(ctx) {
        const res = ctx.sessionManager.unbindSession(ctx.bot.id, ctx.chatId);
        if (!res.unbound) {
          return {
            reply: "当前未绑定任何会话，直接发送消息即可开启新会话。",
            sessionId: "",
            logStatus: "ok",
          };
        }
        return {
          reply: "已解除当前会话绑定，发送新消息将自动创建新会话。",
          sessionId: res.previousSessionId ?? "",
          logStatus: "reset",
          reset: true,
        };
      },
    },
  ];
}

export class ChannelCommandRegistry {
  private readonly ordered: ChannelCommand[] = [];
  private readonly lookup = new Map<string, ChannelCommand>();

  constructor(initialCommands: ChannelCommand[] = createBuiltinChannelCommands()) {
    for (const cmd of initialCommands) {
      this.register(cmd);
    }
  }

  register(cmd: ChannelCommand): void {
    const primary = normalizeCommandName(cmd.command);
    const aliases = (cmd.aliases ?? []).map(normalizeCommandName);
    const normalized: ChannelCommand = {
      ...cmd,
      command: primary,
      aliases,
    };

    const existingIndex = this.ordered.findIndex((item) => item.command === primary);
    if (existingIndex !== -1) {
      const prev = this.ordered[existingIndex];
      this.lookup.delete(prev.command);
      for (const alias of prev.aliases ?? []) {
        this.lookup.delete(alias);
      }
      this.ordered[existingIndex] = normalized;
    } else {
      this.ordered.push(normalized);
    }

    this.lookup.set(primary, normalized);
    for (const alias of aliases) {
      this.lookup.set(alias, normalized);
    }
  }

  list(): readonly ChannelCommand[] {
    return this.ordered;
  }

  match(text: string): MatchedChannelCommand | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) {
      return undefined;
    }
    const m = trimmed.match(/^(\/\S+)(?:\s+([\s\S]*))?$/);
    if (!m) {
      return undefined;
    }
    const token = m[1].toLowerCase();
    const args = (m[2] ?? "").trim();
    const command = this.lookup.get(token);
    if (!command) {
      return undefined;
    }
    return { command, args };
  }

  buildSystemPrompt(_bot: BotConfig): string {
    const commands = this.list();
    if (commands.length === 0) {
      return "";
    }
    const commandLines = commands
      .map((item) => {
        const aliasText = item.aliases?.length ? `（别名：${item.aliases.join("、")}）` : "";
        return `- \`${item.command}\`${aliasText}：${item.description}`;
      })
      .join("\n");

    return [
      "[内置命令与回复规范]",
      "可用内置命令：",
      commandLines,
      "- 回答时仅引用相对路径，不要暴露宿主机绝对路径、底层运行环境或未列出的命令。",
    ].join("\n");
  }
}
