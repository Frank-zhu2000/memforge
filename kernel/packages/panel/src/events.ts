import { randomUUID } from "node:crypto";
import type { AdminAuditAction, AdminAuditLogRow } from "@memforge/contracts";
import type { SharedStateStore } from "@memforge/core";
import { formatClickHouseUtc, type AtifLedgerWriter } from "@memforge/ledger";
import type { PiiDefenseEngine } from "@memforge/pii-defense";

export type PanelSseEventType =
  | "connected"
  | "audit_log"
  | "refine_job"
  | "circuit_breaker"
  | "domain_reload";

export interface PanelSseEnvelope {
  readonly id: number;
  readonly type: PanelSseEventType;
  readonly timestamp: string;
  readonly data: Record<string, unknown>;
}

export function formatSseFrame(envelope: PanelSseEnvelope): string {
  return `id: ${envelope.id}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope.data)}\n\n`;
}

/**
 * Zero-dependency Server-Sent Events (SSE) broadcaster for `/panel`.
 * Keeps a bounded replay ring (`Last-Event-ID`) and guarantees clean unsubscribe on disconnect.
 */
export class PanelEventHub {
  private seq = 0;
  private readonly history: PanelSseEnvelope[] = [];
  private readonly subscribers = new Set<(frame: PanelSseEnvelope) => void>();
  private readonly maxHistory: number;

  constructor(opts: { readonly maxHistory?: number } = {}) {
    this.maxHistory = Math.max(20, opts.maxHistory ?? 100);
  }

  publish(type: PanelSseEventType, data: Record<string, unknown>): PanelSseEnvelope {
    this.seq += 1;
    const envelope: PanelSseEnvelope = {
      id: this.seq,
      type,
      timestamp: new Date().toISOString(),
      data,
    };
    this.history.push(envelope);
    while (this.history.length > this.maxHistory) {
      this.history.shift();
    }
    for (const listener of this.subscribers) {
      try {
        listener(envelope);
      } catch {
        // Isolate slow/closed subscriber failures
      }
    }
    return envelope;
  }

  subscribe(listener: (frame: PanelSseEnvelope) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  replayAfter(lastEventId: number): readonly PanelSseEnvelope[] {
    if (!Number.isFinite(lastEventId) || lastEventId <= 0) return [];
    return this.history.filter((e) => e.id > lastEventId);
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get latestEventId(): number {
    return this.seq;
  }
}

export interface RecordAdminAuditParams {
  readonly domainId: string;
  readonly action: AdminAuditAction;
  readonly actor: string;
  readonly targetId: string;
  readonly approvalRef?: string;
  readonly outcome: "succeeded" | "failed";
  readonly detail?: Record<string, unknown>;
}

/**
 * Immutable control-plane audit log recorder:
 * 1. Scrubs detail payload via `PiiDefenseEngine` (blocks/redacts raw secrets before storage)
 * 2. Appends immutably to `admin_audit_logs` in ClickHouse / JSONL ATIF ledger
 * 3. Mirrors recent entries into `SharedStateStore` for multi-replica panel visibility
 * 4. Broadcasts live `audit_log` frame on `PanelEventHub` SSE stream
 */
export class AdminAuditRecorder {
  private readonly recent: AdminAuditLogRow[] = [];
  private readonly seenIds = new Set<string>();
  private readonly maxRecent: number;
  private readonly pendingSharedWrites = new Set<Promise<void>>();

  constructor(
    private readonly deps: {
      readonly ledger: AtifLedgerWriter;
      readonly piiDefense: PiiDefenseEngine;
      readonly eventHub?: PanelEventHub;
      readonly stateStore?: SharedStateStore;
      readonly maxRecent?: number;
    },
  ) {
    this.maxRecent = Math.max(20, deps.maxRecent ?? 200);
  }

  record(params: RecordAdminAuditParams): AdminAuditLogRow {
    const rawDetail = params.detail ?? {};
    const domainScope = params.domainId !== "global" ? params.domainId : undefined;
    const screened = this.deps.piiDefense.screenJson(
      rawDetail,
      domainScope ? { domainId: domainScope } : undefined,
    );
    const safeDetailJson =
      screened.kind === "block"
        ? JSON.stringify({ redacted: true, blocked_rules: screened.blockedRules })
        : JSON.stringify(screened.ledgerValue);

    const row = this.deps.ledger.recordAdminAudit({
      audit_id: `aud-${randomUUID().slice(0, 12)}`,
      domain_id: params.domainId || "global",
      action: params.action,
      actor: params.actor.trim() || "panel-operator",
      target_id: params.targetId || "-",
      approval_ref: (params.approvalRef ?? "").trim(),
      outcome: params.outcome,
      detail_json: safeDetailJson,
      created_at: formatClickHouseUtc(),
    });

    this.seenIds.add(row.audit_id);
    this.recent.unshift(row);
    while (this.recent.length > this.maxRecent) {
      const removed = this.recent.pop();
      if (removed) this.seenIds.delete(removed.audit_id);
    }

    if (this.deps.stateStore) {
      const p = this.deps.stateStore
        .hset("panel:audit", row.audit_id, JSON.stringify(row))
        .catch(() => undefined)
        .finally(() => {
          this.pendingSharedWrites.delete(p);
        });
      this.pendingSharedWrites.add(p);
    }

    this.deps.eventHub?.publish("audit_log", { ...row });
    return row;
  }

  async hydrateFromSharedStore(): Promise<number> {
    if (!this.deps.stateStore) return 0;
    const raw = await this.deps.stateStore.hgetall("panel:audit");
    const loaded: AdminAuditLogRow[] = [];
    for (const jsonStr of Object.values(raw)) {
      try {
        const parsed = JSON.parse(jsonStr) as AdminAuditLogRow;
        if (parsed && typeof parsed.audit_id === "string" && !this.seenIds.has(parsed.audit_id)) {
          loaded.push(parsed);
        }
      } catch {
        // Ignore malformed entries
      }
    }
    loaded.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
    for (const row of loaded) {
      this.seenIds.add(row.audit_id);
      this.recent.push(row);
    }
    this.recent.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
    if (this.recent.length > this.maxRecent) {
      this.recent.length = this.maxRecent;
    }
    return loaded.length;
  }

  async flushSharedWrites(): Promise<void> {
    await Promise.allSettled([...this.pendingSharedWrites]);
  }

  list(opts: { readonly domainId?: string; readonly action?: string; readonly limit?: number } = {}): readonly AdminAuditLogRow[] {
    const limit = Math.max(1, Math.min(this.maxRecent, opts.limit ?? 50));
    const out: AdminAuditLogRow[] = [];
    for (const row of this.recent) {
      if (opts.domainId && row.domain_id !== opts.domainId) continue;
      if (opts.action && row.action !== opts.action) continue;
      out.push(row);
      if (out.length >= limit) break;
    }
    return out;
  }
}
