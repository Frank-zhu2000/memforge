import { existsSync, readFileSync } from "node:fs";

/**
 * Loads an external `.env` file into `process.env` (without overwriting existing vars)
 * strictly in memory. Never logs, returns, or serializes raw values.
 */
export function loadEnvFileSafe(filePath: string | undefined): number {
  const trimmed = filePath?.trim();
  if (!trimmed || !existsSync(trimmed)) return 0;

  let loaded = 0;
  const lines = readFileSync(trimmed, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    let key = line.slice(0, eqIdx).trim();
    if (key.startsWith("export ")) key = key.slice(7).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined && process.env[key] !== "") continue;

    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
    loaded += 1;
  }
  return loaded;
}
