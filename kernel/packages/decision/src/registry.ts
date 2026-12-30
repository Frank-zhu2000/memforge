import { SystemOneDecisionClient } from "./providers/jev-client.js";
import { LocalHsDecideProvider } from "./providers/local-hs-decide.js";
import type {
  DecisionProvider,
  DecisionProviderDeps,
  DecisionProviderFactory,
  DecisionProviderParams,
} from "./types.js";

const BUILTIN_PROVIDERS: Record<string, DecisionProviderFactory> = {
  jev: (params, deps) =>
    new SystemOneDecisionClient(
      {
        name: "jev",
        endpoint: params.endpoint,
        apiKey: params.apiKey,
        model: params.model,
        timeoutMs: params.timeoutMs,
        requireApiKey: true,
      },
      deps,
    ),
  "local-hs-decide": (params, deps) => new LocalHsDecideProvider(params, deps),
};

const factories = new Map<string, DecisionProviderFactory>(Object.entries(BUILTIN_PROVIDERS));

export const DECISION_PROVIDER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export function registerDecisionProvider(
  name: string,
  factory: DecisionProviderFactory,
  opts: { override?: boolean } = {},
): void {
  if (!DECISION_PROVIDER_NAME_RE.test(name)) {
    throw new Error(`[decision] invalid provider name: ${JSON.stringify(name)}`);
  }
  if (factories.has(name) && !opts.override) {
    throw new Error(`[decision] provider already registered: ${name}`);
  }
  factories.set(name, factory);
}

export function resetDecisionProviders(): void {
  factories.clear();
  for (const [name, factory] of Object.entries(BUILTIN_PROVIDERS)) {
    factories.set(name, factory);
  }
}

export function listDecisionProviders(): string[] {
  return [...factories.keys()].sort();
}

export function hasDecisionProvider(name: string): boolean {
  return factories.has(name);
}

export function createDecisionProvider(
  name: string,
  params: DecisionProviderParams,
  deps: DecisionProviderDeps = {},
): DecisionProvider {
  const factory = factories.get(name);
  if (!factory) {
    throw new Error(
      `[decision] unknown provider "${name}"; available: ${listDecisionProviders().join(", ")}`,
    );
  }
  return factory(params, deps);
}
