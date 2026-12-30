import { noopLogger, type KernelLogger } from "@memforge/contracts";

/**
 * Write-side semantic kill switch (ported from TencentDB-Agent-Memory MIT extraction-gate.ts).
 * Permissive by default when omitted; explicit `enabled: false` or `extractors: []` disables writes.
 */
export interface ExtractionGateConfig {
  readonly enabled?: boolean;
  readonly extractors?: readonly string[];
}

export function isExtractionAllowed(
  config: ExtractionGateConfig | undefined,
  asset: string,
): boolean {
  if (!config) return true;
  if (config.enabled === false) return false;
  if (!Array.isArray(config.extractors)) return true;
  return config.extractors.includes(asset);
}

export function logExtractionSkipped(
  config: ExtractionGateConfig | undefined,
  asset: string,
  sessionId: string | undefined,
  logger: KernelLogger = noopLogger,
): void {
  if (isExtractionAllowed(config, asset)) return;
  const reason = !config
    ? "no-config"
    : config.enabled === false
      ? "disabled"
      : "not-in-extractors";
  logger.debug("extraction.skipped", {
    asset,
    session: sessionId && sessionId.length > 0 ? sessionId : "-",
    reason,
  });
}
