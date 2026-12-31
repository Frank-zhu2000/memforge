import type {
  AdminAuditAction,
  AdminAuditLogRow,
  AtifLedgerTable,
  AtifTrajectoryRow,
  CasAssetVersionRow,
  DecisionGateLogRow,
  ExternalRewardEventRow,
} from "@memforge/contracts";

export interface AdminAuditQueryOptions {
  readonly domainId?: string;
  readonly action?: AdminAuditAction;
  readonly actor?: string;
  readonly sinceIso?: string;
  readonly untilIso?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface LedgerRowByTable {
  readonly atif_trajectories: AtifTrajectoryRow;
  readonly decision_gate_logs: DecisionGateLogRow;
  readonly external_reward_events: ExternalRewardEventRow;
  readonly cas_asset_versions: CasAssetVersionRow;
  readonly admin_audit_logs: AdminAuditLogRow;
}

export interface LedgerSinkStats {
  readonly kind: "clickhouse" | "jsonl" | "memory";
  readonly queuedRows: number;
  readonly flushedRows: number;
  readonly droppedRows: number;
  readonly failedFlushes: number;
}

export interface LedgerSink {
  readonly kind: "clickhouse" | "jsonl" | "memory";
  ensureSchema?(ddlSql: string): Promise<void>;
  enqueue<T extends AtifLedgerTable>(table: T, row: LedgerRowByTable[T]): void;
  queryAdminAuditLogs?(opts: AdminAuditQueryOptions): Promise<readonly AdminAuditLogRow[]>;
  flush(): Promise<void>;
  close(): Promise<void>;
  stats(): LedgerSinkStats;
}

export type LedgerSinkConfig =
  | {
      readonly kind: "clickhouse";
      readonly url: string;
      readonly database: string;
      readonly username?: string;
      readonly password?: string;
      readonly flushIntervalMs?: number;
      readonly flushThreshold?: number;
      readonly maxBufferPerTable?: number;
      readonly requestTimeoutMs?: number;
    }
  | {
      readonly kind: "jsonl";
      readonly directory: string;
    }
  | {
      readonly kind: "memory";
    };
