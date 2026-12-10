import crypto from "node:crypto";
import { canonicalizeWorkspaceDir, type DataStore } from "../store/data-store.js";
import type { PersistedSessionRecord } from "../types.js";

const SESSION_ID_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function isValidPiSessionId(sessionId: string): boolean {
  return SESSION_ID_REGEX.test(sessionId);
}

export function buildWorkspaceSessionId(nowMs = Date.now()): string {
  const ts = Math.max(0, Math.floor(nowMs)).toString(36);
  const rand = crypto.randomBytes(6).toString("hex");
  return `s-${ts}-${rand}`;
}

export interface SessionManagerOptions {
  store?: DataStore;
  nowFn?: () => number;
}

export interface SessionResolution {
  sessionId: string;
  workspaceDir: string;
  isNew: boolean;
}

export type BindSessionResult =
  | {
      ok: true;
      alreadyBound: boolean;
      previousSessionId?: string;
      record: PersistedSessionRecord;
    }
  | {
      ok: false;
      reason: "invalid_session_id";
    }
  | {
      ok: false;
      reason: "occupied";
      occupiedBy: PersistedSessionRecord;
    };

export interface UnbindSessionResult {
  unbound: boolean;
  previousSessionId?: string;
}

interface BindCandidateSnapshot {
  workspaceDir: string;
  sessionIds: string[];
  updatedAt: number;
}

export class SessionManager {
  private readonly store?: DataStore;
  private readonly nowFn: () => number;
  private readonly bindings = new Map<string, PersistedSessionRecord>();
  private readonly bindCandidates = new Map<string, BindCandidateSnapshot>();

  constructor(options: SessionManagerOptions = {}) {
    this.store = options.store;
    this.nowFn = options.nowFn ?? (() => Date.now());
    if (this.store) {
      const loaded = this.store.loadSessionsState();
      for (const [key, rec] of Object.entries(loaded)) {
        if (
          rec &&
          typeof rec.botConfigId === "string" &&
          rec.botConfigId &&
          typeof rec.chatId === "string" &&
          rec.chatId &&
          typeof rec.workspaceDir === "string" &&
          rec.workspaceDir &&
          typeof rec.sessionId === "string" &&
          isValidPiSessionId(rec.sessionId)
        ) {
          const normalizedWorkspace = canonicalizeWorkspaceDir(rec.workspaceDir);
          const now = this.nowFn();
          this.bindings.set(key, {
            botConfigId: rec.botConfigId,
            chatId: rec.chatId,
            workspaceDir: normalizedWorkspace,
            sessionId: rec.sessionId,
            boundAt:
              typeof rec.boundAt === "number" && Number.isFinite(rec.boundAt)
                ? rec.boundAt
                : typeof rec.lastActiveAt === "number" && Number.isFinite(rec.lastActiveAt)
                  ? rec.lastActiveAt
                  : now,
            lastActiveAt:
              typeof rec.lastActiveAt === "number" && Number.isFinite(rec.lastActiveAt)
                ? rec.lastActiveAt
                : now,
          });
        }
      }
    }
  }

  private makeKey(botConfigId: string, chatId: string): string {
    return `${botConfigId}::${chatId}`;
  }

  private allocateUniqueSessionId(workspaceDir: string): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = buildWorkspaceSessionId(this.nowFn());
      if (!this.findSessionOwner(workspaceDir, candidate)) {
        return candidate;
      }
    }
    return `s-${crypto.randomBytes(10).toString("hex")}`;
  }

  getOrCreateSession(
    botConfigId: string,
    chatId: string,
    workspaceDir: string
  ): SessionResolution {
    const key = this.makeKey(botConfigId, chatId);
    const canonicalWorkspace = canonicalizeWorkspaceDir(workspaceDir);
    const now = this.nowFn();
    const existing = this.bindings.get(key);

    if (existing && existing.workspaceDir === canonicalWorkspace) {
      existing.lastActiveAt = now;
      this.persist();
      return {
        sessionId: existing.sessionId,
        workspaceDir: canonicalWorkspace,
        isNew: false,
      };
    }

    const sessionId = this.allocateUniqueSessionId(canonicalWorkspace);
    const record: PersistedSessionRecord = {
      botConfigId,
      chatId,
      workspaceDir: canonicalWorkspace,
      sessionId,
      boundAt: now,
      lastActiveAt: now,
    };
    this.bindings.set(key, record);
    this.persist();
    return {
      sessionId,
      workspaceDir: canonicalWorkspace,
      isNew: true,
    };
  }

  bindSession(
    botConfigId: string,
    chatId: string,
    workspaceDir: string,
    sessionId: string
  ): BindSessionResult {
    const trimmedId = sessionId.trim();
    if (!isValidPiSessionId(trimmedId)) {
      return { ok: false, reason: "invalid_session_id" };
    }

    const canonicalWorkspace = canonicalizeWorkspaceDir(workspaceDir);
    const key = this.makeKey(botConfigId, chatId);
    const now = this.nowFn();
    const existing = this.bindings.get(key);

    if (
      existing &&
      existing.workspaceDir === canonicalWorkspace &&
      existing.sessionId === trimmedId
    ) {
      existing.lastActiveAt = now;
      this.persist();
      return {
        ok: true,
        alreadyBound: true,
        previousSessionId: existing.sessionId,
        record: { ...existing },
      };
    }

    const owner = this.findSessionOwner(canonicalWorkspace, trimmedId);
    if (owner && (owner.botConfigId !== botConfigId || owner.chatId !== chatId)) {
      return {
        ok: false,
        reason: "occupied",
        occupiedBy: { ...owner },
      };
    }

    const record: PersistedSessionRecord = {
      botConfigId,
      chatId,
      workspaceDir: canonicalWorkspace,
      sessionId: trimmedId,
      boundAt: now,
      lastActiveAt: now,
    };
    this.bindings.set(key, record);
    this.persist();

    return {
      ok: true,
      alreadyBound: false,
      previousSessionId: existing?.sessionId,
      record: { ...record },
    };
  }

  unbindSession(botConfigId: string, chatId: string): UnbindSessionResult {
    const key = this.makeKey(botConfigId, chatId);
    const existing = this.bindings.get(key);
    if (!existing) {
      return { unbound: false };
    }
    this.bindings.delete(key);
    this.persist();
    return {
      unbound: true,
      previousSessionId: existing.sessionId,
    };
  }

  touch(botConfigId: string, chatId: string): void {
    const key = this.makeKey(botConfigId, chatId);
    const existing = this.bindings.get(key);
    if (!existing) return;
    existing.lastActiveAt = this.nowFn();
    this.persist();
  }

  getSession(
    botConfigId: string,
    chatId: string,
    workspaceDir?: string
  ): PersistedSessionRecord | undefined {
    const existing = this.bindings.get(this.makeKey(botConfigId, chatId));
    if (!existing) return undefined;
    if (workspaceDir !== undefined) {
      const canonicalWorkspace = canonicalizeWorkspaceDir(workspaceDir);
      if (existing.workspaceDir !== canonicalWorkspace) {
        return undefined;
      }
    }
    return { ...existing };
  }

  findSessionOwner(
    workspaceDir: string,
    sessionId: string
  ): PersistedSessionRecord | undefined {
    const canonicalWorkspace = canonicalizeWorkspaceDir(workspaceDir);
    for (const rec of this.bindings.values()) {
      if (rec.workspaceDir === canonicalWorkspace && rec.sessionId === sessionId) {
        return { ...rec };
      }
    }
    return undefined;
  }

  unbindBotSessions(botConfigId: string): number {
    let removedCount = 0;

    for (const [key, rec] of this.bindings.entries()) {
      if (rec.botConfigId !== botConfigId) continue;
      this.bindings.delete(key);
      this.bindCandidates.delete(key);
      removedCount += 1;
    }

    for (const key of this.bindCandidates.keys()) {
      if (key.startsWith(`${botConfigId}::`)) {
        this.bindCandidates.delete(key);
      }
    }

    if (removedCount > 0) {
      this.persist();
    }
    return removedCount;
  }

  setBindCandidates(
    botConfigId: string,
    chatId: string,
    workspaceDir: string,
    sessionIds: string[]
  ): void {
    const key = this.makeKey(botConfigId, chatId);
    this.bindCandidates.set(key, {
      workspaceDir: canonicalizeWorkspaceDir(workspaceDir),
      sessionIds: [...sessionIds],
      updatedAt: this.nowFn(),
    });
  }

  getBindCandidates(
    botConfigId: string,
    chatId: string,
    workspaceDir: string
  ): string[] | undefined {
    const snapshot = this.bindCandidates.get(this.makeKey(botConfigId, chatId));
    if (!snapshot) return undefined;
    if (snapshot.workspaceDir !== canonicalizeWorkspaceDir(workspaceDir)) {
      return undefined;
    }
    return [...snapshot.sessionIds];
  }

  private persist(): void {
    if (!this.store) return;
    const obj: Record<string, PersistedSessionRecord> = {};
    for (const [k, v] of this.bindings.entries()) {
      obj[k] = v;
    }
    this.store.saveSessionsState(obj);
  }
}
