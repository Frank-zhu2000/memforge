/**
 * Length-aware safe fingerprinting (ported from Hindsight MIT memory_defense.py).
 * Never emits the raw secret; preserves short prefix/suffix for SIEM correlation.
 */
export function fingerprintValue(value: string): string {
  const n = value.length;
  if (n < 6) return "[redacted]";
  if (n <= 15) return `${value.slice(0, 2)}...${value.slice(-2)}`;
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}
