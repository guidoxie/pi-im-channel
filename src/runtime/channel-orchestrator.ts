import crypto from "node:crypto";
import type { InboundMessage, ReplyStreamHandle } from "../channels/types.js";
import type { AgentRunner } from "../runners/types.js";
import type { DataStore } from "../store/data-store.js";
import type { BotConfig, RunLogEntry, RunLogStatus } from "../types.js";
import { ChannelCommandRegistry, type ChannelCommand } from "./commands.js";
import type { SessionManager } from "./session-manager.js";
import type { TaskQueue } from "./task-queue.js";

export interface ChannelOrchestratorOptions {
  store: DataStore;
  runner: AgentRunner;
  sessionManager: SessionManager;
  taskQueue: TaskQueue;
  commandRegistry?: ChannelCommandRegistry;
  extraCommands?: ChannelCommand[];
}

export interface DebugChatRequest {
  botConfigId: string;
  chatId?: string;
  userId?: string;
  prompt: string;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
  onTextDelta?: (delta: string, accumulated: string) => void;
  onToolStart?: (toolName: string, args: unknown) => void;
  onToolEnd?: (toolName: string, isError: boolean) => void;
}

export interface DebugChatResponse {
  sessionId: string;
  reply: string;
  toolsUsed: string[];
  durationMs: number;
  reset: boolean;
}

export class ChannelOrchestrator {
  private readonly store: DataStore;
  private readonly runner: AgentRunner;
  private readonly sessionManager: SessionManager;
  private readonly taskQueue: TaskQueue;
  readonly commandRegistry: ChannelCommandRegistry;

  constructor(options: ChannelOrchestratorOptions) {
    this.store = options.store;
    this.runner = options.runner;
    this.sessionManager = options.sessionManager;
    this.taskQueue = options.taskQueue;
    this.commandRegistry = options.commandRegistry ?? new ChannelCommandRegistry();
    for (const cmd of options.extraCommands ?? []) {
      this.commandRegistry.register(cmd);
    }
  }

  registerCommand(command: ChannelCommand): void {
    this.commandRegistry.register(command);
  }

  listCommands(): readonly ChannelCommand[] {
    return this.commandRegistry.list();
  }

  async handleInboundMessage(
    message: InboundMessage,
    reply: ReplyStreamHandle
  ): Promise<void> {
    const bot = this.store.getBot(message.botConfigId);
    if (!bot) {
      await reply.fail(`找不到机器人配置（${message.botConfigId}）`);
      return;
    }

    const prompt = message.text.trim();
    if (!prompt) {
      await reply.finish("请发送具体问题或指令。");
      return;
    }

    const matchedCommand = this.commandRegistry.match(prompt);
    if (matchedCommand) {
      const startedAt = Date.now();
      try {
        const result = await matchedCommand.command.execute({
          bot,
          source: "im",
          chatType: message.chatType,
          chatId: message.chatId,
          userId: message.userId,
          rawText: prompt,
          args: matchedCommand.args,
          sessionManager: this.sessionManager,
          commands: this.commandRegistry.list(),
        });
        const activeSessionId =
          result.sessionId ??
          this.sessionManager.getSession(bot.id, message.chatId)?.sessionId ??
          "";
        this.writeLog({
          bot,
          source: "im",
          chatType: message.chatType,
          chatId: message.chatId,
          userId: message.userId,
          sessionId: activeSessionId,
          prompt,
          reply: result.reply,
          toolsUsed: [],
          durationMs: Date.now() - startedAt,
          status: result.logStatus ?? "ok",
        });
        await reply.finish(result.reply);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.writeLog({
          bot,
          source: "im",
          chatType: message.chatType,
          chatId: message.chatId,
          userId: message.userId,
          sessionId: this.sessionManager.getSession(bot.id, message.chatId)?.sessionId ?? "",
          prompt,
          reply: "",
          toolsUsed: [],
          durationMs: Date.now() - startedAt,
          status: "error",
          error: errMsg,
        });
        await reply.fail(`执行命令失败：${errMsg}`);
      }
      return;
    }

    const sessionKey = `${bot.id}:${message.chatId}`;
    const { promise, queuedBehindWork } = this.taskQueue.enqueue(
      bot.id,
      sessionKey,
      async () => {
        await this.executeForBot({
          bot,
          source: "im",
          chatType: message.chatType,
          chatId: message.chatId,
          userId: message.userId,
          prompt,
          reply,
        });
      }
    );

    if (queuedBehindWork) {
      await reply.update("⏳ 当前有任务正在处理，已加入队列等待...");
    }

    await promise;
  }

  async runDebugChat(req: DebugChatRequest): Promise<DebugChatResponse> {
    const bot = this.store.getBot(req.botConfigId);
    if (!bot) {
      throw new Error(`找不到机器人配置（${req.botConfigId}）`);
    }

    const chatId = req.chatId?.trim() || "web-debug";
    const userId = req.userId?.trim() || "local-debugger";
    const prompt = req.prompt.trim();

    if (!prompt) {
      throw new Error("请输入消息内容");
    }

    const matchedCommand = this.commandRegistry.match(prompt);
    if (matchedCommand) {
      const startedAt = Date.now();
      const result = await matchedCommand.command.execute({
        bot,
        source: "debug",
        chatType: "debug",
        chatId,
        userId,
        rawText: prompt,
        args: matchedCommand.args,
        sessionManager: this.sessionManager,
        commands: this.commandRegistry.list(),
      });
      const activeSessionId =
        result.sessionId ?? this.sessionManager.getSession(bot.id, chatId)?.sessionId ?? "";
      const durationMs = Date.now() - startedAt;
      this.writeLog({
        bot,
        source: "debug",
        chatType: "debug",
        chatId,
        userId,
        sessionId: activeSessionId,
        prompt,
        reply: result.reply,
        toolsUsed: [],
        durationMs,
        status: result.logStatus ?? "ok",
      });
      return {
        sessionId: activeSessionId,
        reply: result.reply,
        toolsUsed: [],
        durationMs,
        reset: Boolean(result.reset),
      };
    }

    const sessionKey = `${bot.id}:${chatId}`;
    let finalResult: DebugChatResponse | null = null;

    const { promise, queuedBehindWork } = this.taskQueue.enqueue(
      bot.id,
      sessionKey,
      async () => {
        const replyHandle: ReplyStreamHandle = {
          update: () => {},
          finish: () => {},
          fail: () => {},
        };
        finalResult = await this.executeForBot({
          bot,
          source: "debug",
          chatType: "debug",
          chatId,
          userId,
          prompt,
          reply: replyHandle,
          signal: req.signal,
          onStatus: req.onStatus,
          onTextDelta: req.onTextDelta,
          onToolStart: req.onToolStart,
          onToolEnd: req.onToolEnd,
          rethrowError: true,
        });
      }
    );

    if (queuedBehindWork) {
      req.onStatus?.("当前会话有任务进行中，正在排队...");
    }

    await promise;
    if (!finalResult) {
      throw new Error("调试执行未返回结果");
    }
    return finalResult;
  }

  resetDebugChat(botConfigId: string, chatId = "web-debug"): { sessionId: string } {
    const bot = this.store.getBot(botConfigId);
    if (!bot) {
      throw new Error(`找不到机器人配置（${botConfigId}）`);
    }
    const reset = this.sessionManager.resetSession(bot.id, chatId);
    this.writeLog({
      bot,
      source: "debug",
      chatType: "debug",
      chatId,
      userId: "local-debugger",
      sessionId: reset.sessionId,
      prompt: "/new",
      reply: "已开启新会话，之前的对话上下文已清空。",
      toolsUsed: [],
      durationMs: 0,
      status: "reset",
    });
    return { sessionId: reset.sessionId };
  }

  rotateBotSessions(botConfigId: string): number {
    return this.sessionManager.rotateBotSessions(botConfigId);
  }

  private async executeForBot(params: {
    bot: BotConfig;
    source: "im" | "debug";
    chatType: "single" | "group" | "debug";
    chatId: string;
    userId: string;
    prompt: string;
    reply: ReplyStreamHandle;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
    onTextDelta?: (delta: string, accumulated: string) => void;
    onToolStart?: (toolName: string, args: unknown) => void;
    onToolEnd?: (toolName: string, isError: boolean) => void;
    rethrowError?: boolean;
  }): Promise<DebugChatResponse> {
    const { bot, source, chatType, chatId, userId, prompt, reply } = params;
    const session = this.sessionManager.getOrCreateSession(
      bot.id,
      chatId,
      bot.sessionIdleMinutes
    );
    const sessionDir = this.store.getBotSessionDir(bot.id);
    const startedAt = Date.now();
    let hasStreamedText = false;

    params.onStatus?.("正在思考...");
    if (source === "im") {
      await reply.update("🤔 正在思考...");
    }

    try {
      const appendSystemPrompt = this.commandRegistry.buildSystemPrompt(bot);
      const result = await this.runner.run({
        bot,
        sessionId: session.sessionId,
        sessionDir,
        prompt,
        appendSystemPrompt: appendSystemPrompt || undefined,
        signal: params.signal,
        onToolStart: (toolName, args) => {
          params.onToolStart?.(toolName, args);
          if (source === "im" && !hasStreamedText) {
            void reply.update(`🔧 正在使用工具 \`${toolName}\` 查询工作区...`);
          }
        },
        onToolEnd: (toolName, isError) => {
          params.onToolEnd?.(toolName, isError);
        },
        onTextDelta: (delta, accumulated) => {
          if (accumulated.length > 0) {
            hasStreamedText = true;
          }
          params.onTextDelta?.(delta, accumulated);
          if (source === "im" && accumulated.length > 0) {
            void reply.update(accumulated);
          }
        },
      });

      this.sessionManager.touch(bot.id, chatId);

      const finalText = result.text || "已完成处理，但未生成文本回复。";
      await reply.finish(finalText);

      this.writeLog({
        bot,
        source,
        chatType,
        chatId,
        userId,
        sessionId: session.sessionId,
        prompt,
        reply: finalText,
        toolsUsed: result.toolsUsed,
        durationMs: result.durationMs,
        status: "ok",
      });

      return {
        sessionId: session.sessionId,
        reply: finalText,
        toolsUsed: result.toolsUsed,
        durationMs: result.durationMs,
        reset: false,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - startedAt;

      this.writeLog({
        bot,
        source,
        chatType,
        chatId,
        userId,
        sessionId: session.sessionId,
        prompt,
        reply: "",
        toolsUsed: [],
        durationMs,
        status: "error",
        error: errorMessage,
      });

      await reply.fail(`处理请求失败：${errorMessage}`);

      if (params.rethrowError) {
        throw err;
      }

      return {
        sessionId: session.sessionId,
        reply: "",
        toolsUsed: [],
        durationMs,
        reset: false,
      };
    }
  }

  private writeLog(params: {
    bot: BotConfig;
    source: "im" | "debug";
    chatType: "single" | "group" | "debug";
    chatId: string;
    userId: string;
    sessionId: string;
    prompt: string;
    reply: string;
    toolsUsed: string[];
    durationMs: number;
    status: RunLogStatus;
    error?: string;
  }): void {
    const entry: RunLogEntry = {
      id: `log_${crypto.randomBytes(6).toString("hex")}`,
      botConfigId: params.bot.id,
      platform: params.bot.platform,
      source: params.source,
      chatType: params.chatType,
      chatId: params.chatId,
      userId: params.userId,
      sessionId: params.sessionId,
      prompt: params.prompt,
      reply: params.reply,
      toolsUsed: params.toolsUsed,
      durationMs: params.durationMs,
      status: params.status,
      error: params.error,
      createdAt: new Date().toISOString(),
    };
    try {
      this.store.appendRunLog(entry);
    } catch (err) {
      console.error("[orchestrator] Failed to append run log:", err);
    }
  }
}
