import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AdminAuditLogRowSchema,
  AtifTrajectoryRowSchema,
  CasAssetVersionRowSchema,
  DecisionGateLogRowSchema,
  ExternalRewardEventRowSchema,
  noopLogger,
  type AdminAuditLogRow,
  type AtifTrajectoryRow,
  type CasAssetVersionRow,
  type DecisionGateLogRow,
  type ExternalRewardEventRow,
  type KernelLogger,
} from "@memforge/contracts";
import { ClickHouseAtifSink } from "./clickhouse-sink.js";
import { formatClickHouseUtc } from "./format.js";
import { JsonlAtifSink, MemoryAtifSink } from "./jsonl-sink.js";
import type { AdminAuditQueryOptions, LedgerSink, LedgerSinkConfig, LedgerSinkStats } from "./types.js";

export type AtifTrajectoryInput = Omit<AtifTrajectoryRow, "created_at" | "as_of_ts"> & {
  readonly as_of_ts?: string | Date;
  readonly created_at?: string | Date;
};

export type DecisionGateLogInput = Omit<DecisionGateLogRow, "created_at"> & {
  readonly created_at?: string | Date;
};

export type ExternalRewardEventInput = Omit<ExternalRewardEventRow, "event_ts" | "ingested_at"> & {
  readonly event_ts?: string | Date;
  readonly ingested_at?: string | Date;
};

export type CasAssetVersionInput = Omit<CasAssetVersionRow, "created_at"> & {
  readonly created_at?: string | Date;
};

export type AdminAuditLogInput = Omit<AdminAuditLogRow, "created_at"> & {
  readonly created_at?: string | Date;
};

function normalizeTs(value: string | Date | undefined): string {
  if (value === undefined) return formatClickHouseUtc(new Date());
  if (value instanceof Date) return formatClickHouseUtc(value);
  return value;
}

export class AtifLedgerWriter {
  constructor(
    readonly sink: LedgerSink,
    private readonly logger: KernelLogger = noopLogger,
  ) {}

  static fromConfig(config: LedgerSinkConfig, logger: KernelLogger = noopLogger): AtifLedgerWriter {
    switch (config.kind) {
      case "clickhouse":
        return new AtifLedgerWriter(
          new ClickHouseAtifSink({
            url: config.url,
            database: config.database,
            ...(config.username !== undefined ? { username: config.username } : {}),
            ...(config.password !== undefined ? { password: config.password } : {}),
            ...(config.flushIntervalMs !== undefined ? { flushIntervalMs: config.flushIntervalMs } : {}),
            ...(config.flushThreshold !== undefined ? { flushThreshold: config.flushThreshold } : {}),
            ...(config.maxBufferPerTable !== undefined ? { maxBufferPerTable: config.maxBufferPerTable } : {}),
            ...(config.requestTimeoutMs !== undefined ? { requestTimeoutMs: config.requestTimeoutMs } : {}),
            logger,
          }),
          logger,
        );
      case "jsonl":
        return new AtifLedgerWriter(new JsonlAtifSink({ directory: config.directory }), logger);
      case "memory":
        return new AtifLedgerWriter(new MemoryAtifSink(), logger);
      default: {
        const _exhaustive: never = config;
        throw new Error(`Unsupported ledger sink config: ${String(_exhaustive)}`);
      }
    }
  }

  /**
   * Dual-mode factory driven by environment variables:
   * - If `MEMFORGE_CLICKHOUSE_URL` is non-empty, connects real ClickHouse sink.
   * - Otherwise falls back to local JSONL sink under `fallbackDir` (default `<repoRoot>/data/ledger`).
   */
  static fromEnv(opts: {
    env?: Readonly<Record<string, string | undefined>>;
    fallbackDir: string;
    logger?: KernelLogger;
  }): AtifLedgerWriter {
    const env = opts.env ?? process.env;
    const logger = opts.logger ?? noopLogger;
    const chUrl = env.MEMFORGE_CLICKHOUSE_URL?.trim();
    if (chUrl) {
      const database = env.MEMFORGE_CLICKHOUSE_DATABASE?.trim() || "memforge";
      const username = env.MEMFORGE_CLICKHOUSE_USER?.trim() || "default";
      const password = env.MEMFORGE_CLICKHOUSE_PASSWORD ?? "";
      logger.info("ledger.mode_selected", { kind: "clickhouse", database });
      return AtifLedgerWriter.fromConfig(
        { kind: "clickhouse", url: chUrl, database, username, password },
        logger,
      );
    }

    const dir = env.MEMFORGE_LEDGER_DIR?.trim() || opts.fallbackDir;
    logger.info("ledger.mode_selected", { kind: "jsonl", directory: path.resolve(dir) });
    return AtifLedgerWriter.fromConfig({ kind: "jsonl", directory: dir }, logger);
  }

  async ensureSchemaFromFile(ddlSqlPath: string): Promise<void> {
    if (!this.sink.ensureSchema) return;
    const ddl = readFileSync(ddlSqlPath, "utf8");
    await this.sink.ensureSchema(ddl);
  }

  recordTrajectory(input: AtifTrajectoryInput): AtifTrajectoryRow {
    const validated = AtifTrajectoryRowSchema.parse({
      ...input,
      as_of_ts: normalizeTs(input.as_of_ts),
      created_at: normalizeTs(input.created_at),
    });
    this.sink.enqueue("atif_trajectories", validated);
    return validated;
  }

  recordDecisionGate(input: DecisionGateLogInput): DecisionGateLogRow {
    const validated = DecisionGateLogRowSchema.parse({
      ...input,
      created_at: normalizeTs(input.created_at),
    });
    this.sink.enqueue("decision_gate_logs", validated);
    return validated;
  }

  recordExternalReward(input: ExternalRewardEventInput): ExternalRewardEventRow {
    const validated = ExternalRewardEventRowSchema.parse({
      ...input,
      event_ts: normalizeTs(input.event_ts),
      ingested_at: normalizeTs(input.ingested_at),
    });
    this.sink.enqueue("external_reward_events", validated);
    return validated;
  }

  recordCasAssetVersion(input: CasAssetVersionInput): CasAssetVersionRow {
    const validated = CasAssetVersionRowSchema.parse({
      ...input,
      created_at: normalizeTs(input.created_at),
    });
    this.sink.enqueue("cas_asset_versions", validated);
    return validated;
  }

  recordAdminAudit(input: AdminAuditLogInput): AdminAuditLogRow {
    const validated = AdminAuditLogRowSchema.parse({
      ...input,
      created_at: normalizeTs(input.created_at),
    });
    this.sink.enqueue("admin_audit_logs", validated);
    return validated;
  }

  async queryAdminAuditLogs(opts: AdminAuditQueryOptions = {}): Promise<readonly AdminAuditLogRow[] | null> {
    if (!this.sink.queryAdminAuditLogs) return null;
    return this.sink.queryAdminAuditLogs(opts);
  }

  async flush(): Promise<void> {
    await this.sink.flush();
  }

  async close(): Promise<void> {
    await this.sink.close();
    this.logger.debug("ledger.closed", { stats: this.sink.stats() });
  }

  stats(): LedgerSinkStats {
    return this.sink.stats();
  }
}
