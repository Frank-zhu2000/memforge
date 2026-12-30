import type { DecisionProviderDeps, DecisionProviderParams } from "../types.js";
import { SystemOneDecisionClient } from "./jev-client.js";

export const DEFAULT_HS_DECIDE_MODEL = "hs-decide-1-flash";

export interface LocalHsDecideOptions {
  readonly allowedHosts?: readonly string[];
  readonly loraVersion?: string;
  readonly requireApiKey?: boolean;
}

function parseLocalHsDecideOptions(raw: Record<string, unknown> | undefined): LocalHsDecideOptions {
  if (!raw) return {};
  const allowedHosts = Array.isArray(raw.allowedHosts)
    ? raw.allowedHosts.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : undefined;
  const loraVersion = typeof raw.loraVersion === "string" ? raw.loraVersion : undefined;
  const requireApiKey = typeof raw.requireApiKey === "boolean" ? raw.requireApiKey : undefined;
  return {
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    ...(loraVersion !== undefined ? { loraVersion } : {}),
    ...(requireApiKey !== undefined ? { requireApiKey } : {}),
  };
}

/**
 * Lightweight DecisionProvider adapter for open-weights Apache-2.0 `hs-decide-1-flash` (0.8B)
 * served via `hindsight-decision serve` (vLLM / MLX / Transformers) or Hindsight Inference.
 *
 * Uses the identical System One `/v1/systemone` wire protocol verified against Hindsight 1.3+.
 */
export class LocalHsDecideProvider extends SystemOneDecisionClient {
  constructor(params: DecisionProviderParams, deps: DecisionProviderDeps = {}) {
    const opts = parseLocalHsDecideOptions(params.options);
    super(
      {
        name: "local-hs-decide",
        endpoint: params.endpoint,
        apiKey: params.apiKey,
        model: params.model || DEFAULT_HS_DECIDE_MODEL,
        timeoutMs: params.timeoutMs,
        requireApiKey: opts.requireApiKey ?? false,
        ...(opts.allowedHosts !== undefined ? { allowedHosts: opts.allowedHosts } : {}),
        ...(opts.loraVersion !== undefined ? { loraVersion: opts.loraVersion } : {}),
      },
      deps,
    );
  }
}
