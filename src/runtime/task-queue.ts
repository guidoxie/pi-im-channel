export interface TaskQueueOptions {
  maxConcurrency?: number;
  onBotStatsChange?: (botConfigId: string, activeTasks: number, queuedTasks: number) => void;
}

interface QueuedTask<T> {
  botConfigId: string;
  sessionKey: string;
  lockKeys: string[];
  fn: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export class TaskQueue {
  readonly maxConcurrency: number;
  private readonly onBotStatsChange?: (
    botConfigId: string,
    activeTasks: number,
    queuedTasks: number
  ) => void;

  private activeGlobal = 0;
  private readonly activeLocks = new Set<string>();
  private readonly pending: Array<QueuedTask<any>> = [];

  private readonly activeByBot = new Map<string, number>();
  private readonly queuedByBot = new Map<string, number>();

  constructor(options: TaskQueueOptions = {}) {
    const envMax = Number(process.env.IM_CHANNEL_MAX_CONCURRENCY);
    const resolved =
      options.maxConcurrency ??
      (Number.isFinite(envMax) && envMax > 0 ? Math.floor(envMax) : 3);
    this.maxConcurrency = Math.max(1, resolved);
    this.onBotStatsChange = options.onBotStatsChange;
  }

  enqueue<T>(
    botConfigId: string,
    sessionKey: string,
    fn: () => Promise<T>,
    extraLockKeys: readonly string[] = []
  ): { promise: Promise<T>; queuedBehindWork: boolean } {
    const lockKeys = Array.from(
      new Set([sessionKey, ...extraLockKeys.filter((k) => typeof k === "string" && k.length > 0)])
    );

    const queuedBehindWork =
      this.activeGlobal >= this.maxConcurrency ||
      lockKeys.some((key) => this.activeLocks.has(key)) ||
      this.pending.some((item) => item.lockKeys.some((k) => lockKeys.includes(k)));

    const promise = new Promise<T>((resolve, reject) => {
      this.pending.push({
        botConfigId,
        sessionKey,
        lockKeys,
        fn,
        resolve,
        reject,
      });
      this.incrementMap(this.queuedByBot, botConfigId, 1);
      this.emitBotStats(botConfigId);
      this.schedule();
    });

    return { promise, queuedBehindWork };
  }

  isKeyBusy(key: string): boolean {
    if (!key) return false;
    return (
      this.activeLocks.has(key) ||
      this.pending.some((item) => item.lockKeys.includes(key))
    );
  }

  getBotStats(botConfigId: string): { activeTasks: number; queuedTasks: number } {
    return {
      activeTasks: this.activeByBot.get(botConfigId) ?? 0,
      queuedTasks: this.queuedByBot.get(botConfigId) ?? 0,
    };
  }

  getGlobalStats(): { active: number; queued: number; maxConcurrency: number } {
    return {
      active: this.activeGlobal,
      queued: this.pending.length,
      maxConcurrency: this.maxConcurrency,
    };
  }

  private schedule(): void {
    while (this.activeGlobal < this.maxConcurrency) {
      const nextIndex = this.pending.findIndex((task) =>
        task.lockKeys.every((key) => !this.activeLocks.has(key))
      );
      if (nextIndex === -1) {
        return;
      }

      const [task] = this.pending.splice(nextIndex, 1);
      this.incrementMap(this.queuedByBot, task.botConfigId, -1);
      this.incrementMap(this.activeByBot, task.botConfigId, 1);
      this.activeGlobal += 1;
      for (const key of task.lockKeys) {
        this.activeLocks.add(key);
      }
      this.emitBotStats(task.botConfigId);

      void this.runTask(task);
    }
  }

  private async runTask<T>(task: QueuedTask<T>): Promise<void> {
    try {
      const result = await task.fn();
      task.resolve(result);
    } catch (err) {
      task.reject(err);
    } finally {
      this.activeGlobal = Math.max(0, this.activeGlobal - 1);
      for (const key of task.lockKeys) {
        this.activeLocks.delete(key);
      }
      this.incrementMap(this.activeByBot, task.botConfigId, -1);
      this.emitBotStats(task.botConfigId);
      this.schedule();
    }
  }

  private incrementMap(map: Map<string, number>, key: string, delta: number): void {
    const next = Math.max(0, (map.get(key) ?? 0) + delta);
    if (next === 0) {
      map.delete(key);
    } else {
      map.set(key, next);
    }
  }

  private emitBotStats(botConfigId: string): void {
    if (!this.onBotStatsChange) return;
    const stats = this.getBotStats(botConfigId);
    this.onBotStatsChange(botConfigId, stats.activeTasks, stats.queuedTasks);
  }
}
