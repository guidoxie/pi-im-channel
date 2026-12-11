import path from "node:path";
import { ChannelManager } from "./channels/channel-manager.js";
import { ChannelRegistry } from "./channels/registry.js";
import type {
  ChannelAdapter,
  SendMessageRequest,
  SendMessageResult,
} from "./channels/types.js";
import { DingTalkAdapter } from "./channels/dingtalk/dingtalk-adapter.js";
import { FeishuAdapter } from "./channels/feishu/feishu-adapter.js";
import { WeComAdapter } from "./channels/wecom/wecom-adapter.js";
import { PiCliRunner } from "./runners/pi-cli-runner.js";
import type { AgentRunner } from "./runners/types.js";
import { ChannelOrchestrator } from "./runtime/channel-orchestrator.js";
import { ChannelCommandRegistry, type ChannelCommand } from "./runtime/commands.js";
import { NameResolver } from "./runtime/name-resolver.js";
import { SessionManager } from "./runtime/session-manager.js";
import { TaskQueue } from "./runtime/task-queue.js";
import { DataStore } from "./store/data-store.js";

export * from "./types.js";
export * from "./channels/types.js";
export * from "./channels/registry.js";
export * from "./channels/channel-manager.js";
export * from "./channels/dingtalk/types.js";
export * from "./channels/dingtalk/stream-client.js";
export * from "./channels/dingtalk/api-client.js";
export * from "./channels/dingtalk/qr-onboarding.js";
export * from "./channels/dingtalk/dingtalk-adapter.js";
export * from "./channels/feishu/types.js";
export * from "./channels/feishu/protobuf.js";
export * from "./channels/feishu/stream-client.js";
export * from "./channels/feishu/api-client.js";
export * from "./channels/feishu/qr-onboarding.js";
export * from "./channels/feishu/feishu-adapter.js";
export * from "./channels/wecom/wecom-adapter.js";
export * from "./channels/wecom/contact-client.js";
export * from "./channels/wecom/qr-onboarding.js";
export * from "./runners/types.js";
export * from "./runners/json-stream-parser.js";
export * from "./runners/pi-cli-runner.js";
export * from "./runtime/session-manager.js";
export * from "./runtime/task-queue.js";
export * from "./runtime/name-resolver.js";
export * from "./runtime/channel-orchestrator.js";
export * from "./runtime/commands.js";
export * from "./store/data-store.js";

export interface CreateImChannelOptions {
  adapters?: ChannelAdapter[];
  runner?: AgentRunner;
  commands?: ChannelCommand[];
  dataDir?: string;
  maxConcurrency?: number;
  streamThrottleMs?: number;
  nameCacheTtlMs?: number;
  autoStartEnabledBots?: boolean;
}

export interface ImChannelInstance {
  readonly registry: ChannelRegistry;
  readonly commandRegistry: ChannelCommandRegistry;
  readonly store: DataStore;
  readonly runner: AgentRunner;
  readonly sessionManager: SessionManager;
  readonly taskQueue: TaskQueue;
  readonly nameResolver: NameResolver;
  readonly orchestrator: ChannelOrchestrator;
  readonly channelManager: ChannelManager;
  sendMessage(botId: string, request: SendMessageRequest): Promise<SendMessageResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createImChannel(options: CreateImChannelOptions = {}): ImChannelInstance {
  const adapters = options.adapters ?? [
    new WeComAdapter(),
    new DingTalkAdapter(),
    new FeishuAdapter(),
  ];
  const registry = new ChannelRegistry(adapters);
  const store = new DataStore(options.dataDir);
  const runner =
    options.runner ??
    new PiCliRunner({
      sessionsRootDir: path.join(store.dataDir, "sessions"),
    });
  const sessionManager = new SessionManager({ store });

  let channelManagerRef: ChannelManager | null = null;
  const taskQueue = new TaskQueue({
    maxConcurrency: options.maxConcurrency,
    onBotStatsChange: (botConfigId, activeTasks, queuedTasks) => {
      channelManagerRef?.updateTaskCounts(botConfigId, activeTasks, queuedTasks);
    },
  });

  const commandRegistry = new ChannelCommandRegistry();
  for (const cmd of options.commands ?? []) {
    commandRegistry.register(cmd);
  }

  const nameResolver = new NameResolver({
    store,
    positiveTtlMs: options.nameCacheTtlMs,
  });

  const orchestrator = new ChannelOrchestrator({
    store,
    runner,
    sessionManager,
    taskQueue,
    nameResolver,
    commandRegistry,
  });

  const channelManager = new ChannelManager({
    registry,
    store,
    streamThrottleMs: options.streamThrottleMs,
    onMessage: (message, reply) => orchestrator.handleInboundMessage(message, reply),
  });
  channelManagerRef = channelManager;
  nameResolver.setPlatformResolver((botId, request) =>
    channelManager.resolveEntityName(botId, request)
  );

  return {
    registry,
    commandRegistry,
    store,
    runner,
    sessionManager,
    taskQueue,
    nameResolver,
    orchestrator,
    channelManager,

    sendMessage(botId: string, request: SendMessageRequest): Promise<SendMessageResult> {
      return channelManager.sendMessage(botId, request);
    },

    async start(): Promise<void> {
      if (options.autoStartEnabledBots !== false) {
        await channelManager.startEnabledBots();
      }
    },

    async stop(): Promise<void> {
      await channelManager.stopAll();
    },
  };
}
