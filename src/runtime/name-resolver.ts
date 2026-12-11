import type {
  ChannelNameResolveRequest,
  ChannelNameResolveResult,
  InboundMessage,
} from "../channels/types.js";
import type { DataStore } from "../store/data-store.js";
import type { EntityNameRecord, NameEntityKind } from "../types.js";

export const DEFAULT_NAME_POSITIVE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_NAME_PERMISSION_DENIED_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_NAME_TRANSIENT_ERROR_TTL_MS = 3 * 60 * 1000; // 3 minutes
export const DEFAULT_NAME_UNSUPPORTED_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_BATCH_REFRESH_CONCURRENCY = 4;

export type PlatformEntityNameResolver = (
  botConfigId: string,
  request: ChannelNameResolveRequest
) => Promise<ChannelNameResolveResult>;

export interface NameResolverOptions {
  store: DataStore;
  resolveFromPlatform?: PlatformEntityNameResolver;
  positiveTtlMs?: number;
  permissionDeniedTtlMs?: number;
  transientErrorTtlMs?: number;
  unsupportedTtlMs?: number;
  now?: () => number;
}

export interface RefreshEntityOutcome {
  kind: NameEntityKind;
  id: string;
  previousName?: string;
  resolvedName?: string;
  displayName: string;
  changed: boolean;
  status: ChannelNameResolveResult["status"];
  detail?: string;
}

export interface BatchRefreshNamesResult {
  botConfigId: string;
  total: number;
  updated: number;
  unchanged: number;
  permissionDenied: number;
  unsupported: number;
  failed: number;
  items: RefreshEntityOutcome[];
}

function isUsableId(id: string | undefined): id is string {
  if (!id) return false;
  const trimmed = id.trim();
  return trimmed.length > 0 && trimmed !== "unknown" && trimmed !== "unknown-user" && trimmed !== "unknown-group";
}

export class NameResolver {
  private readonly store: DataStore;
  private resolveFromPlatform?: PlatformEntityNameResolver;
  private readonly positiveTtlMs: number;
  private readonly permissionDeniedTtlMs: number;
  private readonly transientErrorTtlMs: number;
  private readonly unsupportedTtlMs: number;
  private readonly now: () => number;

  private readonly inFlight = new Map<string, Promise<RefreshEntityOutcome>>();

  constructor(options: NameResolverOptions) {
    this.store = options.store;
    this.resolveFromPlatform = options.resolveFromPlatform;
    this.positiveTtlMs = options.positiveTtlMs ?? DEFAULT_NAME_POSITIVE_TTL_MS;
    this.permissionDeniedTtlMs =
      options.permissionDeniedTtlMs ?? DEFAULT_NAME_PERMISSION_DENIED_TTL_MS;
    this.transientErrorTtlMs =
      options.transientErrorTtlMs ?? DEFAULT_NAME_TRANSIENT_ERROR_TTL_MS;
    this.unsupportedTtlMs = options.unsupportedTtlMs ?? DEFAULT_NAME_UNSUPPORTED_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  setPlatformResolver(resolver: PlatformEntityNameResolver): void {
    this.resolveFromPlatform = resolver;
  }

  private makeKey(botConfigId: string, kind: NameEntityKind, id: string): string {
    return `${botConfigId}::${kind}::${id}`;
  }

  getDisplayName(
    botConfigId: string,
    kind: NameEntityKind,
    id: string,
    fallbackSnapshot?: string
  ): string | undefined {
    return this.store.resolveEntityDisplayName(botConfigId, kind, id, fallbackSnapshot);
  }

  setAlias(
    botConfigId: string,
    kind: NameEntityKind,
    id: string,
    alias: string
  ): { record: EntityNameRecord | null; displayName: string } {
    const trimmedId = id.trim();
    const record = this.store.setEntityAlias(botConfigId, kind, trimmedId, alias);
    const displayName =
      this.store.resolveEntityDisplayName(botConfigId, kind, trimmedId) || trimmedId;
    return { record, displayName };
  }

  clearBotFailureCache(botConfigId: string): number {
    return this.store.clearBotEntityNameFailures(botConfigId);
  }

  /**
   * Records a name carried directly by an inbound IM callback payload (e.g. DingTalk senderNick/conversationTitle).
   * Always updates immediately if the name changed; extends TTL lazily when unchanged.
   */
  recordCallbackName(
    botConfigId: string,
    kind: NameEntityKind,
    id: string,
    name: string | undefined
  ): void {
    if (!isUsableId(id)) return;
    const cleanName = name?.trim();
    if (!cleanName) return;

    const trimmedId = id.trim();
    const nowMs = this.now();
    const existing = this.store.getEntityNameRecord(botConfigId, kind, trimmedId);

    if (
      existing &&
      existing.resolvedName === cleanName &&
      existing.resolvedSource === "callback" &&
      !existing.lastFailureStatus &&
      typeof existing.expiresAt === "number" &&
      existing.expiresAt - nowMs > this.positiveTtlMs / 2
    ) {
      return;
    }

    this.store.upsertEntityNameRecord({
      ...(existing ?? {
        botConfigId,
        kind,
        id: trimmedId,
      }),
      resolvedName: cleanName,
      resolvedSource: "callback",
      resolvedAt: nowMs,
      expiresAt: nowMs + this.positiveTtlMs,
      lastFailureStatus: undefined,
      lastFailureDetail: undefined,
      failureRetryAfter: undefined,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }

  /**
   * Processes names on an inbound message without blocking message handling:
   * - Persists callback-provided names immediately;
   * - Schedules non-blocking SWR background resolution via platform OpenAPI when missing or TTL-expired.
   */
  observeInboundMessage(message: InboundMessage): void {
    const { botConfigId, chatType, chatId, userId, userName, chatName } = message;

    if (userName?.trim()) {
      this.recordCallbackName(botConfigId, "user", userId, userName);
    } else if (isUsableId(userId)) {
      this.ensureResolvedInBackground(botConfigId, "user", userId);
    }

    if (chatType === "group") {
      if (chatName?.trim()) {
        this.recordCallbackName(botConfigId, "group", chatId, chatName);
      } else if (isUsableId(chatId)) {
        this.ensureResolvedInBackground(botConfigId, "group", chatId);
      }
    }
  }

  /**
   * Triggers background resolution if the entity is missing or its positive/negative TTL has expired.
   * Returns true if a background lookup was scheduled, false if served from fresh cache.
   */
  ensureResolvedInBackground(
    botConfigId: string,
    kind: NameEntityKind,
    id: string
  ): boolean {
    if (!this.resolveFromPlatform || !isUsableId(id)) {
      return false;
    }

    const trimmedId = id.trim();
    const nowMs = this.now();
    const existing = this.store.getEntityNameRecord(botConfigId, kind, trimmedId);

    if (existing) {
      const hasFreshPositive =
        Boolean(existing.resolvedName) &&
        typeof existing.expiresAt === "number" &&
        nowMs < existing.expiresAt;
      if (hasFreshPositive) {
        return false;
      }

      const hasFreshNegative =
        typeof existing.failureRetryAfter === "number" && nowMs < existing.failureRetryAfter;
      if (hasFreshNegative) {
        return false;
      }
    }

    void this.fetchAndStore(botConfigId, kind, trimmedId).catch(() => {
      // Background refresh must never cause unhandled rejections
    });
    return true;
  }

  /**
   * Force-refreshes a single entity from the platform API, bypassing both positive and negative TTLs.
   */
  async refreshEntity(
    botConfigId: string,
    kind: NameEntityKind,
    id: string
  ): Promise<RefreshEntityOutcome> {
    const trimmedId = id.trim();
    if (!isUsableId(trimmedId)) {
      return {
        kind,
        id: trimmedId,
        displayName: trimmedId,
        changed: false,
        status: "unsupported",
        detail: "无效的实体 ID",
      };
    }
    return this.fetchAndStore(botConfigId, kind, trimmedId);
  }

  /**
   * Force-refreshes all known users & groups of a bot (or an explicit target subset).
   */
  async refreshBotEntities(
    botConfigId: string,
    explicitTargets?: Array<{ kind: NameEntityKind; id: string }>
  ): Promise<BatchRefreshNamesResult> {
    const targets = this.collectTargetsForBot(botConfigId, explicitTargets);
    const items: RefreshEntityOutcome[] = new Array(targets.length);

    let cursor = 0;
    const workerCount = Math.min(DEFAULT_BATCH_REFRESH_CONCURRENCY, Math.max(1, targets.length));

    const runWorker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const idx = cursor;
        cursor += 1;
        const target = targets[idx];
        items[idx] = await this.refreshEntity(botConfigId, target.kind, target.id);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    let updated = 0;
    let unchanged = 0;
    let permissionDenied = 0;
    let unsupported = 0;
    let failed = 0;

    for (const item of items) {
      if (item.status === "ok") {
        if (item.changed) updated += 1;
        else unchanged += 1;
      } else if (item.status === "permission_denied") {
        permissionDenied += 1;
      } else if (item.status === "unsupported") {
        unsupported += 1;
      } else {
        failed += 1;
      }
    }

    return {
      botConfigId,
      total: items.length,
      updated,
      unchanged,
      permissionDenied,
      unsupported,
      failed,
      items,
    };
  }

  private collectTargetsForBot(
    botConfigId: string,
    explicitTargets?: Array<{ kind: NameEntityKind; id: string }>
  ): Array<{ kind: NameEntityKind; id: string }> {
    const dedup = new Map<string, { kind: NameEntityKind; id: string }>();

    const add = (kind: NameEntityKind, id: string | undefined): void => {
      if (!isUsableId(id)) return;
      const trimmed = id.trim();
      const key = `${kind}::${trimmed}`;
      if (!dedup.has(key)) {
        dedup.set(key, { kind, id: trimmed });
      }
    };

    if (explicitTargets && explicitTargets.length > 0) {
      for (const t of explicitTargets) {
        add(t.kind, t.id);
      }
      return [...dedup.values()];
    }

    const facets = this.store.getRunLogFacets(botConfigId);
    for (const g of facets.groups) {
      add("group", g.chatId);
      for (const uid of g.users) {
        add("user", uid);
      }
    }
    for (const u of facets.users) {
      add("user", u.userId);
    }
    for (const rec of this.store.listEntityNameRecords(botConfigId)) {
      add(rec.kind, rec.id);
    }

    return [...dedup.values()];
  }

  private async fetchAndStore(
    botConfigId: string,
    kind: NameEntityKind,
    id: string
  ): Promise<RefreshEntityOutcome> {
    const key = this.makeKey(botConfigId, kind, id);
    const active = this.inFlight.get(key);
    if (active) {
      return active;
    }

    const promise = this.performFetchAndStore(botConfigId, kind, id).finally(() => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async performFetchAndStore(
    botConfigId: string,
    kind: NameEntityKind,
    id: string
  ): Promise<RefreshEntityOutcome> {
    const existing = this.store.getEntityNameRecord(botConfigId, kind, id);
    const previousName = existing?.resolvedName;

    if (!this.resolveFromPlatform) {
      const displayName =
        this.store.resolveEntityDisplayName(botConfigId, kind, id) || id;
      return {
        kind,
        id,
        previousName,
        resolvedName: previousName,
        displayName,
        changed: false,
        status: "unsupported",
        detail: "未配置平台名称解析器",
      };
    }

    let result: ChannelNameResolveResult;
    try {
      result = await this.resolveFromPlatform(botConfigId, { kind, id });
    } catch (err) {
      result = {
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    if (result.status === "ok") {
      const cleanName = result.name?.trim();
      if (cleanName) {
        const next = this.store.upsertEntityNameRecord({
          ...(existing ?? {
            botConfigId,
            kind,
            id,
          }),
          resolvedName: cleanName,
          resolvedSource: "api",
          resolvedAt: nowMs,
          expiresAt: nowMs + this.positiveTtlMs,
          lastFailureStatus: undefined,
          lastFailureDetail: undefined,
          failureRetryAfter: undefined,
          updatedAt: nowIso,
        });
        return {
          kind,
          id,
          previousName,
          resolvedName: next.resolvedName,
          displayName: next.alias || next.resolvedName || id,
          changed: cleanName !== previousName,
          status: "ok",
        };
      }

      // Platform returned ok without a name (e.g., unnamed group): back off briefly so we re-check later
      const next = this.store.upsertEntityNameRecord({
        ...(existing ?? {
          botConfigId,
          kind,
          id,
        }),
        lastFailureStatus: undefined,
        lastFailureDetail: result.detail,
        failureRetryAfter: nowMs + this.permissionDeniedTtlMs,
        updatedAt: nowIso,
      });
      return {
        kind,
        id,
        previousName,
        resolvedName: next.resolvedName,
        displayName: next.alias || next.resolvedName || id,
        changed: false,
        status: "ok",
        detail: result.detail,
      };
    }

    const retryTtl =
      result.status === "permission_denied"
        ? this.permissionDeniedTtlMs
        : result.status === "unsupported"
          ? this.unsupportedTtlMs
          : this.transientErrorTtlMs;

    // Preserve any existing resolvedName (stale-while-revalidate safety)
    const next = this.store.upsertEntityNameRecord({
      ...(existing ?? {
        botConfigId,
        kind,
        id,
      }),
      lastFailureStatus: result.status,
      lastFailureDetail: result.detail,
      failureRetryAfter: nowMs + retryTtl,
      updatedAt: nowIso,
    });

    return {
      kind,
      id,
      previousName,
      resolvedName: next.resolvedName,
      displayName: next.alias || next.resolvedName || id,
      changed: false,
      status: result.status,
      detail: result.detail,
    };
  }
}
