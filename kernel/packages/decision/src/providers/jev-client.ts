import { noopLogger, type KernelLogger } from "@memforge/contracts";
import {
  DecisionProviderError,
  type ChoiceAnswer,
  type ChoiceQuestion,
  type DecisionProvider,
  type DecisionRequestOptions,
} from "../types.js";

const TAG = "[jev-client]";
export const SYSTEM_ONE_MAX_CHOICE_OPTIONS = 255;

export interface SystemOneClientConfig {
  readonly name?: string;
  readonly endpoint: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly loraVersion?: string;
  readonly timeoutMs: number;
  /** Allow explicit internal/LAN hostnames (e.g. local GPU serving `hs-decide-1-flash`). */
  readonly allowedHosts?: readonly string[];
  readonly requireApiKey?: boolean;
}

/**
 * Shared System One (`/v1/systemone`) HTTP client powering both TypeSafe `jev`
 * and open-weights Apache-2.0 `hs-decide-1-flash` (0.8B).
 *
 * Security & latency invariants (ported from TencentDB-Agent-Memory MIT):
 * - Never logs raw `state`, `criteria`, or `apiKey` (metadata only)
 * - No automatic retries on hot path (single bounded timeout)
 * - Strict SSRF host policy (https, loopback, or explicit allowlist)
 */
export class SystemOneDecisionClient implements DecisionProvider {
  readonly name: string;
  readonly maxChoiceOptions = SYSTEM_ONE_MAX_CHOICE_OPTIONS;
  readonly loraVersion: string | undefined;

  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly modelName: string;
  private readonly defaultTimeoutMs: number;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly requireApiKey: boolean;
  private readonly fetcher: typeof fetch;
  private readonly logger: KernelLogger;

  constructor(
    config: SystemOneClientConfig,
    deps?: { fetcher?: typeof fetch; logger?: KernelLogger },
  ) {
    this.name = config.name ?? "jev";
    this.endpoint = normalizeSystemOneEndpoint(config.endpoint);
    this.apiKey = config.apiKey ?? "";
    this.modelName = config.model;
    this.loraVersion = config.loraVersion;
    this.defaultTimeoutMs = config.timeoutMs;
    this.allowedHosts = new Set((config.allowedHosts ?? []).map((h) => h.toLowerCase()));
    this.requireApiKey = config.requireApiKey ?? true;
    this.fetcher = deps?.fetcher ?? globalThis.fetch.bind(globalThis);
    this.logger = deps?.logger ?? noopLogger;
  }

  get model(): string {
    return this.modelName;
  }

  isUsable(): boolean {
    if (!this.endpoint || !this.modelName) return false;
    if (this.requireApiKey && !this.apiKey) return false;
    return true;
  }

  async askChoices(
    state: string,
    questions: ChoiceQuestion[],
    opts: DecisionRequestOptions = {},
  ): Promise<Map<string, ChoiceAnswer>> {
    if (!this.isUsable()) {
      throw new DecisionProviderError("invalid_config", `${TAG} provider '${this.name}' not configured`);
    }
    this.assertSafeEndpoint();
    if (questions.length === 0) {
      throw new DecisionProviderError("invalid_config", `${TAG} no questions provided`);
    }

    const questionMap: Record<string, unknown> = {};
    for (const q of questions) {
      const optionCount = Object.keys(q.criteria).length;
      if (optionCount === 0) {
        throw new DecisionProviderError("invalid_config", `${TAG} question ${q.id} has no criteria`);
      }
      if (optionCount > this.maxChoiceOptions) {
        throw new DecisionProviderError(
          "invalid_config",
          `${TAG} question ${q.id} has ${optionCount} options, exceeds ${this.maxChoiceOptions}`,
        );
      }
      if (q.id in questionMap) {
        throw new DecisionProviderError("invalid_config", `${TAG} duplicate question id ${q.id}`);
      }
      questionMap[q.id] = {
        type: "choice",
        instructions: q.instructions,
        criteria: q.criteria,
      };
    }

    const body: Record<string, unknown> = {
      model: this.modelName,
      state,
      questions: questionMap,
    };
    if (opts.assets && Object.keys(opts.assets).length > 0) {
      body.assets = opts.assets;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const host = this.endpointHost();
    const timeout = opts.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = Date.now();

    let resp: Response;
    try {
      resp = await this.fetcher(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      this.logger.warn("decision.call_failed", {
        provider: this.name,
        model: this.modelName,
        host,
        questionCount: questions.length,
        stateLen: state.length,
        latencyMs: Date.now() - startedAt,
        reason: "fetch_failed",
      });
      throw new DecisionProviderError(
        "fetch_failed",
        `${TAG} fetch failed (timeout=${timeout}ms): ${(err as Error).message}`,
      );
    }

    const latencyMs = Date.now() - startedAt;
    if (!resp.ok) {
      const snippet = (await resp.text().catch(() => "")).slice(0, 200);
      this.logger.warn("decision.call_failed", {
        provider: this.name,
        model: this.modelName,
        host,
        questionCount: questions.length,
        stateLen: state.length,
        latencyMs,
        status: resp.status,
        reason: "http_error",
      });
      throw new DecisionProviderError(
        "http_error",
        `${TAG} HTTP ${resp.status}: ${snippet}`,
        resp.status,
      );
    }

    let parsed: unknown;
    try {
      parsed = await resp.json();
    } catch (err) {
      throw new DecisionProviderError(
        "non_json",
        `${TAG} non-JSON response: ${(err as Error).message}`,
        resp.status,
      );
    }

    const answers = parseSystemOneAnswers(parsed);
    this.logger.info("decision.call_ok", {
      provider: this.name,
      model: this.modelName,
      host,
      questionCount: questions.length,
      stateLen: state.length,
      latencyMs,
      status: resp.status,
      answerCount: answers.size,
    });
    return answers;
  }

  private endpointHost(): string {
    try {
      return new URL(this.endpoint).hostname;
    } catch {
      return "invalid";
    }
  }

  private assertSafeEndpoint(): void {
    let url: URL;
    try {
      url = new URL(this.endpoint);
    } catch {
      throw new DecisionProviderError("invalid_config", `${TAG} invalid endpoint URL`);
    }
    const host = url.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    if (url.protocol === "https:") return;
    if (url.protocol === "http:" && (isLoopback || this.allowedHosts.has(host))) return;
    throw new DecisionProviderError(
      "invalid_config",
      `${TAG} endpoint must be https, http loopback, or an explicitly allowlisted host`,
    );
  }
}

export function normalizeSystemOneEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/v1/systemone")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/systemone`;
  return `${trimmed}/v1/systemone`;
}

function parseSystemOneAnswers(parsed: unknown): Map<string, ChoiceAnswer> {
  if (!parsed || typeof parsed !== "object") {
    throw new DecisionProviderError("invalid_response", `${TAG} unexpected response shape`);
  }
  const answers = (parsed as Record<string, unknown>).answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new DecisionProviderError("invalid_response", `${TAG} response missing 'answers' object`);
  }

  const out = new Map<string, ChoiceAnswer>();
  for (const [id, raw] of Object.entries(answers as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const probsRaw = rec.probabilities;
    let probabilities: Record<string, number> | undefined;
    if (probsRaw && typeof probsRaw === "object" && !Array.isArray(probsRaw)) {
      probabilities = {};
      for (const [k, v] of Object.entries(probsRaw as Record<string, unknown>)) {
        if (typeof v === "number") probabilities[k] = v;
      }
    }
    const answer: ChoiceAnswer = {
      id,
      ...(typeof rec.choice === "string" ? { choice: rec.choice } : {}),
      ...(probabilities !== undefined ? { probabilities } : {}),
      ...(typeof rec.confidence === "number" ? { confidence: rec.confidence } : {}),
    };
    out.set(id, answer);
  }
  return out;
}
