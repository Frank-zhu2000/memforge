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

const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;

interface LatencyHistogramState {
  readonly domain: string;
  readonly endpoint: string;
  readonly bucketCounts: number[];
  sum: number;
  count: number;
}

export class ProxyMetricsRegistry {
  private readonly counters = new Map<string, number>();
  private readonly latencyHistograms = new Map<string, LatencyHistogramState>();

  private bump(metric: string, labels: Record<string, string>, delta = 1): void {
    const key = `${metric}${formatLabels(labels)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + delta);
  }

  recordHttpRequest(domain: string, endpoint: string, status: number, durationMs: number): void {
    const clamped = Math.max(0, durationMs);
    this.bump("memforge_proxy_requests_total", { domain, endpoint, status: String(status) }, 1);

    const hKey = `${domain}::${endpoint}`;
    let hist = this.latencyHistograms.get(hKey);
    if (!hist) {
      hist = {
        domain,
        endpoint,
        bucketCounts: new Array<number>(LATENCY_BUCKETS_MS.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.latencyHistograms.set(hKey, hist);
    }
    for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
      if (clamped <= LATENCY_BUCKETS_MS[i]!) {
        hist.bucketCounts[i]! += 1;
      }
    }
    hist.sum += clamped;
    hist.count += 1;
  }

  /** Tracks per-domain base vs LoRA traffic split and token consumption for inner-flywheel ROI visibility. */
  recordLlmUsage(domain: string, routeMode: string, inputTokens: number, outputTokens: number): void {
    this.bump("memforge_proxy_route_requests_total", { domain, route_mode: routeMode }, 1);
    if (inputTokens > 0) {
      this.bump(
        "memforge_proxy_tokens_total",
        { domain, route_mode: routeMode, direction: "input" },
        Math.round(inputTokens),
      );
    }
    if (outputTokens > 0) {
      this.bump(
        "memforge_proxy_tokens_total",
        { domain, route_mode: routeMode, direction: "output" },
        Math.round(outputTokens),
      );
    }
  }

  recordDomainReload(status: "succeeded" | "failed"): void {
    this.bump("memforge_domain_reload_total", { status }, 1);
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
    readonly stateBackendKind?: string;
    readonly packGeneration?: number;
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
      "# HELP memforge_state_backend_info Active shared state backend for kernel multi-replica coordination",
      "# TYPE memforge_state_backend_info gauge",
      `memforge_state_backend_info{kind="${escapeLabel(gauges.stateBackendKind ?? "memory")}"} 1`,
      "# HELP memforge_domain_pack_generation Monotonic generation counter of hot-reloaded Domain Packs",
      "# TYPE memforge_domain_pack_generation gauge",
      `memforge_domain_pack_generation ${gauges.packGeneration ?? 1}`,
    ];

    if (this.latencyHistograms.size > 0) {
      lines.push(
        "# HELP memforge_proxy_request_duration_ms Proxy HTTP request duration histogram in milliseconds",
        "# TYPE memforge_proxy_request_duration_ms histogram",
      );
      const sortedHists = [...this.latencyHistograms.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      for (const [, h] of sortedHists) {
        const baseLabels = { domain: h.domain, endpoint: h.endpoint };
        for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
          lines.push(
            `memforge_proxy_request_duration_ms_bucket${formatLabels({ ...baseLabels, le: String(LATENCY_BUCKETS_MS[i]) })} ${h.bucketCounts[i]}`,
          );
        }
        lines.push(
          `memforge_proxy_request_duration_ms_bucket${formatLabels({ ...baseLabels, le: "+Inf" })} ${h.count}`,
        );
        lines.push(`memforge_proxy_request_duration_ms_sum${formatLabels(baseLabels)} ${h.sum}`);
        lines.push(`memforge_proxy_request_duration_ms_count${formatLabels(baseLabels)} ${h.count}`);
      }
    }

    for (const [series, value] of [...this.counters.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`${series} ${value}`);
    }
    return lines.join("\n") + "\n";
  }
}

export interface RecordedOtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly statusCode: 1 | 2;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

/**
 * Lightweight zero-dependency OpenTelemetry OTLP/HTTP JSON span exporter (`POST /v1/traces`).
 * Batches spans asynchronously with bounded memory and fail-soft delivery (never blocks hot path).
 */
export class OtlpSpanExporter {
  readonly enabled: boolean;
  private readonly endpoint: string;
  private readonly serviceName: string;
  private readonly headers: Record<string, string>;
  private readonly fetcher: typeof fetch;
  private readonly flushThreshold: number;
  private readonly maxBuffer: number;
  private readonly buffer: RecordedOtlpSpan[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private exportedCount = 0;

  constructor(opts: {
    readonly endpoint?: string;
    readonly serviceName?: string;
    readonly headers?: Record<string, string>;
    readonly fetcher?: typeof fetch;
    readonly flushThreshold?: number;
    readonly flushIntervalMs?: number;
    readonly maxBuffer?: number;
  } = {}) {
    const raw = (opts.endpoint ?? "").trim().replace(/\/+$/, "");
    this.endpoint = raw ? (raw.endsWith("/v1/traces") ? raw : `${raw}/v1/traces`) : "";
    this.enabled = this.endpoint.length > 0;
    this.serviceName = opts.serviceName ?? "memforge-kernel-proxy";
    this.headers = { "Content-Type": "application/json", ...(opts.headers ?? {}) };
    this.fetcher = opts.fetcher ?? globalThis.fetch.bind(globalThis);
    this.flushThreshold = Math.max(1, opts.flushThreshold ?? 50);
    this.maxBuffer = Math.max(this.flushThreshold, opts.maxBuffer ?? 1000);

    const intervalMs = opts.flushIntervalMs ?? 5_000;
    if (this.enabled && intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, intervalMs);
      this.timer.unref();
    }
  }

  static fromEnv(env: Readonly<Record<string, string | undefined>> = process.env): OtlpSpanExporter {
    const endpoint = (env.MEMFORGE_OTLP_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim();
    return new OtlpSpanExporter({ endpoint });
  }

  recordFromTraceparent(input: {
    readonly traceparent: string;
    readonly name: string;
    readonly startMs: number;
    readonly endMs: number;
    readonly httpStatus: number;
    readonly attributes: Readonly<Record<string, string | number | boolean>>;
  }): void {
    if (!this.enabled) return;
    const parts = input.traceparent.split("-");
    const traceId = parts[1] && /^[0-9a-f]{32}$/i.test(parts[1]) ? parts[1].toLowerCase() : randomBytes(16).toString("hex");
    const spanId = parts[2] && /^[0-9a-f]{16}$/i.test(parts[2]) ? parts[2].toLowerCase() : randomBytes(8).toString("hex");
    if (this.buffer.length >= this.maxBuffer) this.buffer.shift();
    this.buffer.push({
      traceId,
      spanId,
      name: input.name,
      startTimeUnixNano: String(BigInt(Math.max(0, Math.floor(input.startMs))) * 1_000_000n),
      endTimeUnixNano: String(BigInt(Math.max(0, Math.floor(input.endMs))) * 1_000_000n),
      statusCode: input.httpStatus >= 500 ? 2 : 1,
      attributes: input.attributes,
    });
    if (this.buffer.length >= this.flushThreshold) {
      void this.flush();
    }
  }

  async flush(): Promise<number> {
    if (!this.enabled || this.buffer.length === 0) return 0;
    const batch = this.buffer.splice(0, this.buffer.length);
    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: this.serviceName } }],
          },
          scopeSpans: [
            {
              scope: { name: "memforge.proxy" },
              spans: batch.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                name: s.name,
                kind: 2,
                startTimeUnixNano: s.startTimeUnixNano,
                endTimeUnixNano: s.endTimeUnixNano,
                status: { code: s.statusCode },
                attributes: Object.entries(s.attributes).map(([k, v]) => ({
                  key: k,
                  value:
                    typeof v === "number"
                      ? { intValue: String(Math.round(v)) }
                      : typeof v === "boolean"
                        ? { boolValue: v }
                        : { stringValue: v },
                })),
              })),
            },
          ],
        },
      ],
    };

    try {
      const resp = await this.fetcher(this.endpoint, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5_000),
      });
      if (resp.ok) {
        this.exportedCount += batch.length;
        return batch.length;
      }
    } catch {
      // Fail-soft: never block or throw on OTLP collector outage
    }
    return 0;
  }

  stats(): { enabled: boolean; queued: number; exported: number } {
    return { enabled: this.enabled, queued: this.buffer.length, exported: this.exportedCount };
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}
