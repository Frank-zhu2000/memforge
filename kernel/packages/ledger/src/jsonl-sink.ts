import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ATIF_LEDGER_TABLES, type AtifLedgerTable } from "@memforge/contracts";
import type { LedgerRowByTable, LedgerSink, LedgerSinkStats } from "./types.js";

/**
 * Zero-Docker local JSONL WAL sink writing 1-to-1 ClickHouse-compatible JSONEachRow files
 * to `<directory>/<table_name>.jsonl` (e.g. `memforge/data/ledger/atif_trajectories.jsonl`).
 */
export class JsonlAtifSink implements LedgerSink {
  readonly kind = "jsonl" as const;

  private readonly dir: string;
  private readonly autoFlush: boolean;
  private readonly queues: Record<AtifLedgerTable, Record<string, unknown>[]> = {
    atif_trajectories: [],
    decision_gate_logs: [],
    external_reward_events: [],
    cas_asset_versions: [],
    admin_audit_logs: [],
  };
  private flushedRows = 0;
  private closed = false;

  constructor(opts: { directory: string; autoFlush?: boolean }) {
    this.dir = path.resolve(opts.directory);
    this.autoFlush = opts.autoFlush ?? true;
    mkdirSync(this.dir, { recursive: true });
  }

  filePathFor(table: AtifLedgerTable): string {
    return path.join(this.dir, `${table}.jsonl`);
  }

  enqueue<T extends AtifLedgerTable>(table: T, row: LedgerRowByTable[T]): void {
    if (this.closed) return;
    if (this.autoFlush) {
      appendFileSync(this.filePathFor(table), `${JSON.stringify(row)}\n`, "utf8");
      this.flushedRows += 1;
      return;
    }
    this.queues[table].push(row);
  }

  async flush(): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    for (const table of ATIF_LEDGER_TABLES) {
      const queue = this.queues[table];
      if (queue.length === 0) continue;
      const batch = queue.splice(0, queue.length);
      const payload = batch.map((row) => JSON.stringify(row)).join("\n") + "\n";
      appendFileSync(this.filePathFor(table), payload, "utf8");
      this.flushedRows += batch.length;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
  }

  readRows<T extends AtifLedgerTable>(table: T): LedgerRowByTable[T][] {
    const file = this.filePathFor(table);
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return lines.map((l) => JSON.parse(l) as LedgerRowByTable[T]);
  }

  stats(): LedgerSinkStats {
    let queuedRows = 0;
    for (const table of ATIF_LEDGER_TABLES) {
      queuedRows += this.queues[table].length;
    }
    return {
      kind: this.kind,
      queuedRows,
      flushedRows: this.flushedRows,
      droppedRows: 0,
      failedFlushes: 0,
    };
  }
}

export class MemoryAtifSink implements LedgerSink {
  readonly kind = "memory" as const;

  private readonly rows: Record<AtifLedgerTable, Record<string, unknown>[]> = {
    atif_trajectories: [],
    decision_gate_logs: [],
    external_reward_events: [],
    cas_asset_versions: [],
    admin_audit_logs: [],
  };

  enqueue<T extends AtifLedgerTable>(table: T, row: LedgerRowByTable[T]): void {
    this.rows[table].push(row);
  }

  async flush(): Promise<void> {
    // Already materialized in memory.
  }

  async close(): Promise<void> {}

  getRows<T extends AtifLedgerTable>(table: T): readonly LedgerRowByTable[T][] {
    return this.rows[table] as unknown as readonly LedgerRowByTable[T][];
  }

  stats(): LedgerSinkStats {
    let flushedRows = 0;
    for (const table of ATIF_LEDGER_TABLES) {
      flushedRows += this.rows[table].length;
    }
    return {
      kind: this.kind,
      queuedRows: 0,
      flushedRows,
      droppedRows: 0,
      failedFlushes: 0,
    };
  }
}
