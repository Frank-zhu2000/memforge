import { createHmac, timingSafeEqual } from "node:crypto";
import type { SharedStateStore } from "@memforge/core";

/**
 * Multi-Tenant Authentication (API Key + Stateless HS256 JWT) and Per-Domain RPM Rate Limiter.
 *
 * Security invariants:
 * - Zero friction when neither `MEMFORGE_AUTH_KEYS_JSON` nor `MEMFORGE_JWT_SECRET` is configured
 *   (trusted internal gateway / dev mode).
 * - When enabled, every `/v1/*` and `/v3/*` request MUST present a valid credential whose
 *   bound `(domains, teams, roles)` claims match the target request context — eliminating
 *   cross-tenant `X-MemForge-Domain` / `X-MemForge-Role` header spoofing.
 * - Never echoes raw secrets or bearer tokens in error messages or logs.
 */

export interface TenantKeyRecord {
  readonly key: string;
  readonly tenant_id: string;
  readonly domains: readonly string[];
  readonly teams?: readonly string[];
  readonly roles?: readonly string[];
  readonly rpm?: number;
}

export interface AuthenticatedPrincipal {
  readonly tenantId: string;
  readonly allowedDomains: readonly string[];
  readonly allowedTeams: readonly string[];
  readonly allowedRoles: readonly string[];
  readonly rpmLimit: number | null;
  readonly authKind: "open_dev" | "api_key" | "jwt_hs256";
}

export type AuthCheckResult =
  | { readonly ok: true; readonly principal: AuthenticatedPrincipal }
  | { readonly ok: false; readonly status: 401 | 403; readonly error: string; readonly message: string };

function base64UrlDecode(segment: string): Buffer {
  const pad = segment.length % 4 === 0 ? "" : "=".repeat(4 - (segment.length % 4));
  return Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Signs a compact HS256 JWT for multi-tenant clients and tests (zero external dependencies). */
export function signTenantJwt(
  claims: {
    readonly sub: string;
    readonly domains: readonly string[];
    readonly teams?: readonly string[];
    readonly roles?: readonly string[];
    readonly rpm?: number;
    readonly exp?: number;
  },
  secret: string,
): string {
  const header = base64UrlEncode(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8"));
  const payload = base64UrlEncode(Buffer.from(JSON.stringify(claims), "utf8"));
  const sig = base64UrlEncode(createHmac("sha256", secret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

function matchesScope(allowed: readonly string[], requested: string | undefined): boolean {
  if (!requested) return true;
  if (allowed.includes("*")) return true;
  return allowed.includes(requested);
}

export class TenantAuthGuard {
  readonly enabled: boolean;
  private readonly keys: readonly TenantKeyRecord[];
  private readonly jwtSecret: string;

  constructor(opts: { readonly apiKeys?: readonly TenantKeyRecord[]; readonly jwtSecret?: string } = {}) {
    this.keys = opts.apiKeys ?? [];
    this.jwtSecret = (opts.jwtSecret ?? "").trim();
    this.enabled = this.keys.length > 0 || this.jwtSecret.length > 0;
  }

  static fromEnv(env: Readonly<Record<string, string | undefined>> = process.env): TenantAuthGuard {
    const rawKeys = (env.MEMFORGE_AUTH_KEYS_JSON ?? "").trim();
    let apiKeys: TenantKeyRecord[] = [];
    if (rawKeys) {
      const parsed = JSON.parse(rawKeys) as unknown;
      if (Array.isArray(parsed)) {
        apiKeys = parsed.filter(
          (item): item is TenantKeyRecord =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).key === "string" &&
            typeof (item as Record<string, unknown>).tenant_id === "string" &&
            Array.isArray((item as Record<string, unknown>).domains),
        );
      }
    }
    const jwtSecret = (env.MEMFORGE_JWT_SECRET ?? "").trim();
    return new TenantAuthGuard({ apiKeys, jwtSecret });
  }

  private verifyApiKey(token: string): AuthenticatedPrincipal | null {
    const tokenBuf = Buffer.from(token, "utf8");
    for (const rec of this.keys) {
      const expectedBuf = Buffer.from(rec.key, "utf8");
      if (tokenBuf.length === expectedBuf.length && timingSafeEqual(tokenBuf, expectedBuf)) {
        return {
          tenantId: rec.tenant_id,
          allowedDomains: rec.domains,
          allowedTeams: rec.teams ?? ["*"],
          allowedRoles: rec.roles ?? ["*"],
          rpmLimit: typeof rec.rpm === "number" && rec.rpm > 0 ? rec.rpm : null,
          authKind: "api_key",
        };
      }
    }
    return null;
  }

  private verifyJwt(token: string, nowSec: number): AuthenticatedPrincipal | null {
    if (!this.jwtSecret) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [hdr, pay, sig] = parts as [string, string, string];
    try {
      const parsedHdr = JSON.parse(base64UrlDecode(hdr).toString("utf8")) as Record<string, unknown>;
      if (parsedHdr.alg !== "HS256") return null;

      const expectedSig = base64UrlEncode(
        createHmac("sha256", this.jwtSecret).update(`${hdr}.${pay}`).digest(),
      );
      const a = Buffer.from(sig, "utf8");
      const b = Buffer.from(expectedSig, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

      const claims = JSON.parse(base64UrlDecode(pay).toString("utf8")) as Record<string, unknown>;
      if (typeof claims.exp === "number" && claims.exp <= nowSec) return null;
      const domains = Array.isArray(claims.domains)
        ? claims.domains.filter((x): x is string => typeof x === "string")
        : [];
      if (domains.length === 0) return null;

      return {
        tenantId: typeof claims.sub === "string" && claims.sub ? claims.sub : "jwt-tenant",
        allowedDomains: domains,
        allowedTeams: Array.isArray(claims.teams)
          ? claims.teams.filter((x): x is string => typeof x === "string")
          : ["*"],
        allowedRoles: Array.isArray(claims.roles)
          ? claims.roles.filter((x): x is string => typeof x === "string")
          : ["*"],
        rpmLimit: typeof claims.rpm === "number" && claims.rpm > 0 ? claims.rpm : null,
        authKind: "jwt_hs256",
      };
    } catch {
      return null;
    }
  }

  authenticate(input: {
    readonly authorizationHeader?: string | undefined;
    readonly apiKeyHeader?: string | undefined;
    readonly requestedDomainId?: string | undefined;
    readonly requestedTeamId?: string | undefined;
    readonly requestedRoleId?: string | undefined;
    readonly nowSec?: number;
  }): AuthCheckResult {
    if (!this.enabled) {
      return {
        ok: true,
        principal: {
          tenantId: "local-dev",
          allowedDomains: ["*"],
          allowedTeams: ["*"],
          allowedRoles: ["*"],
          rpmLimit: null,
          authKind: "open_dev",
        },
      };
    }

    let token = (input.apiKeyHeader ?? "").trim();
    if (!token && input.authorizationHeader) {
      const m = /^Bearer\s+(.+)$/i.exec(input.authorizationHeader.trim());
      if (m?.[1]) token = m[1].trim();
    }
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: "missing_credentials",
        message: "Provide a valid X-MemForge-Api-Key or Authorization Bearer credential",
      };
    }

    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const principal = this.verifyApiKey(token) ?? this.verifyJwt(token, nowSec);
    if (!principal) {
      return {
        ok: false,
        status: 401,
        error: "invalid_credentials",
        message: "Credential signature invalid, expired, or unrecognized",
      };
    }

    if (!matchesScope(principal.allowedDomains, input.requestedDomainId)) {
      return {
        ok: false,
        status: 403,
        error: "tenant_scope_denied",
        message: `Tenant '${principal.tenantId}' is not authorized for domain '${input.requestedDomainId ?? ""}'`,
      };
    }
    if (!matchesScope(principal.allowedTeams, input.requestedTeamId)) {
      return {
        ok: false,
        status: 403,
        error: "tenant_scope_denied",
        message: `Tenant '${principal.tenantId}' is not authorized for team '${input.requestedTeamId ?? ""}'`,
      };
    }
    if (!matchesScope(principal.allowedRoles, input.requestedRoleId)) {
      return {
        ok: false,
        status: 403,
        error: "tenant_scope_denied",
        message: `Tenant '${principal.tenantId}' is not authorized for role '${input.requestedRoleId ?? ""}'`,
      };
    }

    return { ok: true, principal };
  }
}

export interface RateLimitVerdict {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterSec: number;
}

/** Sliding 60-second window per-(domain, tenant) RPM rate limiter (local or distributed via SharedStateStore). */
export class DomainRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly stateStore: SharedStateStore | undefined;
  readonly defaultRpmLimit: number;

  constructor(defaultRpmLimit = 0, opts?: { readonly stateStore?: SharedStateStore }) {
    this.defaultRpmLimit = Math.max(0, Math.floor(defaultRpmLimit));
    this.stateStore = opts?.stateStore;
  }

  static fromEnv(
    env: Readonly<Record<string, string | undefined>> = process.env,
    opts?: { readonly stateStore?: SharedStateStore },
  ): DomainRateLimiter {
    const raw = Number(env.MEMFORGE_DOMAIN_RPM_LIMIT ?? "0");
    return new DomainRateLimiter(Number.isFinite(raw) && raw > 0 ? raw : 0, opts);
  }

  /** Distributed cluster-wide check when Redis SharedStateStore is attached; fail-soft to local window. */
  async checkDistributed(input: {
    readonly domainId: string;
    readonly tenantId: string;
    readonly overrideRpm?: number | null;
    readonly nowMs?: number;
  }): Promise<RateLimitVerdict> {
    const limit = input.overrideRpm && input.overrideRpm > 0 ? input.overrideRpm : this.defaultRpmLimit;
    if (limit <= 0) {
      return { allowed: true, limit: 0, remaining: 0, retryAfterSec: 0 };
    }
    if (this.stateStore) {
      try {
        const res = await this.stateStore.checkSlidingWindow({
          key: `${input.domainId}::${input.tenantId}`,
          windowMs: 60_000,
          limit,
          ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
        });
        return {
          allowed: res.allowed,
          limit,
          remaining: res.allowed ? Math.max(0, limit - res.count) : 0,
          retryAfterSec: res.retryAfterSec,
        };
      } catch {
        // Fail-soft to local sliding window if Redis transiently blips
      }
    }
    return this.check(input);
  }

  check(input: {
    readonly domainId: string;
    readonly tenantId: string;
    readonly overrideRpm?: number | null;
    readonly nowMs?: number;
  }): RateLimitVerdict {
    const limit = input.overrideRpm && input.overrideRpm > 0 ? input.overrideRpm : this.defaultRpmLimit;
    if (limit <= 0) {
      return { allowed: true, limit: 0, remaining: 0, retryAfterSec: 0 };
    }

    const nowMs = input.nowMs ?? Date.now();
    const cutoff = nowMs - 60_000;
    const key = `${input.domainId}::${input.tenantId}`;
    const arr = (this.hits.get(key) ?? []).filter((t) => t > cutoff);

    if (arr.length >= limit) {
      this.hits.set(key, arr);
      const oldest = arr[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - nowMs) / 1000));
      return { allowed: false, limit, remaining: 0, retryAfterSec };
    }

    arr.push(nowMs);
    this.hits.set(key, arr);
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - arr.length),
      retryAfterSec: 0,
    };
  }
}

/**
 * Isolated Control Plane administrator guard protecting `/panel` and `/api/panel/*`.
 * Strictly separate from tenant business API keys (`MEMFORGE_AUTH_KEYS_JSON`).
 *
 * Accepts:
 * - `X-MemForge-Admin-Token: <token>`
 * - `Authorization: Bearer <token>`
 * - `Authorization: Basic <base64(user:token)>` (native browser Basic Auth dialog for `/panel`)
 */
export class PanelAdminAuthGuard {
  readonly enabled: boolean;
  private readonly adminToken: string;

  constructor(adminToken = "") {
    this.adminToken = adminToken.trim();
    this.enabled = this.adminToken.length > 0;
  }

  static fromEnv(env: Readonly<Record<string, string | undefined>> = process.env): PanelAdminAuthGuard {
    return new PanelAdminAuthGuard(env.MEMFORGE_PANEL_ADMIN_TOKEN ?? "");
  }

  private constantEquals(candidate: string): boolean {
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(this.adminToken, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  verify(input: {
    readonly authorizationHeader?: string | undefined;
    readonly adminTokenHeader?: string | undefined;
  }): boolean {
    if (!this.enabled) return true;

    const direct = (input.adminTokenHeader ?? "").trim();
    if (direct && this.constantEquals(direct)) return true;

    const auth = (input.authorizationHeader ?? "").trim();
    if (!auth) return false;

    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    if (bearer?.[1] && this.constantEquals(bearer[1].trim())) return true;

    const basic = /^Basic\s+(.+)$/i.exec(auth);
    if (basic?.[1]) {
      try {
        const decoded = Buffer.from(basic[1].trim(), "base64").toString("utf8");
        const colonIdx = decoded.indexOf(":");
        const password = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
        if (password && this.constantEquals(password)) return true;
      } catch {
        return false;
      }
    }

    return false;
  }
}
