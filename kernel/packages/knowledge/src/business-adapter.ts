import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { DomainId } from "@memforge/contracts";
import type { DomainPackRegistry } from "@memforge/domain-pack";
import type { BusinessAdapterHandler } from "./tool-gateway.js";

/**
 * Domain-agnostic Read-Only Business Adapter Router with Circuit Breaker & Local Pack Fallback.
 *
 * Resolution order for any declared `business-adapter` tool (zero domain hardcoding):
 * 1. Remote read-only HTTP GET endpoint from environment:
 *    - `MEMFORGE_BIZ_ADAPTER_<UPPER_TOOL_ID>_URL` (exact tool override), OR
 *    - `MEMFORGE_BIZ_ADAPTER_<UPPER_DOMAIN_ID>_URL` (domain read-replica base URL, appending `/<toolId>`)
 *    Protected by: strict GET-only method, SSRF host guard (`https:` / loopback / allowlist),
 *    bounded timeout (`timeoutMs`, default 3000ms), and per-tool circuit breaker (3 failures -> 30s open).
 * 2. Declarative local pack adapter fallback (`<packDir>/tools/adapters.py` exporting `<toolId>(params)`),
 *    discovered dynamically via `DomainPackRegistry` so local/dev/fallback runs work with zero hardcoding.
 */

interface CircuitState {
  consecutiveFailures: number;
  openedUntilMs: number;
}

export interface DeclarativeBusinessAdapterOptions {
  readonly registry: DomainPackRegistry;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetcher?: typeof fetch;
  readonly timeoutMs?: number;
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly allowLocalPackFallback?: boolean;
  readonly pythonCommand?: string;
}

function envKeySafe(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function isSafeEndpoint(rawUrl: string, allowedHosts: ReadonlySet<string>): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:") {
      const h = u.hostname.toLowerCase();
      return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]" || allowedHosts.has(h);
    }
    return false;
  } catch {
    return false;
  }
}

function flattenQueryParams(args: Record<string, unknown>): URLSearchParams {
  const sp = new URLSearchParams();
  const source =
    args.params && typeof args.params === "object" && !Array.isArray(args.params)
      ? (args.params as Record<string, unknown>)
      : args;
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      sp.set(k, String(v));
    } else {
      sp.set(k, JSON.stringify(v));
    }
  }
  return sp;
}

const PY_BRIDGE_RUNNER = [
  "import importlib.util, json, sys",
  "adapter_path, fn_name = sys.argv[1], sys.argv[2]",
  "payload = json.loads(sys.stdin.read() or '{}')",
  "spec = importlib.util.spec_from_file_location('memforge_pack_adapter', adapter_path)",
  "mod = importlib.util.module_from_spec(spec)",
  "spec.loader.exec_module(mod)",
  "fn = getattr(mod, fn_name)",
  "out = fn(payload)",
  "print(json.dumps(out, ensure_ascii=False))",
].join("\n");

export class DeclarativeBusinessAdapterRouter {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly allowLocalPackFallback: boolean;
  private readonly pythonCommand: string;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly circuits = new Map<string, CircuitState>();

  constructor(private readonly opts: DeclarativeBusinessAdapterOptions) {
    this.env = opts.env ?? process.env;
    this.fetcher = opts.fetcher ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = Math.max(200, opts.timeoutMs ?? 3_000);
    this.failureThreshold = Math.max(1, opts.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1_000, opts.cooldownMs ?? 30_000);
    this.allowLocalPackFallback = opts.allowLocalPackFallback ?? true;
    this.pythonCommand = opts.pythonCommand ?? (process.platform === "win32" ? "python" : "python3");
    this.allowedHosts = new Set(
      (this.env.MEMFORGE_BIZ_ADAPTER_ALLOWED_HOSTS ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
  }

  private resolveRemoteUrl(domainId: DomainId, toolId: string): { url: string; token: string } | null {
    const toolUrl = this.env[`MEMFORGE_BIZ_ADAPTER_${envKeySafe(toolId)}_URL`]?.trim();
    const domainUrl = this.env[`MEMFORGE_BIZ_ADAPTER_${envKeySafe(domainId)}_URL`]?.trim();
    const token =
      this.env[`MEMFORGE_BIZ_ADAPTER_${envKeySafe(toolId)}_TOKEN`]?.trim() ||
      this.env[`MEMFORGE_BIZ_ADAPTER_${envKeySafe(domainId)}_TOKEN`]?.trim() ||
      "";
    if (toolUrl) return { url: toolUrl.replace(/\/+$/, ""), token };
    if (domainUrl) return { url: `${domainUrl.replace(/\/+$/, "")}/${encodeURIComponent(toolId)}`, token };
    return null;
  }

  getCircuitStatus(domainId: string, toolId: string): { state: "closed" | "open"; failures: number } {
    const st = this.circuits.get(`${domainId}:${toolId}`);
    if (!st) return { state: "closed", failures: 0 };
    if (st.openedUntilMs > Date.now()) return { state: "open", failures: st.consecutiveFailures };
    return { state: "closed", failures: st.consecutiveFailures };
  }

  private recordFailure(key: string): void {
    const st = this.circuits.get(key) ?? { consecutiveFailures: 0, openedUntilMs: 0 };
    st.consecutiveFailures += 1;
    if (st.consecutiveFailures >= this.failureThreshold) {
      st.openedUntilMs = Date.now() + this.cooldownMs;
    }
    this.circuits.set(key, st);
  }

  private recordSuccess(key: string): void {
    this.circuits.set(key, { consecutiveFailures: 0, openedUntilMs: 0 });
  }

  private async runLocalPackAdapter(
    domainId: DomainId,
    toolId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    const pack = this.opts.registry.get(domainId);
    if (!pack) return null;
    const adapterFile = path.join(pack.packDir, "tools", "adapters.py");
    if (!existsSync(adapterFile)) return null;

    const paramsObj =
      args.params && typeof args.params === "object" && !Array.isArray(args.params)
        ? (args.params as Record<string, unknown>)
        : args;

    const tryRun = (cmd: string, cmdArgs: string[]): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const child = execFile(
          cmd,
          cmdArgs,
          {
            timeout: Math.max(this.timeoutMs, 8_000),
            env: {
              ...process.env,
              PYTHONIOENCODING: "utf-8",
              UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? "F:\\cache\\uv",
            },
          },
          (err, stdout, stderr) => {
            if (err) {
              reject(new Error(`${cmd} adapter failed: ${stderr.trim() || err.message}`));
              return;
            }
            try {
              const parsed = JSON.parse(stdout.trim()) as unknown;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                resolve(parsed as Record<string, unknown>);
              } else {
                resolve({ data: parsed });
              }
            } catch (parseErr) {
              reject(new Error(`Adapter returned invalid JSON: ${(parseErr as Error).message}`));
            }
          },
        );
        child.stdin?.end(JSON.stringify(paramsObj));
      });

    try {
      return await tryRun("uv", ["run", "--no-project", "python", "-c", PY_BRIDGE_RUNNER, adapterFile, toolId]);
    } catch {
      return await tryRun(this.pythonCommand, ["-c", PY_BRIDGE_RUNNER, adapterFile, toolId]);
    }
  }

  asHandler(): BusinessAdapterHandler {
    return async ({ domainId, toolId, args }) => {
      const key = `${domainId}:${toolId}`;
      const remote = this.resolveRemoteUrl(domainId, toolId);
      let fallbackReason = "";

      if (remote) {
        if (!isSafeEndpoint(remote.url, this.allowedHosts)) {
          throw new Error(`Business adapter URL rejected by SSRF guard for '${toolId}'`);
        }

        const circuit = this.getCircuitStatus(domainId, toolId);
        if (circuit.state === "open") {
          fallbackReason = "circuit_open";
        } else {
          try {
            const qs = flattenQueryParams(args).toString();
            const targetUrl = qs ? `${remote.url}?${qs}` : remote.url;
            const headers: Record<string, string> = { Accept: "application/json" };
            if (remote.token) headers.Authorization = `Bearer ${remote.token}`;

            const resp = await this.fetcher(targetUrl, {
              method: "GET",
              headers,
              signal: AbortSignal.timeout(this.timeoutMs),
            });
            if (!resp.ok) {
              throw new Error(`HTTP ${resp.status}`);
            }
            const data = (await resp.json()) as Record<string, unknown>;
            this.recordSuccess(key);
            return {
              ...data,
              _adapter_meta: {
                source: "remote_http",
                method: "GET",
                circuit_state: "closed",
              },
            };
          } catch (err) {
            this.recordFailure(key);
            fallbackReason = (err as Error).message;
          }
        }
      }

      if (this.allowLocalPackFallback) {
        const localRes = await this.runLocalPackAdapter(domainId, toolId, args);
        if (localRes !== null) {
          const circuit = this.getCircuitStatus(domainId, toolId);
          return {
            ...localRes,
            _adapter_meta: {
              source: "local_pack_adapter",
              circuit_state: circuit.state,
              ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
            },
          };
        }
      }

      throw new Error(
        fallbackReason
          ? `Business adapter '${toolId}' failed (${fallbackReason}) and no local fallback available`
          : `No business adapter endpoint or pack adapter found for '${domainId}/${toolId}'`,
      );
    };
  }
}
