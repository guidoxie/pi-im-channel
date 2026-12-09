import type { BotConfig, RunLogStatus } from "../types.js";
import type { SessionManager } from "./session-manager.js";

export interface ChannelCommandContext {
  bot: BotConfig;
  source: "im" | "debug";
  chatType: "single" | "group" | "debug";
  chatId: string;
  userId: string;
  rawText: string;
  args: string;
  sessionManager: SessionManager;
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

export function createBuiltinChannelCommands(): ChannelCommand[] {
  return [
    {
      command: "/new",
      description: "清空当前会话上下文并开启新对话",
      execute(ctx) {
        const reset = ctx.sessionManager.resetSession(ctx.bot.id, ctx.chatId);
        return {
          reply: "已开启新会话，之前的对话上下文已清空。",
          sessionId: reset.sessionId,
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

  buildSystemPrompt(bot: BotConfig): string {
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
      `- 同一会话空闲超过 ${bot.sessionIdleMinutes} 分钟自动开启新会话。`,
      "- 回答时仅引用相对路径，不要暴露宿主机绝对路径、底层运行环境或未列出的命令。",
    ].join("\n");
  }
}
