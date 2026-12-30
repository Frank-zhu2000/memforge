import type { KernelLogger } from "@memforge/contracts";

/**
 * Decision Provider contract — wire-compatible with TencentDB-Agent-Memory (MIT)
 * `MemoryCore/src/core/decision/types.ts` and `MemoryProxy/src/decision/types.ts`,
 * extended with optional multimodal image assets for `hs-decide-1-flash-mm`.
 */

export interface ChoiceQuestion {
  type?: "choice";
  id: string;
  instructions: string;
  criteria: Record<string, string | null>;
}

export interface ChoiceAnswer {
  id: string;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface DecisionImageAsset {
  readonly type: "image";
  readonly format: "png" | "jpeg";
  readonly data_base64: string;
}

export interface DecisionRequestOptions {
  timeoutMs?: number;
  /** Optional named multimodal assets (supported by `hs-decide-1-flash-mm`). */
  assets?: Readonly<Record<string, DecisionImageAsset>>;
}

export type DecisionFailureReason =
  | "invalid_config"
  | "fetch_failed"
  | "http_error"
  | "non_json"
  | "invalid_response";

export class DecisionProviderError extends Error {
  constructor(
    readonly reason: DecisionFailureReason,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "DecisionProviderError";
  }
}

export interface DecisionProvider {
  readonly name: string;
  readonly model: string;
  readonly loraVersion?: string | undefined;
  readonly maxChoiceOptions: number;
  isUsable(): boolean;
  askChoices(
    state: string,
    questions: ChoiceQuestion[],
    opts?: DecisionRequestOptions,
  ): Promise<Map<string, ChoiceAnswer>>;
}

export interface DecisionProviderParams {
  endpoint: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  options?: Record<string, unknown>;
}

export interface DecisionProviderDeps {
  fetcher?: typeof fetch;
  logger?: KernelLogger;
}

export type DecisionProviderFactory = (
  params: DecisionProviderParams,
  deps: DecisionProviderDeps,
) => DecisionProvider;
