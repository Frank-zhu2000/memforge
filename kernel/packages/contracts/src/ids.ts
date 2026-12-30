import { z } from "zod";

/** Branded identifier types validated at system boundaries. */
export type DomainId = string & { readonly __brand: "DomainId" };
export type RoleId = string & { readonly __brand: "RoleId" };
export type ScenarioId = string & { readonly __brand: "ScenarioId" };
export type TraceId = string & { readonly __brand: "TraceId" };
export type TurnId = string & { readonly __brand: "TurnId" };
export type Sha256Hex = string & { readonly __brand: "Sha256Hex" };

export const DOMAIN_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const DomainIdSchema = z
  .string()
  .regex(DOMAIN_ID_RE, "domain_id must match ^[a-z][a-z0-9_-]{1,31}$")
  .transform((val): DomainId => val as DomainId);

export const RoleIdSchema = z
  .string()
  .min(1)
  .max(64)
  .transform((val): RoleId => val as RoleId);

export const ScenarioIdSchema = z
  .string()
  .min(1)
  .max(64)
  .transform((val): ScenarioId => val as ScenarioId);

export const TraceIdSchema = z
  .string()
  .min(1)
  .max(128)
  .transform((val): TraceId => val as TraceId);

export const TurnIdSchema = z
  .string()
  .min(1)
  .max(128)
  .transform((val): TurnId => val as TurnId);

export const Sha256HexSchema = z
  .string()
  .regex(SHA256_HEX_RE, "must be a 64-char lowercase hex SHA-256")
  .transform((val): Sha256Hex => val as Sha256Hex);

export function parseDomainId(raw: unknown): DomainId {
  return DomainIdSchema.parse(raw);
}

export function isValidDomainId(raw: unknown): raw is DomainId {
  return typeof raw === "string" && DOMAIN_ID_RE.test(raw);
}
