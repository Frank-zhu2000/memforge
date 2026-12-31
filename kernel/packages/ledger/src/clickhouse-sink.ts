import { createClient, type ClickHouseClient } from "@clickhouse/client";
import {
  AdminAuditActionSchema,
  AdminAuditLogRowSchema,
  ATIF_LEDGER_TABLES,
  noopLogger,
  type AdminAuditLogRow,
  type AtifLedgerTable,
  type KernelLogger,
} from "@memforge/contracts";
import { formatClickHouseUtc, splitSqlStatements } from "./format.js";
import type { AdminAuditQueryOptions, LedgerRowByTable, LedgerSink, LedgerSinkStats } from "./types.js";

/** Minimal subset of `@clickhouse/client` used by ClickHouseAtifSink (injectable for tests). */
export interface ClickHouseClientLike {
  command(params: { query: string }): Promise<unknown>;
  insert(params: {
    table: string;
    values: readonly Record<string, unknown>[];
    format: "JSONEachRow";
  }): Promise<unknown>;
  query?(params: {
    query: string;
    format: "JSONEachRow";
  }): Promise<{ json<T = Record<string, unknown>>(): Promise<T[]> }>;
  close(): Promise<void>;
}

function escapeSqlLiteral(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function toClickHouseTsOrNull(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return formatClickHouseUtc(d);
}

export interface ClickHouseAtifSinkOptions {
  readonly url: string;
  readonly database: string;
  readonly username?: string;
  readonly password?: string;
  readonly flushIntervalMs?: number;
  readonly flushThreshold?: number;
  readonly maxBufferPerTable?: number;
  readonly requestTimeoutMs?: number;
  readonly logger?: KernelLogger;
  /** Optional pre-built client for deterministic unit tests. */
  readonly client?: ClickHouseClientLike;
}

/**
 * ClickHouse async batch writer for the 4 MemForge ATIF ledger tables.
 * Preserves TencentDB-Agent-Memory's resilience guarantees:
 * - In-memory per-table buffer with size threshold + periodic timer flush
 * - Bounded buffer cap (drops oldest rows rather than OOMing the proxy)
 * - Retry requeue on transient network failures (error-silent on request hot path)
 * - Graceful shutdown flush via `close()`
 */
export class ClickHouseAtifSink implements LedgerSink {
  readonly kind = "clickhouse" as const;

  private readonly client: ClickHouseClientLike;
  private readonly ownsClient: boolean;
  private readonly logger: KernelLogger;
  private readonly flushThreshold: number;
  private readonly maxBufferPerTable: number;
  private readonly buffers: Record<AtifLedgerTable, Record<string, unknown>[]> = {
    atif_trajectories: [],
    decision_gate_logs: [],
    external_reward_events: [],
    cas_asset_versions: [],
    admin_audit_logs: [],
  };
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  private closed = false;
  private flushedRows = 0;
  private droppedRows = 0;
  private failedFlushes = 0;

  constructor(opts: ClickHouseAtifSinkOptions) {
    this.logger = opts.logger ?? noopLogger;
    this.flushThreshold = Math.max(1, opts.flushThreshold ?? 50);
    this.maxBufferPerTable = Math.max(this.flushThreshold, opts.maxBufferPerTable ?? 5_000);

    if (opts.client) {
      this.client = opts.client;
      this.ownsClient = false;
    } else {
      const chClient: ClickHouseClient = createClient({
        url: opts.url,
        database: opts.database,
        username: opts.username ?? "default",
        password: opts.password ?? "",
        request_timeout: opts.requestTimeoutMs ?? 10_000,
      });
      this.client = chClient;
      this.ownsClient = true;
    }

    const flushIntervalMs = opts.flushIntervalMs ?? 5_000;
    if (flushIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, flushIntervalMs);
      this.timer.unref();
    }
  }

  async ensureSchema(ddlSql: string): Promise<void> {
    const statements = splitSqlStatements(ddlSql);
    for (const stmt of statements) {
      await this.client.command({ query: stmt });
    }
    this.logger.info("ledger.clickhouse.schema_ensured", { statementCount: statements.length });
  }

  enqueue<T extends AtifLedgerTable>(table: T, row: LedgerRowByTable[T]): void {
    if (this.closed) return;
    const buf = this.buffers[table];
    if (buf.length >= this.maxBufferPerTable) {
      buf.shift();
      this.droppedRows += 1;
      this.logger.warn("ledger.clickhouse.buffer_overflow", {
        table,
        maxBufferPerTable: this.maxBufferPerTable,
        droppedRows: this.droppedRows,
      });
    }
    buf.push(row);
    if (buf.length >= this.flushThreshold) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const table of ATIF_LEDGER_TABLES) {
        const buf = this.buffers[table];
        if (buf.length === 0) continue;
        const batch = buf.splice(0, buf.length);
        try {
          await this.client.insert({
            table,
            values: batch,
            format: "JSONEachRow",
          });
          this.flushedRows += batch.length;
        } catch (err) {
          this.failedFlushes += 1;
          // Requeue failed batch at front while respecting maxBufferPerTable cap.
          const available = Math.max(0, this.maxBufferPerTable - buf.length);
          const toRequeue = batch.slice(Math.max(0, batch.length - available));
          const lost = batch.length - toRequeue.length;
          if (lost > 0) this.droppedRows += lost;
          buf.unshift(...toRequeue);
          this.logger.warn("ledger.clickhouse.flush_failed", {
            table,
            batchSize: batch.length,
            requeued: toRequeue.length,
            dropped: lost,
            error: (err as Error).message,
          });
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
    if (this.ownsClient) {
      await this.client.close();
    }
  }

  /** Parameter-validated read-only ClickHouse pagination query for long-term immutable audit history. */
  async queryAdminAuditLogs(opts: AdminAuditQueryOptions): Promise<readonly AdminAuditLogRow[]> {
    if (!this.client.query) return [];
    const clauses: string[] = [];
    if (opts.domainId) {
      if (!/^[a-z0-9_-]{1,64}$/i.test(opts.domainId)) {
        throw new Error(`Invalid domain_id filter: ${opts.domainId}`);
      }
      clauses.push(`domain_id = '${escapeSqlLiteral(opts.domainId)}'`);
    }
    if (opts.action) {
      const parsedAction = AdminAuditActionSchema.parse(opts.action);
      clauses.push(`action = '${escapeSqlLiteral(parsedAction)}'`);
    }
    if (opts.actor) {
      clauses.push(`actor = '${escapeSqlLiteral(opts.actor.slice(0, 128))}'`);
    }
    const sinceTs = toClickHouseTsOrNull(opts.sinceIso);
    if (sinceTs) clauses.push(`created_at >= '${sinceTs}'`);
    const untilTs = toClickHouseTsOrNull(opts.untilIso);
    if (untilTs) clauses.push(`created_at <= '${untilTs}'`);

    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
    const offset = Math.max(0, Math.min(100_000, Math.floor(opts.offset ?? 0)));
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql =
      `SELECT audit_id, domain_id, action, actor, target_id, approval_ref, outcome, detail_json, ` +
      `formatDateTime(created_at, '%Y-%m-%d %H:%i:%S.000', 'UTC') AS created_at ` +
      `FROM admin_audit_logs ${whereSql} ORDER BY created_at DESC, audit_id DESC LIMIT ${limit} OFFSET ${offset}`;

    const rs = await this.client.query({ query: sql, format: "JSONEachRow" });
    const rawRows = await rs.json<Record<string, unknown>>();
    const validated: AdminAuditLogRow[] = [];
    for (const row of rawRows) {
      const parsed = AdminAuditLogRowSchema.safeParse(row);
      if (parsed.success) validated.push(parsed.data);
    }
    return validated;
  }

  stats(): LedgerSinkStats {
    let queuedRows = 0;
    for (const table of ATIF_LEDGER_TABLES) {
      queuedRows += this.buffers[table].length;
    }
    return {
      kind: this.kind,
      queuedRows,
      flushedRows: this.flushedRows,
      droppedRows: this.droppedRows,
      failedFlushes: this.failedFlushes,
    };
  }
}
