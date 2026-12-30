import { createHash, randomBytes } from "node:crypto";
import type { LedgerSinkStats } from "@memforge/ledger";

/**
 * Lightweight zero-dependency Prometheus metrics exporter (`GET /metrics`)
 * and W3C Trace Context (`traceparent`) helper for end-to-end distributed tracing.
 */

function escapeLabel(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  return "{" + entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",") + "}";
}

export function buildTraceparent(incoming: string | undefined, traceId: string): string {
  if (incoming && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i.test(incoming.trim())) {
    return incoming.trim().toLowerCase();
  }
  const traceHex = createHash("sha256").update(traceId, "utf8").digest("hex").slice(0, 32);
  const spanHex = randomBytes(8).toString("hex");
  return `00-${traceHex}-${spanHex}-01`;
}

export class ProxyMetricsRegistry {
  private readonly counters = new Map<string, number>();

  private bump(metric: string, labels: Record<string, string>, delta = 1): void {
    const key = `${metric}${formatLabels(labels)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + delta);
  }

  recordHttpRequest(domain: string, endpoint: string, status: number, durationMs: number): void {
    this.bump("memforge_proxy_requests_total", { domain, endpoint, status: String(status) }, 1);
    this.bump("memforge_proxy_request_duration_ms_sum", { domain, endpoint }, Math.max(0, durationMs));
    this.bump("memforge_proxy_request_duration_ms_count", { domain, endpoint }, 1);
  }

  recordPiiBlock(domain: string): void {
    this.bump("memforge_proxy_pii_blocks_total", { domain }, 1);
  }

  recordAuthReject(reason: string): void {
    this.bump("memforge_proxy_auth_rejects_total", { reason }, 1);
  }

  recordRateLimitReject(domain: string): void {
    this.bump("memforge_proxy_rate_limit_rejects_total", { domain }, 1);
  }

  recordRefineJob(domain: string, status: string): void {
    this.bump("memforge_refine_jobs_total", { domain, status }, 1);
  }

  recordCircuitBreakerTrip(domain: string, slot: string): void {
    this.bump("memforge_circuit_breaker_trips_total", { domain, slot }, 1);
  }

  renderPrometheus(gauges: {
    readonly ledger: LedgerSinkStats;
    readonly activeLoraRoutes: number;
    readonly refineQueue: { queued: number; running: number; succeeded: number; failed: number };
  }): string {
    const lines: string[] = [
      "# HELP memforge_ledger_rows_flushed Total rows flushed to ATIF ledger sink",
      "# TYPE memforge_ledger_rows_flushed gauge",
      `memforge_ledger_rows_flushed{kind="${escapeLabel(gauges.ledger.kind)}"} ${gauges.ledger.flushedRows}`,
      "# HELP memforge_ledger_rows_queued Currently buffered ATIF ledger rows",
      "# TYPE memforge_ledger_rows_queued gauge",
      `memforge_ledger_rows_queued{kind="${escapeLabel(gauges.ledger.kind)}"} ${gauges.ledger.queuedRows}`,
      "# HELP memforge_ledger_rows_dropped Dropped ATIF ledger rows on buffer overflow",
      "# TYPE memforge_ledger_rows_dropped counter",
      `memforge_ledger_rows_dropped{kind="${escapeLabel(gauges.ledger.kind)}"} ${gauges.ledger.droppedRows}`,
      "# HELP memforge_active_lora_routes Number of non-off LoRA canary/shadow/full routes",
      "# TYPE memforge_active_lora_routes gauge",
      `memforge_active_lora_routes ${gauges.activeLoraRoutes}`,
      "# HELP memforge_refine_queue_depth Current async refine queue depth by state",
      "# TYPE memforge_refine_queue_depth gauge",
      `memforge_refine_queue_depth{state="queued"} ${gauges.refineQueue.queued}`,
      `memforge_refine_queue_depth{state="running"} ${gauges.refineQueue.running}`,
      "# HELP memforge_refine_jobs_total Total completed async refine/consolidate jobs by status",
      "# TYPE memforge_refine_jobs_total counter",
      `memforge_refine_jobs_total{status="succeeded"} ${gauges.refineQueue.succeeded}`,
      `memforge_refine_jobs_total{status="failed"} ${gauges.refineQueue.failed}`,
    ];

    for (const [series, value] of [...this.counters.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`${series} ${value}`);
    }
    return lines.join("\n") + "\n";
  }
}
