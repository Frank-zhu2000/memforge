import { createHash } from "node:crypto";
import type { Sha256Hex } from "@memforge/contracts";

/**
 * Formats a JS Date into ClickHouse `DateTime64(3, 'UTC')` format:
 * `"YYYY-MM-DD HH:MM:SS.mmm"`.
 */
export function formatClickHouseUtc(date: Date = new Date()): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

export function sha256Hex(content: string): Sha256Hex {
  return createHash("sha256").update(content, "utf8").digest("hex") as Sha256Hex;
}

/**
 * Splits a multi-statement SQL DDL file (such as `shared/contracts/atif_ledger.sql`)
 * into executable statements while stripping single-line `--` comments.
 */
export function splitSqlStatements(ddlSql: string): string[] {
  const withoutComments = ddlSql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");

  return withoutComments
    .split(";")
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
}
