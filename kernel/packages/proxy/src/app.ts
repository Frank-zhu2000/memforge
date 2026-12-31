import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { noopLogger, type KernelLogger, type Sha256Hex } from "@memforge/contracts";
import {
  CasAssetStore,
  CasConflictError,
  CasPolicyError,
  createInitialMentalPage,
  HierarchicalMemoryStore,
  HttpOntologyRsiClient,
  LlmMemoryDistiller,
  OuterFlywheelOrchestrator,
  OuterFlywheelTriggerTracker,
  SkillRegistry,
  type AclVisibility,
  type CasAssetType,
  type DeltaPatchOp,
  type MemoryLayer,
  type MentalPageDocument,
  type MentalPageSection,
  type RefreshMode,
  type SharedStateStore,
} from "@memforge/core";
import {
  DeclarativeBusinessAdapterRouter,
  KnowledgeToolGateway,
  ToolGatewayError,
} from "@memforge/knowledge";
import { AdminAuditRecorder, mountMemoryPanelRoutes, PanelEventHub } from "@memforge/panel";
import {
  evaluateJevGate,
  type DecisionImageAsset,
  type DecisionProvider,
} from "@memforge/decision";
import {
  DomainIsolationError,
  DomainIsolationGuard,
  type DomainPackRegistry,
  type ResolvedDomainContext,
} from "@memforge/domain-pack";
import { formatClickHouseUtc, sha256Hex, type AtifLedgerWriter } from "@memforge/ledger";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import { LoraFallbackCircuitBreaker } from "./circuit-breaker.js";
import {
  isExtractionAllowed,
  logExtractionSkipped,
  type ExtractionGateConfig,
} from "./extraction-gate.js";
import { buildTraceparent, OtlpSpanExporter, ProxyMetricsRegistry } from "./metrics.js";
import { RefineJobQueue } from "./refine-queue.js";
import { ProxyRoutingTable, type RolloutStage } from "./routing.js";
import { DomainRateLimiter, PanelAdminAuthGuard, TenantAuthGuard, type PanelPrincipal, type PanelRole } from "./security.js";
import { parseUpstreamResponse } from "./sse-parser.js";

export interface MemForgeProxyConfig {
  readonly upstreamBaseUrl: string;
  readonly upstreamApiKey?: string;
  readonly registry: DomainPackRegistry;
  readonly piiDefense: PiiDefenseEngine;
  readonly ledger: AtifLedgerWriter;
  readonly casStore?: CasAssetStore;
  readonly memoryStore?: HierarchicalMemoryStore;
  readonly skillRegistry?: SkillRegistry;
  readonly toolGateway?: KnowledgeToolGateway;
  readonly triggerTracker?: OuterFlywheelTriggerTracker;
  readonly outerFlywheel?: OuterFlywheelOrchestrator;
  readonly memoryDistiller?: LlmMemoryDistiller;
  readonly ontologyRsiUrl?: string;
  readonly posttrainDir?: string;
  readonly decisionProvider?: DecisionProvider;
  readonly routingTable?: ProxyRoutingTable;
  readonly authGuard?: TenantAuthGuard;
  readonly adminAuthGuard?: PanelAdminAuthGuard;
  readonly panelAdminToken?: string;
  readonly stateStore?: SharedStateStore;
  readonly rateLimiter?: DomainRateLimiter;
  readonly metrics?: ProxyMetricsRegistry;
  readonly otlpExporter?: OtlpSpanExporter;
  readonly refineQueue?: RefineJobQueue;
  readonly eventHub?: PanelEventHub;
  readonly auditRecorder?: AdminAuditRecorder;
  readonly circuitBreaker?: LoraFallbackCircuitBreaker;
  readonly vllmUrl?: string;
  readonly vllmApiKey?: string;
  readonly circuitBreakerMinSamples?: number;
  readonly extraction?: ExtractionGateConfig;
  readonly fetcher?: typeof fetch;
  readonly logger?: KernelLogger;
}

function extractTextFromMessages(protocol: "openai" | "anthropic", body: Record<string, unknown>): string {
  const messages = body.messages;
  if (!Array.isArray(messages)) return "";
  const userParts: string[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const rec = msg as Record<string, unknown>;
    if (rec.role !== "user") continue;
    const content = rec.content;
    if (typeof content === "string") {
      userParts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
          userParts.push(String((block as Record<string, unknown>).text));
        }
      }
    }
  }
  if (userParts.length === 0 && protocol === "anthropic" && typeof body.system === "string") {
    return body.system;
  }
  return userParts.join("\n");
}

function extractPromptFingerprint(body: Record<string, unknown>): Sha256Hex {
  const systemText = typeof body.system === "string" ? body.system : "";
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemMsgs = messages
    .filter(
      (m): m is Record<string, unknown> =>
        Boolean(m) && typeof m === "object" && (m as Record<string, unknown>).role === "system",
    )
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
  return sha256Hex(`${systemText}\n${systemMsgs.join("\n")}`);
}

function injectMemorySystemContext(
  protocol: "openai" | "anthropic",
  body: Record<string, unknown>,
  contextBlock: string,
): Record<string, unknown> {
  if (!contextBlock.trim()) return body;
  if (protocol === "anthropic") {
    const existingSystem = typeof body.system === "string" ? body.system.trim() : "";
    const combined = existingSystem ? `${existingSystem}\n\n${contextBlock}` : contextBlock;
    return { ...body, system: combined };
  }
  const msgs = Array.isArray(body.messages) ? [...body.messages] : [];
  msgs.unshift({ role: "system", content: contextBlock });
  return { ...body, messages: msgs };
}

export function createMemForgeProxyApp(config: MemForgeProxyConfig): Hono {
  const app = new Hono();
  const logger = config.logger ?? noopLogger;
  const fetcher = config.fetcher ?? globalThis.fetch.bind(globalThis);
  const guard = new DomainIsolationGuard(config.registry);
  const stateStore = config.stateStore;
  const routingTable =
    config.routingTable ??
    new ProxyRoutingTable(guard, stateStore ? { stateStore } : undefined);
  const casStore =
    config.casStore ??
    new CasAssetStore({ ledger: config.ledger, ...(stateStore ? { stateStore } : {}) });
  const memoryStore =
    config.memoryStore ??
    new HierarchicalMemoryStore({
      piiDefense: config.piiDefense,
      isolationGuard: guard,
      ...(stateStore ? { stateStore } : {}),
    });
  const skillRegistry =
    config.skillRegistry ??
    new SkillRegistry({ casStore, piiDefense: config.piiDefense });

  const seedStarterSkills = (): void => {
    for (const pack of config.registry.list()) {
      for (const tpl of pack.roleTemplates.values()) {
        for (const sk of tpl.starter_skills) {
          const existing = casStore.getActive({
            domainId: pack.domainId,
            assetType: "skill",
            assetId: sk.skill_id,
          });
          if (existing) continue;
          try {
            skillRegistry.publishSkill({
              spec: {
                skillId: sk.skill_id,
                domainId: pack.domainId,
                name: sk.name,
                triggerBoundary: sk.trigger_boundary,
                instructionsMarkdown: sk.instructions_markdown,
                allowedRoles: [tpl.role_id],
              },
              expectedPrevSha256: "",
              evalRunId: "pack-seed",
              evalPassed: true,
              actor: "pack-loader",
              diffSummary: `seed starter skill from ${pack.domainId}/loadouts/${tpl.role_id}.yaml`,
            });
          } catch {
            // Skip if already seeded concurrently
          }
        }
      }
    }
  };
  seedStarterSkills();
  const defaultBizRouter = new DeclarativeBusinessAdapterRouter({
    registry: config.registry,
    fetcher,
  });
  const toolGateway =
    config.toolGateway ??
    new KnowledgeToolGateway({
      isolationGuard: guard,
      piiDefense: config.piiDefense,
      ...(config.ontologyRsiUrl ? { ontologyRsiUrl: config.ontologyRsiUrl } : {}),
      defaultBusinessAdapter: defaultBizRouter.asHandler(),
      fetcher,
    });
  const triggerTracker = config.triggerTracker ?? new OuterFlywheelTriggerTracker();
  const mentalPages = new Map<string, MentalPageDocument>();

  const ontologyRsiClient = config.ontologyRsiUrl
    ? new HttpOntologyRsiClient({ baseUrl: config.ontologyRsiUrl, fetcher })
    : undefined;

  const outerFlywheel =
    config.outerFlywheel ??
    (config.decisionProvider && ontologyRsiClient
      ? new OuterFlywheelOrchestrator({
          casStore,
          piiDefense: config.piiDefense,
          decisionProvider: config.decisionProvider,
          evalGate: ontologyRsiClient,
          traceFeedbackSink: ontologyRsiClient,
          ledger: config.ledger,
        })
      : undefined);

  const upstreamBase = config.upstreamBaseUrl.replace(/\/+$/, "");
  const authGuard = config.authGuard ?? TenantAuthGuard.fromEnv({});
  const adminAuthGuard = config.adminAuthGuard ?? PanelAdminAuthGuard.fromEnv({});
  const rateLimiter =
    config.rateLimiter ?? new DomainRateLimiter(0, stateStore ? { stateStore } : undefined);
  const metrics = config.metrics ?? new ProxyMetricsRegistry();
  const otlpExporter = config.otlpExporter ?? new OtlpSpanExporter();
  const eventHub = config.eventHub ?? new PanelEventHub();
  const auditRecorder =
    config.auditRecorder ??
    new AdminAuditRecorder({
      ledger: config.ledger,
      piiDefense: config.piiDefense,
      eventHub,
      ...(stateStore ? { stateStore } : {}),
    });
  const refineQueue =
    config.refineQueue ?? new RefineJobQueue(stateStore ? { stateStore } : undefined);
  refineQueue.setStatusListener((job) => {
    eventHub.publish("refine_job", { ...job });
  });

  const circuitBreaker =
    config.circuitBreaker ??
    new LoraFallbackCircuitBreaker({
      registry: config.registry,
      routingTable,
      casStore,
      ...(config.circuitBreakerMinSamples !== undefined
        ? { minWindowSamples: config.circuitBreakerMinSamples }
        : {}),
      ...(config.vllmUrl ? { vllmUrl: config.vllmUrl } : {}),
      ...(config.vllmApiKey ? { vllmApiKey: config.vllmApiKey } : {}),
      fetcher,
      onTrip: (ev) => {
        metrics.recordCircuitBreakerTrip(ev.domain_id, ev.slot_id);
        eventHub.publish("circuit_breaker", { ...ev });
        auditRecorder.record({
          domainId: ev.domain_id,
          action: "circuit_breaker_trip",
          actor: "auto-circuit-breaker",
          targetId: ev.slot_id,
          outcome: "succeeded",
          detail: {
            reason: ev.reason,
            target_model: ev.target_model,
            vllm_unload_status: ev.vllm_unload_status,
            refine_job_id: ev.refine_job_id,
          },
        });
        logger.warn("proxy.circuit_breaker_tripped", { ...ev });
      },
      enqueueRecoveryRefine: ({ domainId, slotId, reason, correctionText }) => {
        if (!outerFlywheel) return null;
        const pageId = `${domainId}-${slotId}-fallback-rules`;
        const pageKey = `${domainId}::${pageId}`;
        const baseline =
          mentalPages.get(pageKey) ??
          createInitialMentalPage({
            pageId,
            domainId,
            layer: "L3",
            title: pageId,
            sections: [{ id: "rules", title: "Active Rules", items: ["Baseline rule initialized"] }],
          });
        mentalPages.set(pageKey, baseline);
        const job = refineQueue.enqueue({ kind: "refine", domainId, pageId }, async () => {
          const item =
            correctionText.trim() || `Circuit-breaker fallback guardrail (${slotId}): ${reason}`;
          const res = await outerFlywheel.runRefinementCycle({
            domainId,
            triggerReason: "circuit_breaker_fallback",
            hardVerifiedSignal: true,
            isManualRefine: true,
            evidenceSummary: `Auto circuit-breaker triggered for ${slotId}: ${reason}. ${correctionText}`,
            baselinePage: baseline,
            assetType: "delta_page",
            refreshMode: "delta",
            deltaOps: [{ kind: "append_item", sectionId: "rules", item }],
            actor: "auto-circuit-breaker",
          });
          if (res.outcome === "promoted") {
            mentalPages.set(pageKey, res.updatedPage);
          }
          return { ...res };
        });
        return job.job_id;
      },
    });

  // Global security, per-domain RPM rate-limit, W3C traceparent, and Prometheus telemetry middleware
  app.use("/v1/*", async (c, next) => {
    const t0 = Date.now();
    const pathMatch = /^\/v1\/domains\/([^/]+)/.exec(c.req.path);
    const reqDomain = pathMatch?.[1] ?? c.req.header("x-memforge-domain")?.trim();
    const reqTeam = c.req.header("x-memforge-team-id")?.trim();
    const reqRole = c.req.header("x-memforge-role")?.trim();
    const traceId = c.req.header("x-memforge-trace-id")?.trim() || randomUUID();
    const traceparent = buildTraceparent(c.req.header("traceparent"), traceId);

    const auth = authGuard.authenticate({
      authorizationHeader: c.req.header("authorization"),
      apiKeyHeader: c.req.header("x-memforge-api-key"),
      requestedDomainId: reqDomain,
      requestedTeamId: reqTeam,
      requestedRoleId: reqRole,
    });
    if (!auth.ok) {
      metrics.recordAuthReject(auth.error);
      c.header("X-MemForge-Trace-Id", traceId);
      c.header("traceparent", traceparent);
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }

    const rate = await rateLimiter.checkDistributed({
      domainId: reqDomain || "global",
      tenantId: auth.principal.tenantId,
      overrideRpm: auth.principal.rpmLimit,
    });
    if (!rate.allowed) {
      metrics.recordRateLimitReject(reqDomain || "global");
      c.header("Retry-After", String(rate.retryAfterSec));
      c.header("X-MemForge-Trace-Id", traceId);
      c.header("traceparent", traceparent);
      return c.json(
        {
          error: "rate_limit_exceeded",
          domain_id: reqDomain || "global",
          limit_rpm: rate.limit,
          retry_after_sec: rate.retryAfterSec,
        },
        429,
      );
    }

    await next();
    const endMs = Date.now();
    c.header("X-MemForge-Trace-Id", traceId);
    c.header("traceparent", traceparent);
    const normalizedPath = c.req.path
      .replace(/^\/v1\/domains\/[^/]+/, "/v1/domains/:domain")
      .replace(/^\/v1\/jobs\/[^/]+$/, "/v1/jobs/:jobId");
    metrics.recordHttpRequest(reqDomain || "global", normalizedPath, c.res.status, endMs - t0);
    otlpExporter.recordFromTraceparent({
      traceparent,
      name: `${c.req.method} ${normalizedPath}`,
      startMs: t0,
      endMs,
      httpStatus: c.res.status,
      attributes: {
        "memforge.domain_id": reqDomain || "global",
        "memforge.tenant_id": auth.principal.tenantId,
        "http.status_code": c.res.status,
      },
    });
  });

  app.use("/v3/*", async (c, next) => {
    const t0 = Date.now();
    const reqDomain = c.req.header("x-memforge-domain")?.trim();
    const reqTeam = c.req.header("x-memforge-team-id")?.trim();
    const reqRole = c.req.header("x-memforge-role")?.trim();
    const traceId = c.req.header("x-memforge-trace-id")?.trim() || randomUUID();
    const traceparent = buildTraceparent(c.req.header("traceparent"), traceId);

    const auth = authGuard.authenticate({
      authorizationHeader: c.req.header("authorization"),
      apiKeyHeader: c.req.header("x-memforge-api-key"),
      requestedDomainId: reqDomain,
      requestedTeamId: reqTeam,
      requestedRoleId: reqRole,
    });
    if (!auth.ok) {
      metrics.recordAuthReject(auth.error);
      c.header("X-MemForge-Trace-Id", traceId);
      c.header("traceparent", traceparent);
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }

    await next();
    const endMs = Date.now();
    c.header("X-MemForge-Trace-Id", traceId);
    c.header("traceparent", traceparent);
    metrics.recordHttpRequest(reqDomain || "global", c.req.path, c.res.status, endMs - t0);
    otlpExporter.recordFromTraceparent({
      traceparent,
      name: `${c.req.method} ${c.req.path}`,
      startMs: t0,
      endMs,
      httpStatus: c.res.status,
      attributes: {
        "memforge.domain_id": reqDomain || "global",
        "memforge.tenant_id": auth.principal.tenantId,
        "http.status_code": c.res.status,
      },
    });
  });

  // Isolated Control Plane 3-Tier RBAC guard for `/panel` & `/api/panel/*`
  const panelPrincipals = new WeakMap<Request, PanelPrincipal>();
  const resolveRequiredPanelRole = (c: Context): PanelRole => {
    const method = c.req.method;
    const pathname = c.req.path;
    if (method === "GET" || method === "HEAD") return "viewer";
    if (pathname.endsWith("/hygiene/" + pathname.split("/")[4] + "/run") && c.req.query("dry_run") === "true") {
      return "viewer";
    }
    if (
      pathname.startsWith("/api/panel/posttrain/") ||
      pathname.startsWith("/api/panel/golden/")
    ) {
      return "approver";
    }
    return "admin";
  };

  const panelGuardMiddleware = async (c: Context, next: () => Promise<void>): Promise<Response | void> => {
    const requiredRole = resolveRequiredPanelRole(c);
    const check = adminAuthGuard.authorize(
      {
        authorizationHeader: c.req.header("authorization"),
        adminTokenHeader: c.req.header("x-memforge-admin-token"),
      },
      requiredRole,
    );
    if (!check.ok) {
      metrics.recordAuthReject(check.error);
      if (check.status === 401) {
        c.header("WWW-Authenticate", 'Basic realm="MemForge Control Panel"');
      }
      if (c.req.path.startsWith("/api/")) {
        return c.json({ error: check.error, message: check.message, required_role: requiredRole }, check.status);
      }
      return c.text(check.message, check.status);
    }
    panelPrincipals.set(c.req.raw, check.principal);
    await next();
  };
  app.use("/panel", panelGuardMiddleware);
  app.use("/api/panel/*", panelGuardMiddleware);

  const latestHygieneByDomain = new Map<string, Record<string, unknown>>();

  // Mount MemoryPanel UI (`/panel`) & Control Plane API (`/api/panel/*`)
  mountMemoryPanelRoutes(app, {
    registry: config.registry,
    piiDefense: config.piiDefense,
    ledger: config.ledger,
    casStore,
    memoryStore,
    skillRegistry,
    eventHub,
    auditRecorder,
    resolvePanelPrincipal: (c) =>
      panelPrincipals.get(c.req.raw) ?? { actor: "local-dev", role: "admin" },
    stateBackendKind: stateStore?.kind ?? "memory",
    listLoraRoutes: () => routingTable.listRoutes(),
    listAsyncJobs: () => refineQueue.listJobs() as unknown as readonly Record<string, unknown>[],
    listCircuitBreakerTrips: () =>
      circuitBreaker.listTrips() as unknown as readonly Record<string, unknown>[],
    listHygieneReports: () => [...latestHygieneByDomain.values()],
    ...(config.ontologyRsiUrl
      ? {
          onRunHygiene: async (domainId, payload) => {
            const resp = await fetcher(
              `${config.ontologyRsiUrl!.replace(/\/+$/, "")}/v1/domains/${encodeURIComponent(domainId)}/hygiene`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(15_000),
              },
            );
            const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
            if (!resp.ok) throw new Error(`ontology-rsi hygiene HTTP ${resp.status}: ${JSON.stringify(data)}`);
            latestHygieneByDomain.set(domainId, data);
            return data;
          },
          onGateHygieneConflicts: async (domainId, payload) => {
            const resp = await fetcher(
              `${config.ontologyRsiUrl!.replace(/\/+$/, "")}/v1/domains/${encodeURIComponent(domainId)}/hygiene/gate-conflicts`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(30_000),
              },
            );
            const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
            if (!resp.ok) throw new Error(`ontology-rsi gate-conflicts HTTP ${resp.status}: ${JSON.stringify(data)}`);
            return data;
          },
        }
      : {}),
    onReloadDomains: async () => {
      try {
        const reloaded = config.registry.reloadFromDirectory({
          preCommitValidate: (candidate) => {
            config.piiDefense.compileRegistryRuleSets(candidate);
          },
        });
        config.piiDefense.reloadFromRegistry(config.registry);
        seedStarterSkills();

        let ontologyReload: Record<string, unknown> | null = null;
        if (config.ontologyRsiUrl) {
          const headers: Record<string, string> = {};
          const token = config.panelAdminToken?.trim() || process.env.MEMFORGE_PANEL_ADMIN_TOKEN?.trim() || "";
          if (token) headers["X-MemForge-Admin-Token"] = token;
          try {
            const resp = await fetcher(
              `${config.ontologyRsiUrl.replace(/\/+$/, "")}/v1/admin/reload-packs`,
              { method: "POST", headers, signal: AbortSignal.timeout(10_000) },
            );
            const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
            ontologyReload = { ok: resp.ok, status: resp.status, ...body };
          } catch (err) {
            ontologyReload = { ok: false, error: (err as Error).message };
          }
        }

        metrics.recordDomainReload("succeeded");
        logger.info("proxy.domain_packs_reloaded", {
          generation: reloaded.generation,
          domains: reloaded.domains,
          added: reloaded.added,
          removed: reloaded.removed,
        });
        return {
          status: "reloaded",
          generation: reloaded.generation,
          reloaded_at: reloaded.reloadedAt,
          domains: reloaded.domains,
          added: reloaded.added,
          removed: reloaded.removed,
          manifest_shas: reloaded.manifestShas,
          ontology_rsi: ontologyReload,
        };
      } catch (err) {
        metrics.recordDomainReload("failed");
        logger.warn("proxy.domain_packs_reload_failed", { error: (err as Error).message });
        throw err;
      }
    },
    ...(config.posttrainDir ? { posttrainDir: config.posttrainDir } : {}),
  });

  const resolveDomain = (c: Context, pathDomainId?: string): ResolvedDomainContext => {
    const headerDomain = c.req.header("x-memforge-domain");
    const domainId = pathDomainId ?? headerDomain;
    return guard.resolveRequestContext({
      domainId,
      roleId: c.req.header("x-memforge-role"),
      scenarioId: c.req.header("x-memforge-scenario"),
    });
  };

  app.get("/health", (c) => {
    return c.json({
      status: "ok",
      domains: config.registry.listDomainIds(),
      pack_generation: config.registry.generation,
      pack_reloaded_at: config.registry.lastReloadedAt,
      state_backend: stateStore?.kind ?? "memory",
      ledger: config.ledger.stats(),
      auth_enabled: authGuard.enabled,
      panel_admin_auth_enabled: adminAuthGuard.enabled,
      otlp_enabled: otlpExporter.enabled,
      rate_limit_rpm: rateLimiter.defaultRpmLimit,
      refine_queue: refineQueue.stats(),
      circuit_breaker_trips: circuitBreaker.listTrips().length,
      decisionProvider: config.decisionProvider
        ? {
            name: config.decisionProvider.name,
            model: config.decisionProvider.model,
            usable: config.decisionProvider.isUsable(),
          }
        : null,
      routes: routingTable.listRoutes().length,
    });
  });

  app.get("/metrics", (c) => {
    const activeLoraRoutes = routingTable.listRoutes().filter((r) => r.stage !== "off").length;
    const text = metrics.renderPrometheus({
      ledger: config.ledger.stats(),
      activeLoraRoutes,
      refineQueue: refineQueue.stats(),
      stateBackendKind: stateStore?.kind ?? "memory",
      packGeneration: config.registry.generation,
    });
    return c.text(text, 200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
  });

  app.get("/v1/jobs", (c) => {
    const domain = c.req.query("domain_id")?.trim() || undefined;
    return c.json({ jobs: refineQueue.listJobs(domain), stats: refineQueue.stats() });
  });

  app.get("/v1/jobs/:jobId", async (c) => {
    const job = await refineQueue.getJobShared(c.req.param("jobId"));
    if (!job) {
      return c.json({ error: "job_not_found", message: `Job '${c.req.param("jobId")}' not found` }, 404);
    }
    return c.json(job);
  });

  app.get("/v1/circuit-breaker/trips", (c) => {
    const domain = c.req.query("domain_id")?.trim() || undefined;
    return c.json({ trips: circuitBreaker.listTrips(domain) });
  });

  app.post("/v1/ledger/flush", async (c) => {
    await config.ledger.flush();
    return c.json({
      status: "flushed",
      ledger: config.ledger.stats(),
    });
  });

  app.get("/v1/domains", (c) => {
    return c.json({
      domains: config.registry.list().map((p) => ({
        domain_id: p.domainId,
        name: p.manifest.name,
        version: p.manifest.version,
        scenarios: p.manifest.scenarios ?? [],
        roles: p.manifest.loadouts.map((l) => l.role_id),
        tools: p.manifest.tools.map((t) => t.tool_id),
        lora_slots: p.manifest.lora_slots.map((s) => s.slot_id),
        pii_rules_count: config.piiDefense.getRuleCounts(p.domainId),
      })),
    });
  });

  const handleLlmProxy = async (
    c: Context,
    protocol: "openai" | "anthropic",
    pathDomainId?: string,
  ): Promise<Response> => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, pathDomainId);
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json", message: "Request body must be valid JSON" }, 400);
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return c.json({ error: "invalid_body", message: "Request body must be a JSON object" }, 400);
    }

    const bodyRecord = rawBody as Record<string, unknown>;
    const asOfTs = new Date();
    const traceId = c.req.header("x-memforge-trace-id")?.trim() || randomUUID();
    const turnId = c.req.header("x-memforge-turn-id")?.trim() || randomUUID();
    const turnSeqRaw = Number(c.req.header("x-memforge-turn-seq") ?? "1");
    const turnSeq = Number.isInteger(turnSeqRaw) && turnSeqRaw >= 0 ? turnSeqRaw : 1;
    const sessionId = c.req.header("x-memforge-session-id")?.trim() || traceId;
    const teamId = c.req.header("x-memforge-team-id")?.trim() || "default";
    const agentId = c.req.header("x-memforge-agent-id")?.trim() || ctx.roleId;

    // 1. Front-door PII Defense (block -> 422 fail-closed; redact -> dual-track ledger + upstream)
    const screened = config.piiDefense.screenJson(bodyRecord, { domainId: ctx.domainId });
    if (screened.kind === "block") {
      metrics.recordPiiBlock(ctx.domainId);
      logger.warn("proxy.pii_blocked", {
        domainId: ctx.domainId,
        traceId,
        blockedRules: screened.blockedRules,
        hitCount: screened.hits.length,
        hits: screened.hits,
      });
      return c.json(
        {
          error: "pii_blocked",
          domain_id: ctx.domainId,
          blocked_rules: screened.blockedRules,
          hits: screened.hits,
          message: screened.message,
        },
        422,
      );
    }

    // 2. Domain-scoped LoRA canary/shadow routing + L0-L3 Memory & Skill context assembly
    const requestedModel =
      typeof screened.upstreamValue.model === "string" && screened.upstreamValue.model.length > 0
        ? screened.upstreamValue.model
        : "default";

    const route = routingTable.resolve({
      domainId: ctx.domainId,
      scenarioId: ctx.scenarioId,
      roleId: ctx.roleId,
      requestedModel,
      sessionKey: sessionId,
    });

    const userId = c.req.header("x-memforge-user-id")?.trim() || "system";
    const assembledMemory = memoryStore.assembleForLoadout({
      principal: {
        domainId: ctx.domainId,
        teamId,
        userId,
        agentId,
        roleId: ctx.roleId,
      },
      injectLayers: ctx.loadout.inject_layers,
      tokenBudget: ctx.loadout.token_budget,
      asOfIso: asOfTs.toISOString(),
    });
    const activeSkills = skillRegistry.listActiveSkills(ctx.domainId, ctx.roleId);
    const injectHeader = c.req.header("x-memforge-inject-context")?.trim().toLowerCase();
    const shouldInject = injectHeader !== "false" && (assembledMemory.promptBlock.length > 0 || injectHeader === "true");

    const contextSections: string[] = [];
    if (shouldInject) {
      const roleTpl = ctx.pack.roleTemplates.get(ctx.roleId);
      if (injectHeader === "true" && roleTpl?.system_prompt) {
        contextSections.push(`[MemForge Role:${ctx.roleId}]\n${roleTpl.system_prompt}`);
      }
      if (assembledMemory.promptBlock) {
        contextSections.push(`[MemForge Memory]\n${assembledMemory.promptBlock}`);
      }
      if (injectHeader === "true" && activeSkills.length > 0) {
        contextSections.push(
          `[MemForge Active Skills]\n${activeSkills
            .map((s) => `- ${s.spec.skillId} (v${s.version}): ${s.spec.triggerBoundary}`)
            .join("\n")}`,
        );
      }
    }

    const bodyWithContext =
      contextSections.length > 0
        ? injectMemorySystemContext(protocol, screened.upstreamValue, contextSections.join("\n\n"))
        : screened.upstreamValue;

    const outboundBody: Record<string, unknown> = {
      ...bodyWithContext,
      model: route.model,
    };

    const upstreamPath =
      protocol === "openai"
        ? upstreamBase.endsWith("/v1")
          ? "/chat/completions"
          : "/v1/chat/completions"
        : upstreamBase.endsWith("/v1")
          ? "/messages"
          : "/v1/messages";
    const upstreamHeaders: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const authHeader = c.req.header("authorization");
    if (authHeader) {
      upstreamHeaders.Authorization = authHeader;
    } else if (config.upstreamApiKey) {
      upstreamHeaders.Authorization = `Bearer ${config.upstreamApiKey}`;
    }
    const anthropicVersion = c.req.header("anthropic-version");
    if (anthropicVersion) upstreamHeaders["anthropic-version"] = anthropicVersion;

    const startedAt = Date.now();
    let upstreamResp: Response;
    try {
      upstreamResp = await fetcher(`${upstreamBase}${upstreamPath}`, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify(outboundBody),
      });
    } catch (err) {
      logger.error("proxy.upstream_failed", {
        domainId: ctx.domainId,
        traceId,
        error: (err as Error).message,
      });
      return c.json(
        { error: "upstream_unreachable", message: (err as Error).message },
        502,
      );
    }

    const latencyMs = Date.now() - startedAt;
    const respText = await upstreamResp.text();
    const respContentType = upstreamResp.headers.get("content-type") ?? "application/json";

    // 3. Lossless ATIF Ledger recording (JSON + SSE stream aware, 100% redacted)
    const parsedFields = parseUpstreamResponse(protocol, respContentType, respText, route.model);
    metrics.recordLlmUsage(
      ctx.domainId,
      route.routeMode,
      parsedFields.inputTokens,
      parsedFields.outputTokens,
    );
    const outputScreen = config.piiDefense.screenText(parsedFields.assistantText, {
      domainId: ctx.domainId,
    });
    const safeAssistantOutput =
      outputScreen.kind === "block"
        ? `[BLOCKED_RESPONSE:${outputScreen.blockedRules.join(",")}]`
        : outputScreen.ledgerText;
    const userInputRedacted = extractTextFromMessages(protocol, screened.ledgerValue);

    if (isExtractionAllowed(config.extraction, "atif_ledger")) {
      const toolCallsScreen = config.piiDefense.screenJson(parsedFields.toolCalls, {
        domainId: ctx.domainId,
      });
      const safeToolCallsJson =
        toolCallsScreen.kind === "block"
          ? "[]"
          : JSON.stringify(toolCallsScreen.ledgerValue);

      config.ledger.recordTrajectory({
        trace_id: traceId,
        turn_id: turnId,
        turn_seq: turnSeq,
        domain_id: ctx.domainId,
        scenario_id: ctx.scenarioId,
        team_id: teamId,
        agent_id: agentId,
        role_id: ctx.roleId,
        session_id: sessionId,
        as_of_ts: formatClickHouseUtc(asOfTs),
        model_id: parsedFields.responseModel,
        lora_slot_id: route.loraSlotId,
        lora_version: route.loraVersion,
        prompt_version_sha256: extractPromptFingerprint(screened.ledgerValue),
        skill_versions_json: JSON.stringify(
          activeSkills.map((s) => ({
            skill_id: s.spec.skillId,
            version: s.version,
            sha256: s.contentSha256,
          })),
        ),
        retrieved_refs_json: JSON.stringify(assembledMemory.retrievedRefs),
        user_input_redacted: userInputRedacted,
        reasoning_redacted: "",
        tool_calls_json: safeToolCallsJson,
        tool_results_json: "[]",
        assistant_output: safeAssistantOutput,
        is_rewound: 0,
        has_tool_error: upstreamResp.ok ? 0 : 1,
        input_tokens: parsedFields.inputTokens,
        output_tokens: parsedFields.outputTokens,
        latency_ms: latencyMs,
      });
    } else {
      logExtractionSkipped(config.extraction, "atif_ledger", sessionId, logger);
    }

    // 4. L0 raw turn capture into HierarchicalMemoryStore (gated by extraction-gate)
    if (isExtractionAllowed(config.extraction, "l0_memory") && (userInputRedacted || safeAssistantOutput)) {
      try {
        memoryStore.put({
          domainId: ctx.domainId,
          layer: "L0",
          slotTag: "L0_turn_log",
          title: `Turn ${turnSeq} (${ctx.scenarioId})`,
          content: `User: ${userInputRedacted}\nAssistant: ${safeAssistantOutput}`,
          visibility: "agent",
          ownerTeamId: teamId,
          ownerUserId: userId,
          ownerAgentId: agentId,
          createdAtIso: asOfTs.toISOString(),
          sourceTraceId: traceId,
        });
      } catch {
        // Non-blocking: L0 capture never breaks online proxy traffic
      }
    }

    return new Response(respText, {
      status: upstreamResp.status,
      headers: {
        "Content-Type": upstreamResp.headers.get("content-type") ?? "application/json",
        "X-MemForge-Trace-Id": traceId,
        "X-MemForge-Domain": ctx.domainId,
        "X-MemForge-Route-Mode": route.routeMode,
      },
    });
  };

  // Domain-prefixed routes (recommended)
  app.post("/v1/domains/:domainId/chat/completions", (c) =>
    handleLlmProxy(c, "openai", c.req.param("domainId")),
  );
  app.post("/v1/domains/:domainId/messages", (c) =>
    handleLlmProxy(c, "anthropic", c.req.param("domainId")),
  );

  // Header-driven standard OpenAI / Anthropic routes
  app.post("/v1/chat/completions", (c) => handleLlmProxy(c, "openai"));
  app.post("/v1/messages", (c) => handleLlmProxy(c, "anthropic"));

  // Domain-scoped 0.8B Decision Gate endpoint (PII-screened before invoking model)
  app.post("/v1/domains/:domainId/decision/evaluate", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    if (!config.decisionProvider) {
      return c.json(
        { error: "decision_provider_not_configured", message: "No DecisionProvider configured" },
        503,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json", message: "Body must be valid JSON" }, 400);
    }
    if (!rawBody || typeof rawBody !== "object") {
      return c.json({ error: "invalid_body", message: "Body must be a JSON object" }, 400);
    }
    const rec = rawBody as Record<string, unknown>;
    const rawState = typeof rec.state === "string" ? rec.state : "";
    if (!rawState) {
      return c.json({ error: "missing_state", message: "Field 'state' must be a non-empty string" }, 400);
    }

    const screenedState = config.piiDefense.screenText(rawState, { domainId: ctx.domainId });
    if (screenedState.kind === "block") {
      return c.json(
        {
          error: "pii_blocked",
          domain_id: ctx.domainId,
          blocked_rules: screenedState.blockedRules,
          hits: screenedState.hits,
          message: screenedState.message,
        },
        422,
      );
    }

    const traceId = typeof rec.trace_id === "string" && rec.trace_id ? rec.trace_id : randomUUID();
    const turnId = typeof rec.turn_id === "string" && rec.turn_id ? rec.turn_id : randomUUID();
    const gateType = typeof rec.gate_type === "string" && rec.gate_type ? rec.gate_type : "jev_l3_change";
    const assets =
      rec.assets && typeof rec.assets === "object" && !Array.isArray(rec.assets)
        ? (rec.assets as Record<string, DecisionImageAsset>)
        : undefined;

    const evaluation = await evaluateJevGate({
      domainId: ctx.domainId,
      traceId,
      turnId,
      gateType,
      stateRedacted: screenedState.ledgerText,
      provider: config.decisionProvider,
      ...(isExtractionAllowed(config.extraction, "decision_gate_logs") ? { ledger: config.ledger } : {}),
      ...(assets !== undefined ? { assets } : {}),
    });

    return c.json({
      domain_id: ctx.domainId,
      trace_id: traceId,
      turn_id: turnId,
      evaluation,
    });
  });

  // External hard reward ingestion (validates signal_id against pack.yaml + feeds Outer Flywheel trigger)
  app.post("/v1/domains/:domainId/rewards", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json", message: "Body must be valid JSON" }, 400);
    }
    if (!rawBody || typeof rawBody !== "object") {
      return c.json({ error: "invalid_body", message: "Body must be a JSON object" }, 400);
    }
    const rec = rawBody as Record<string, unknown>;
    const signalId = typeof rec.signal_id === "string" ? rec.signal_id.trim() : "";
    const declaredSignal = ctx.pack.manifest.reward_signals.find((s) => s.signal_id === signalId);
    if (!declaredSignal) {
      return c.json(
        {
          error: "unknown_reward_signal",
          message: `Reward signal '${signalId}' is not declared in domain '${ctx.domainId}'`,
        },
        400,
      );
    }

    const rewardScore = typeof rec.reward_score === "number" ? rec.reward_score : NaN;
    if (!Number.isFinite(rewardScore) || rewardScore < -1 || rewardScore > 1) {
      return c.json(
        { error: "invalid_reward_score", message: "reward_score must be a number in [-1, 1]" },
        400,
      );
    }

    const rawCorrection = typeof rec.correction_text === "string" ? rec.correction_text : "";
    const screenedCorrection = config.piiDefense.screenText(rawCorrection, { domainId: ctx.domainId });
    if (screenedCorrection.kind === "block") {
      return c.json(
        {
          error: "pii_blocked",
          domain_id: ctx.domainId,
          blocked_rules: screenedCorrection.blockedRules,
          hits: screenedCorrection.hits,
        },
        422,
      );
    }

    const traceId = typeof rec.trace_id === "string" && rec.trace_id ? rec.trace_id : randomUUID();
    const turnId = typeof rec.turn_id === "string" && rec.turn_id ? rec.turn_id : randomUUID();
    const sessionId = typeof rec.session_id === "string" && rec.session_id ? rec.session_id : traceId;
    const hardVerified = rec.hard_verified === false ? false : declaredSignal.hard_verified;

    const row = config.ledger.recordExternalReward({
      reward_id: randomUUID(),
      trace_id: traceId,
      turn_id: turnId,
      domain_id: ctx.domainId,
      signal_id: declaredSignal.signal_id,
      source: declaredSignal.source,
      hard_verified: hardVerified ? 1 : 0,
      reward_score: rewardScore,
      correction_text: screenedCorrection.ledgerText,
      metadata_json: JSON.stringify(rec.metadata ?? {}),
      event_ts: formatClickHouseUtc(),
    });

    const trigger = triggerTracker.evaluateSignal({
      kind: "external_negative_feedback",
      domainId: ctx.domainId,
      sessionId,
      signalId: declaredSignal.signal_id,
      rewardScore,
      hardVerified,
    });

    const loraSlotId = typeof rec.lora_slot_id === "string" && rec.lora_slot_id.trim() ? rec.lora_slot_id.trim() : undefined;
    const campaignMutationFlagged = rec.campaign_mutation_flagged === true;
    const cbTrips = await circuitBreaker.observeReward({
      domainId: ctx.domainId,
      ...(loraSlotId ? { slotId: loraSlotId } : {}),
      rewardScore,
      hardVerified,
      campaignMutationFlagged,
      correctionText: screenedCorrection.ledgerText,
    });

    return c.json({
      reward_id: row.reward_id,
      domain_id: ctx.domainId,
      signal_id: row.signal_id,
      outer_flywheel_trigger: trigger,
      circuit_breaker_trips: cbTrips,
    });
  });

  // 1-second atomic CAS asset rollback endpoint
  app.post("/v1/domains/:domainId/assets/:assetType/:assetId/rollback", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    const assetType = c.req.param("assetType") as CasAssetType;
    const assetId = c.req.param("assetId");
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const actor = typeof body.actor === "string" && body.actor ? body.actor : "operator";
    const reason = typeof body.reason === "string" && body.reason ? body.reason : "manual rollback";

    try {
      const result = casStore.rollback({
        domainId: ctx.domainId,
        assetType,
        assetId,
        actor,
        reason,
      });
      auditRecorder.record({
        domainId: ctx.domainId,
        action: "cas_rollback",
        actor,
        targetId: `${assetType}/${assetId}`,
        outcome: "succeeded",
        detail: {
          rolled_back_from_version: result.rolledBackFrom.version,
          restored_active_version: result.restoredActive.version,
          reason,
        },
      });
      return c.json({
        domain_id: ctx.domainId,
        asset_id: assetId,
        rolled_back_from_version: result.rolledBackFrom.version,
        restored_active_version: result.restoredActive.version,
        restored_sha256: result.restoredActive.contentSha256,
      });
    } catch (err) {
      if (err instanceof CasPolicyError) {
        return c.json({ error: "cas_rollback_unavailable", message: err.message }, 409);
      }
      throw err;
    }
  });

  // Domain-scoped LoRA canary / shadow / full / rollback control endpoint
  // Enforces domain slot ownership + mandatory `approval_ref` via CasAssetStore (`inner_posttrain`).
  app.post("/v1/domains/:domainId/routes/lora", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json", message: "Body must be valid JSON" }, 400);
    }
    if (!rawBody || typeof rawBody !== "object") {
      return c.json({ error: "invalid_body", message: "Body must be a JSON object" }, 400);
    }
    const rec = rawBody as Record<string, unknown>;
    const slotId = typeof rec.slot_id === "string" ? rec.slot_id.trim() : "";
    const stageRaw = typeof rec.stage === "string" ? rec.stage.trim() : "";
    const validStages: readonly RolloutStage[] = ["off", "shadow", "canary", "full"];
    if (!slotId || !validStages.includes(stageRaw as RolloutStage)) {
      return c.json(
        { error: "invalid_route_params", message: "slot_id and stage (off|shadow|canary|full) are required" },
        400,
      );
    }
    const stage = stageRaw as RolloutStage;
    const loraVersion = typeof rec.lora_version === "string" ? rec.lora_version.trim() : "";
    const targetModel = typeof rec.target_model === "string" ? rec.target_model.trim() : "";
    const evalRunId = typeof rec.eval_run_id === "string" && rec.eval_run_id.trim() ? rec.eval_run_id.trim() : "rollback";
    const approvalRef = typeof rec.approval_ref === "string" ? rec.approval_ref.trim() : "";
    const actor = typeof rec.actor === "string" && rec.actor.trim() ? rec.actor.trim() : "posttrain-plugin";
    const canaryPercent = typeof rec.canary_percent === "number" ? rec.canary_percent : stage === "canary" ? 20 : 0;
    const scenarioId = typeof rec.scenario_id === "string" && rec.scenario_id.trim() ? rec.scenario_id.trim() : undefined;
    const roleId = typeof rec.role_id === "string" && rec.role_id.trim() ? rec.role_id.trim() : undefined;

    // Validate slot belongs to this domain fail-closed
    try {
      guard.resolveLoraSlot({ domainId: ctx.domainId, slotId });
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    if (stage === "off") {
      routingTable.rollback(ctx.domainId, slotId);
      const activeCas = casStore.getActive({
        domainId: ctx.domainId,
        assetType: "proxy_route",
        assetId: slotId,
      });
      if (activeCas) {
        try {
          casStore.rollback({
            domainId: ctx.domainId,
            assetType: "proxy_route",
            assetId: slotId,
            actor,
            reason: typeof rec.reason === "string" && rec.reason ? rec.reason : "lora_route_rollback",
          });
        } catch {
          // If v1 was the only active route, still record off-state cleanly
        }
      }
      auditRecorder.record({
        domainId: ctx.domainId,
        action: "lora_route_rollback",
        actor,
        targetId: slotId,
        approvalRef,
        outcome: "succeeded",
        detail: {
          stage: "off",
          reason: typeof rec.reason === "string" && rec.reason ? rec.reason : "lora_route_rollback",
        },
      });
      return c.json({
        domain_id: ctx.domainId,
        slot_id: slotId,
        stage: "off",
        canary_percent: 0,
      });
    }

    if (!targetModel || !loraVersion) {
      return c.json(
        { error: "missing_model_fields", message: "lora_version and target_model are required for active rollout stages" },
        400,
      );
    }

    // Record inner_posttrain rollout in CasAssetStore (hard-enforces non-empty approval_ref!)
    const activeBefore = casStore.getActive({
      domainId: ctx.domainId,
      assetType: "proxy_route",
      assetId: slotId,
    });
    const routeDoc = JSON.stringify({ slotId, loraVersion, targetModel, stage, canaryPercent, scenarioId, roleId });
    try {
      const candidate = casStore.proposeCandidate({
        domainId: ctx.domainId,
        assetType: "proxy_route",
        assetId: slotId,
        content: routeDoc,
        expectedPrevSha256: activeBefore?.contentSha256 ?? "",
        flywheelSource: "inner_posttrain",
        evalRunId,
        approvalRef,
        diffSummary: `rollout ${slotId}@${loraVersion} -> ${stage} (${canaryPercent}%)`,
        createdBy: actor,
      });
      const casTargetStatus = stage === "full" ? "active" : stage;
      casStore.resolveCandidate({
        domainId: ctx.domainId,
        assetType: "proxy_route",
        assetId: slotId,
        version: candidate.version,
        evalPassed: true,
        evalRunId,
        targetStatus: casTargetStatus,
        actor,
      });
    } catch (err) {
      if (err instanceof CasPolicyError) {
        return c.json({ error: "approval_required", message: err.message }, 403);
      }
      if (err instanceof CasConflictError) {
        return c.json({ error: "cas_conflict", message: err.message }, 409);
      }
      throw err;
    }

    const updated = routingTable.upsertRoute({
      domainId: ctx.domainId,
      slotId,
      loraVersion,
      targetModel,
      stage,
      canaryPercent,
      ...(scenarioId ? { scenarioId } : {}),
      ...(roleId ? { roleId } : {}),
    });

    auditRecorder.record({
      domainId: ctx.domainId,
      action: "lora_route_update",
      actor,
      targetId: updated.slotId,
      approvalRef,
      outcome: "succeeded",
      detail: {
        lora_version: updated.loraVersion,
        target_model: updated.targetModel,
        stage: updated.stage,
        canary_percent: updated.canaryPercent,
        eval_run_id: evalRunId,
      },
    });

    return c.json({
      domain_id: ctx.domainId,
      slot_id: updated.slotId,
      lora_version: updated.loraVersion,
      target_model: updated.targetModel,
      stage: updated.stage,
      canary_percent: updated.canaryPercent,
    });
  });

  // ── Knowledge Tool Gateway (`/v3/tools/list` & `/v3/tools/call`) ─────────
  app.post("/v3/tools/list", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const domainId =
      typeof body.domain_id === "string" ? body.domain_id : (c.req.header("x-memforge-domain") ?? "");
    const roleId =
      typeof body.role_id === "string" ? body.role_id : c.req.header("x-memforge-role");
    try {
      return c.json(
        toolGateway.listTools({
          domainId,
          ...(roleId ? { roleId } : {}),
        }),
      );
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }
  });

  app.post("/v3/tools/call", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const domainId =
      typeof body.domain_id === "string" ? body.domain_id : (c.req.header("x-memforge-domain") ?? "");
    const roleId =
      typeof body.role_id === "string" ? body.role_id : (c.req.header("x-memforge-role") ?? "");
    const toolId = typeof body.tool_id === "string" ? body.tool_id : "";
    const args =
      body.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    const approvalRef = typeof body.approval_ref === "string" ? body.approval_ref : undefined;

    try {
      const result = await toolGateway.callTool({
        domainId,
        roleId,
        toolId,
        args,
        ...(approvalRef ? { approvalRef } : {}),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      if (err instanceof ToolGatewayError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }
  });

  // ── L0-L3 Hierarchical Memory Store endpoints (4-Level ACL + as_of) ──────
  app.post("/v1/domains/:domainId/memory", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const layerRaw = typeof body.layer === "string" ? body.layer : "L1";
    const layer: MemoryLayer =
      layerRaw === "L0" || layerRaw === "L1" || layerRaw === "L2" || layerRaw === "L3" ? layerRaw : "L1";
    const visibilityRaw = typeof body.visibility === "string" ? body.visibility : "team";
    const visibility: AclVisibility =
      visibilityRaw === "private" ||
      visibilityRaw === "agent" ||
      visibilityRaw === "team" ||
      visibilityRaw === "restricted"
        ? visibilityRaw
        : "team";

    try {
      const saved = memoryStore.put({
        domainId: ctx.domainId,
        layer,
        slotTag: typeof body.slot_tag === "string" && body.slot_tag ? body.slot_tag : `${layer}_general`,
        title: typeof body.title === "string" ? body.title : "untitled",
        content: typeof body.content === "string" ? body.content : "",
        visibility,
        ownerTeamId: typeof body.team_id === "string" ? body.team_id : (c.req.header("x-memforge-team-id") ?? "default"),
        ownerUserId: typeof body.user_id === "string" ? body.user_id : (c.req.header("x-memforge-user-id") ?? "system"),
        ownerAgentId: typeof body.agent_id === "string" ? body.agent_id : (c.req.header("x-memforge-agent-id") ?? ctx.roleId),
        allowedRoles: Array.isArray(body.allowed_roles)
          ? body.allowed_roles.filter((x): x is string => typeof x === "string")
          : [],
        ...(typeof body.created_at === "string" ? { createdAtIso: body.created_at } : {}),
      });
      return c.json(saved);
    } catch (err) {
      return c.json({ error: "memory_write_blocked", message: (err as Error).message }, 422);
    }
  });

  app.post("/v1/domains/:domainId/memory/assemble", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const assembled = memoryStore.assembleForLoadout({
      principal: {
        domainId: ctx.domainId,
        teamId: typeof body.team_id === "string" ? body.team_id : (c.req.header("x-memforge-team-id") ?? "default"),
        userId: typeof body.user_id === "string" ? body.user_id : (c.req.header("x-memforge-user-id") ?? "system"),
        agentId: typeof body.agent_id === "string" ? body.agent_id : (c.req.header("x-memforge-agent-id") ?? ctx.roleId),
        roleId: ctx.roleId,
      },
      injectLayers: ctx.loadout.inject_layers,
      tokenBudget: ctx.loadout.token_budget,
      ...(typeof body.as_of === "string" ? { asOfIso: body.as_of } : {}),
    });
    return c.json(assembled);
  });

  // ── L0 -> L1 Autonomous Compaction & Distillation endpoint ───────────────
  app.post("/v1/domains/:domainId/memory/consolidate", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    if (!config.memoryDistiller || !config.memoryDistiller.isUsable()) {
      return c.json(
        { error: "distiller_not_configured", message: "No LlmMemoryDistiller configured" },
        503,
      );
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const pageId =
      typeof body.page_id === "string" && body.page_id.trim()
        ? body.page_id.trim()
        : `${ctx.domainId}-l3-rules`;
    const pageKey = `${ctx.domainId}::${pageId}`;
    const baseline =
      mentalPages.get(pageKey) ??
      createInitialMentalPage({
        pageId,
        domainId: ctx.domainId,
        layer: "L3",
        title: pageId,
        sections: [{ id: "rules", title: "Active Rules", items: ["Baseline rule initialized"] }],
      });

    const storedL0 = memoryStore
      .listByDomain(ctx.domainId)
      .filter((m) => m.layer === "L0")
      .slice(-8)
      .map((m) => m.contentRedacted);
    const extraTurns = Array.isArray(body.recent_turns)
      ? body.recent_turns.filter((x): x is string => typeof x === "string")
      : [];
    const feedbackNotes = Array.isArray(body.feedback_notes)
      ? body.feedback_notes.filter((x): x is string => typeof x === "string")
      : [];
    const sessionId =
      typeof body.session_id === "string" && body.session_id ? body.session_id : "compaction";

    const runConsolidate = async (): Promise<Record<string, unknown>> => {
      const bundle = await config.memoryDistiller!.distill({
        domainId: ctx.domainId,
        recentL0Turns: [...storedL0, ...extraTurns],
        hardFeedbackNotes: feedbackNotes,
        baselinePage: baseline,
        allowedRelations: ctx.pack.manifest.ontology.relations,
      });

      const storedL1 = bundle.l1AtomicFacts.map((fact) =>
        memoryStore.put({
          domainId: ctx.domainId,
          layer: "L1",
          slotTag: fact.slotTag,
          title: fact.title,
          content: fact.content,
          visibility: "team",
        }),
      );

      const compactionTrigger = triggerTracker.evaluateSignal({
        kind: "compaction",
        domainId: ctx.domainId,
        sessionId,
      });

      return {
        domain_id: ctx.domainId,
        distilled_l1_count: storedL1.length,
        distilled_l1_ids: storedL1.map((x) => x.id),
        drafted_delta_ops: bundle.deltaOps,
        candidate_facts: bundle.candidateFacts,
        evidence_summary: bundle.evidenceSummary,
        compaction_trigger: compactionTrigger,
        model: bundle.model,
        latency_ms: bundle.latencyMs,
      };
    };

    const isAsync = body.async === true || c.req.query("async") === "true";
    if (isAsync) {
      const job = refineQueue.enqueue(
        { kind: "consolidate", domainId: ctx.domainId, pageId },
        runConsolidate,
      );
      return c.json(job, 202);
    }

    return c.json(await runConsolidate());
  });

  // ── Outer Flywheel `/refine` full loop (sync or async 202 serialized per domain+page) ──
  app.post("/v1/domains/:domainId/refine", async (c) => {
    let ctx: ResolvedDomainContext;
    try {
      ctx = resolveDomain(c, c.req.param("domainId"));
    } catch (err) {
      if (err instanceof DomainIsolationError) {
        return c.json({ error: err.code, message: err.message }, err.httpStatus);
      }
      throw err;
    }

    if (!outerFlywheel) {
      return c.json(
        {
          error: "outer_flywheel_not_configured",
          message: "Configure both DecisionProvider and ontology-rsi URL to run outer flywheel refinement",
        },
        503,
      );
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const pageId = typeof body.page_id === "string" && body.page_id.trim() ? body.page_id.trim() : `${ctx.domainId}-l3-rules`;
    const pageKey = `${ctx.domainId}::${pageId}`;

    const runRefine = async (): Promise<Record<string, unknown>> => {
      let baseline = mentalPages.get(pageKey);
      if (!baseline) {
        const initialSections = Array.isArray(body.initial_sections)
          ? (body.initial_sections as MentalPageSection[])
          : [{ id: "rules", title: "Active Rules", items: ["Baseline rule initialized"] }];
        baseline = createInitialMentalPage({
          pageId,
          domainId: ctx.domainId,
          layer: body.layer === "L2" ? "L2" : "L3",
          title: typeof body.title === "string" && body.title ? body.title : pageId,
          sections: initialSections,
        });
        mentalPages.set(pageKey, baseline);
      }

      let deltaOps = Array.isArray(body.delta_ops) ? (body.delta_ops as DeltaPatchOp[]) : undefined;
      let evidenceSummary = typeof body.evidence_summary === "string" ? body.evidence_summary : "";
      let autoDistilledL1Count = 0;

      // Autonomous mode: if delta_ops are omitted (or auto_distill=true), synthesize L1 facts & delta_ops via LLM!
      if ((!deltaOps || deltaOps.length === 0 || body.auto_distill === true) && config.memoryDistiller?.isUsable()) {
        const storedL0 = memoryStore
          .listByDomain(ctx.domainId)
          .filter((m) => m.layer === "L0")
          .slice(-8)
          .map((m) => m.contentRedacted);
        const feedbackNotes = Array.isArray(body.feedback_notes)
          ? body.feedback_notes.filter((x): x is string => typeof x === "string")
          : evidenceSummary
            ? [evidenceSummary]
            : [];
        const bundle = await config.memoryDistiller.distill({
          domainId: ctx.domainId,
          recentL0Turns: storedL0,
          hardFeedbackNotes: feedbackNotes,
          baselinePage: baseline,
          allowedRelations: ctx.pack.manifest.ontology.relations,
        });
        for (const fact of bundle.l1AtomicFacts) {
          memoryStore.put({
            domainId: ctx.domainId,
            layer: "L1",
            slotTag: fact.slotTag,
            title: fact.title,
            content: fact.content,
            visibility: "team",
          });
          autoDistilledL1Count += 1;
        }
        if (bundle.deltaOps.length > 0) {
          deltaOps = [...bundle.deltaOps];
        }
        if (!evidenceSummary && bundle.evidenceSummary) {
          evidenceSummary = bundle.evidenceSummary;
        }
      }

      const refreshMode: RefreshMode = body.refresh_mode === "full" ? "full" : "delta";
      const result = await outerFlywheel.runRefinementCycle({
        domainId: ctx.domainId,
        triggerReason: typeof body.trigger_reason === "string" && body.trigger_reason ? body.trigger_reason : "manual_refine",
        hardVerifiedSignal: body.hard_verified !== false,
        isManualRefine: body.is_manual_refine === true,
        evidenceSummary,
        baselinePage: baseline,
        assetType: body.asset_type === "memory_prompt" ? "memory_prompt" : "delta_page",
        refreshMode,
        ...(deltaOps ? { deltaOps } : {}),
        ...(Array.isArray(body.full_sections) ? { fullSections: body.full_sections as MentalPageSection[] } : {}),
        ...(typeof body.actor === "string" && body.actor ? { actor: body.actor } : {}),
      });

      if (result.outcome === "promoted") {
        mentalPages.set(pageKey, result.updatedPage);
      }

      return {
        ...result,
        auto_distilled_l1_count: autoDistilledL1Count,
        auto_drafted_delta_ops_count: deltaOps?.length ?? 0,
      };
    };

    const isAsync = body.async === true || c.req.query("async") === "true";
    if (isAsync) {
      const job = refineQueue.enqueue(
        { kind: "refine", domainId: ctx.domainId, pageId },
        runRefine,
      );
      return c.json(job, 202);
    }

    return c.json(await runRefine());
  });

  return app;
}
