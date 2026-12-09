import crypto from "node:crypto";
import type { DataStore } from "../store/data-store.js";
import type { PersistedSessionRecord } from "../types.js";

const SESSION_ID_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function isValidPiSessionId(sessionId: string): boolean {
  return SESSION_ID_REGEX.test(sessionId);
}

export function buildPiSessionId(
  botConfigId: string,
  chatId: string,
  generation: number
): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${botConfigId}\0${chatId}`)
    .digest("hex")
    .slice(0, 16);
  const safeGen = Math.max(1, Math.floor(generation));
  return `im-${hash}-g${safeGen}`;
}

export interface SessionManagerOptions {
  store?: DataStore;
  nowFn?: () => number;
}

export interface SessionResolution {
  sessionId: string;
  generation: number;
  rotated: boolean;
  isNew: boolean;
}

export class SessionManager {
  private readonly store?: DataStore;
  private readonly nowFn: () => number;
  private readonly sessions = new Map<string, PersistedSessionRecord>();

  constructor(options: SessionManagerOptions = {}) {
    this.store = options.store;
    this.nowFn = options.nowFn ?? (() => Date.now());
    if (this.store) {
      const loaded = this.store.loadSessionsState();
      for (const [key, rec] of Object.entries(loaded)) {
        if (rec && rec.botConfigId && rec.chatId && rec.sessionId) {
          this.sessions.set(key, rec);
        }
      }
    }
  }

  private makeKey(botConfigId: string, chatId: string): string {
    return `${botConfigId}::${chatId}`;
  }

  getOrCreateSession(
    botConfigId: string,
    chatId: string,
    idleMinutes = 30
  ): SessionResolution {
    const key = this.makeKey(botConfigId, chatId);
    const now = this.nowFn();
    const idleMs = Math.max(1, idleMinutes) * 60_000;
    const existing = this.sessions.get(key);

    if (!existing) {
      const generation = 1;
      const sessionId = buildPiSessionId(botConfigId, chatId, generation);
      const record: PersistedSessionRecord = {
        botConfigId,
        chatId,
        generation,
        sessionId,
        lastActiveAt: now,
      };
      this.sessions.set(key, record);
      this.persist();
      return { sessionId, generation, rotated: false, isNew: true };
    }

    if (now - existing.lastActiveAt > idleMs) {
      const generation = existing.generation + 1;
      const sessionId = buildPiSessionId(botConfigId, chatId, generation);
      const record: PersistedSessionRecord = {
        botConfigId,
        chatId,
        generation,
        sessionId,
        lastActiveAt: now,
      };
      this.sessions.set(key, record);
      this.persist();
      return { sessionId, generation, rotated: true, isNew: false };
    }

    existing.lastActiveAt = now;
    this.persist();
    return {
      sessionId: existing.sessionId,
      generation: existing.generation,
      rotated: false,
      isNew: false,
    };
  }

  touch(botConfigId: string, chatId: string): void {
    const key = this.makeKey(botConfigId, chatId);
    const existing = this.sessions.get(key);
    if (!existing) return;
    existing.lastActiveAt = this.nowFn();
    this.persist();
  }

  resetSession(botConfigId: string, chatId: string): SessionResolution {
    const key = this.makeKey(botConfigId, chatId);
    const now = this.nowFn();
    const existing = this.sessions.get(key);
    const generation = existing ? existing.generation + 1 : 1;
    const sessionId = buildPiSessionId(botConfigId, chatId, generation);
    const record: PersistedSessionRecord = {
      botConfigId,
      chatId,
      generation,
      sessionId,
      lastActiveAt: now,
    };
    this.sessions.set(key, record);
    this.persist();
    return {
      sessionId,
      generation,
      rotated: Boolean(existing),
      isNew: !existing,
    };
  }

  getSession(botConfigId: string, chatId: string): PersistedSessionRecord | undefined {
    const existing = this.sessions.get(this.makeKey(botConfigId, chatId));
    return existing ? { ...existing } : undefined;
  }

  rotateBotSessions(botConfigId: string): number {
    const now = this.nowFn();
    let rotatedCount = 0;

    for (const [key, rec] of this.sessions.entries()) {
      if (rec.botConfigId !== botConfigId) continue;
      const nextGeneration = rec.generation + 1;
      const nextSessionId = buildPiSessionId(botConfigId, rec.chatId, nextGeneration);
      this.sessions.set(key, {
        ...rec,
        generation: nextGeneration,
        sessionId: nextSessionId,
        lastActiveAt: now,
      });
      rotatedCount += 1;
    }

    if (rotatedCount > 0) {
      this.persist();
    }
    return rotatedCount;
  }

  private persist(): void {
    if (!this.store) return;
    const obj: Record<string, PersistedSessionRecord> = {};
    for (const [k, v] of this.sessions.entries()) {
      obj[k] = v;
    }
    this.store.saveSessionsState(obj);
  }
}
