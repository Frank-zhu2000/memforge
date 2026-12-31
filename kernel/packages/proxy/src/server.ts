import path from "node:path";
import { serve } from "@hono/node-server";
import { createJsonLogger } from "@memforge/contracts";
import {
  CasAssetStore,
  createSharedStateStoreFromEnv,
  HierarchicalMemoryStore,
  LlmMemoryDistiller,
  SkillRegistry,
} from "@memforge/core";
import { createDecisionProvider, type DecisionProvider } from "@memforge/decision";
import { DomainIsolationGuard, DomainPackRegistry } from "@memforge/domain-pack";
import {
  DeclarativeBusinessAdapterRouter,
  KnowledgeToolGateway,
  LocalCodeGraphEngine,
  LocalWikiEngine,
} from "@memforge/knowledge";
import { AtifLedgerWriter } from "@memforge/ledger";
import { AdminAuditRecorder, PanelEventHub } from "@memforge/panel";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import { createMemForgeProxyApp } from "./app.js";
import { loadEnvFileSafe } from "./env-loader.js";
import { OtlpSpanExporter } from "./metrics.js";
import { RefineJobQueue } from "./refine-queue.js";
import { ProxyRoutingTable } from "./routing.js";
import { DomainRateLimiter, PanelAdminAuthGuard, TenantAuthGuard } from "./security.js";

async function main(): Promise<void> {
  loadEnvFileSafe(process.env.MEMFORGE_ENV_FILE);
  const logger = createJsonLogger({ minLevel: "info" });
  const repoRoot = path.resolve(process.env.MEMFORGE_REPO_ROOT ?? path.resolve(process.cwd(), "../.."));
  const port = Number(process.env.MEMFORGE_PROXY_PORT ?? "8787");
  const upstreamBaseUrl =
    process.env.MEMFORGE_UPSTREAM_URL?.trim() ||
    process.env.DASHSCOPE_BASE_URL?.trim() ||
    process.env.AGENT_BASE_URL?.trim() ||
    process.env.OPENAI_API_BASE?.trim() ||
    process.env.MEMOHUB_LLM_BASE_URL?.trim() ||
    "http://127.0.0.1:11434";
  const upstreamApiKey =
    process.env.MEMFORGE_UPSTREAM_API_KEY?.trim() ||
    process.env.DASHSCOPE_API_KEY?.trim() ||
    process.env.AGENT_API_KEY?.trim() ||
    process.env.OPENAI_API_KEY?.trim() ||
    process.env.MEMOHUB_LLM_API_KEY?.trim() ||
    "";
  const ontologyRsiUrl = process.env.MEMFORGE_ONTOLOGY_RSI_URL?.trim() || "http://127.0.0.1:8790";
  const ledgerDir = process.env.MEMFORGE_LEDGER_DIR?.trim() || path.join(repoRoot, "data", "ledger");
  const posttrainDir = process.env.MEMFORGE_POSTTRAIN_DIR?.trim() || path.join(repoRoot, "data", "posttrain");

  const registry = DomainPackRegistry.loadFromDirectory({ repoRoot });
  const guard = new DomainIsolationGuard(registry);
  const piiDefense = new PiiDefenseEngine({ registry });
  const ledger = AtifLedgerWriter.fromEnv({
    fallbackDir: ledgerDir,
    logger,
  });

  if (ledger.sink.kind === "clickhouse") {
    await ledger.ensureSchemaFromFile(path.join(repoRoot, "shared", "contracts", "atif_ledger.sql"));
  }

  const stateStore = createSharedStateStoreFromEnv(process.env);
  if (stateStore.kind === "redis") {
    const ok = await stateStore.ping();
    if (!ok) {
      throw new Error("MEMFORGE_REDIS_URL is configured but Redis PING failed");
    }
  }

  const explicitCasPath = process.env.MEMFORGE_CAS_STATE_PATH?.trim() || "";
  const casStatePath =
    stateStore.kind === "redis"
      ? explicitCasPath || undefined
      : explicitCasPath || path.join(repoRoot, "data", "cas-state.json");
  const casStore = new CasAssetStore({
    ledger,
    ...(casStatePath ? { stateFilePath: casStatePath } : {}),
    stateStore,
  });
  const memoryStore = new HierarchicalMemoryStore({ piiDefense, isolationGuard: guard, stateStore });
  const routingTable = new ProxyRoutingTable(guard, { stateStore });
  const refineQueue = new RefineJobQueue({ stateStore });
  const eventHub = new PanelEventHub();
  const auditRecorder = new AdminAuditRecorder({ ledger, piiDefense, eventHub, stateStore });

  let hydratedSummary = { casTracks: 0, memoryItems: 0, loraRoutes: 0, refineJobs: 0, auditLogs: 0 };
  if (stateStore.kind === "redis") {
    const [casTracks, memoryItems, loraRoutes, refineJobs, auditLogs] = await Promise.all([
      casStore.hydrateFromSharedStore(),
      memoryStore.hydrateFromSharedStore(),
      routingTable.hydrateFromSharedStore(),
      refineQueue.hydrateFromSharedStore(),
      auditRecorder.hydrateFromSharedStore(),
    ]);
    hydratedSummary = { casTracks, memoryItems, loraRoutes, refineJobs, auditLogs };
    await eventHub.attachSharedBus(stateStore).catch((err) => {
      logger.warn("panel.pubsub_attach_failed", { error: (err as Error).message });
    });
  }
  const skillRegistry = new SkillRegistry({ casStore, piiDefense });

  const toolGateway = new KnowledgeToolGateway({
    isolationGuard: guard,
    piiDefense,
    ontologyRsiUrl,
    codeGraphEngine: new LocalCodeGraphEngine({ rootDir: repoRoot }),
    wikiEngine: new LocalWikiEngine({ docsRoot: path.join(repoRoot, "docs") }),
    defaultBusinessAdapter: new DeclarativeBusinessAdapterRouter({ registry }).asHandler(),
  });

  let decisionProvider: DecisionProvider | undefined;
  const hsEndpoint =
    process.env.MEMFORGE_DECISION_ENDPOINT?.trim() ||
    process.env.TYPESAFE_BASE_URL?.trim() ||
    "";
  if (hsEndpoint) {
    const providerName =
      process.env.MEMFORGE_DECISION_PROVIDER?.trim() ||
      (process.env.TYPESAFE_BASE_URL?.trim() && !process.env.MEMFORGE_DECISION_ENDPOINT?.trim()
        ? "jev"
        : "local-hs-decide");
    const decisionApiKey =
      process.env.MEMFORGE_DECISION_API_KEY?.trim() ||
      process.env.TYPESAFE_API_KEY?.trim() ||
      "";
    const decisionModel =
      process.env.MEMFORGE_DECISION_MODEL?.trim() ||
      process.env.TYPESAFE_DEFAULT_MODEL?.trim() ||
      "hs-decide-1-flash";
    const allowedHosts = (process.env.MEMFORGE_DECISION_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    decisionProvider = createDecisionProvider(
      providerName,
      {
        endpoint: hsEndpoint,
        apiKey: decisionApiKey,
        model: decisionModel,
        timeoutMs: Number(process.env.MEMFORGE_DECISION_TIMEOUT_MS ?? "12000"),
        options: { allowedHosts },
      },
      { logger },
    );
  }

  const distillerModel =
    process.env.MEMFORGE_DISTILLER_MODEL?.trim() ||
    process.env.LLM_PRIMARY_MODEL?.trim() ||
    process.env.LLM_MODEL?.trim() ||
    "qwen-plus";
  const memoryDistiller =
    upstreamBaseUrl && upstreamApiKey
      ? new LlmMemoryDistiller({
          baseUrl: upstreamBaseUrl,
          apiKey: upstreamApiKey,
          model: distillerModel,
          piiDefense,
          logger,
        })
      : undefined;

  const authGuard = TenantAuthGuard.fromEnv(process.env);
  const adminAuthGuard = PanelAdminAuthGuard.fromEnv(process.env);
  const rateLimiter = DomainRateLimiter.fromEnv(process.env, { stateStore });
  const otlpExporter = OtlpSpanExporter.fromEnv(process.env);
  const panelAdminToken = process.env.MEMFORGE_PANEL_ADMIN_TOKEN?.trim() || "";
  const vllmUrl = process.env.MEMFORGE_VLLM_URL?.trim() || "";
  const vllmApiKey = process.env.MEMFORGE_VLLM_API_KEY?.trim() || "";

  const app = createMemForgeProxyApp({
    upstreamBaseUrl,
    ...(upstreamApiKey ? { upstreamApiKey } : {}),
    registry,
    piiDefense,
    ledger,
    casStore,
    memoryStore,
    skillRegistry,
    routingTable,
    refineQueue,
    eventHub,
    auditRecorder,
    stateStore,
    toolGateway,
    ontologyRsiUrl,
    posttrainDir,
    authGuard,
    adminAuthGuard,
    ...(panelAdminToken ? { panelAdminToken } : {}),
    rateLimiter,
    otlpExporter,
    ...(vllmUrl ? { vllmUrl } : {}),
    ...(vllmApiKey ? { vllmApiKey } : {}),
    ...(memoryDistiller ? { memoryDistiller } : {}),
    ...(decisionProvider ? { decisionProvider } : {}),
    logger,
  });

  const server = serve({ fetch: app.fetch, port }, () => {
    logger.info("proxy.started", {
      port,
      panelUrl: `http://127.0.0.1:${port}/panel`,
      ontologyRsiUrl,
      domains: registry.listDomainIds(),
      ledgerKind: ledger.sink.kind,
      stateBackend: stateStore.kind,
      hydrated: hydratedSummary,
    });
  });

  const hygieneIntervalSec = Number(process.env.MEMFORGE_HYGIENE_INTERVAL_SEC ?? "0");
  let hygieneTimer: ReturnType<typeof setInterval> | null = null;
  if (Number.isFinite(hygieneIntervalSec) && hygieneIntervalSec > 0 && ontologyRsiUrl) {
    const runScheduledHygiene = async (): Promise<void> => {
      for (const domId of registry.listDomainIds()) {
        try {
          const resp = await fetch(
            `${ontologyRsiUrl.replace(/\/+$/, "")}/v1/domains/${encodeURIComponent(domId)}/hygiene`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ dry_run: true }),
              signal: AbortSignal.timeout(15_000),
            },
          );
          if (!resp.ok) continue;
          const report = (await resp.json()) as Record<string, unknown>;
          const staleCount = Array.isArray(report.stale_candidates) ? report.stale_candidates.length : 0;
          const conflictCount = Array.isArray(report.conflict_proposals) ? report.conflict_proposals.length : 0;
          if (staleCount > 0 || conflictCount > 0) {
            eventHub.publish("hygiene_report", { kind: "scheduled_drift", domain_id: domId, ...report });
          }
        } catch {
          // Fail-soft: scheduled hygiene never impacts online proxy availability
        }
      }
    };
    hygieneTimer = setInterval(() => void runScheduledHygiene(), Math.max(60, hygieneIntervalSec) * 1_000);
    hygieneTimer.unref();
  }

  const shutdown = async (): Promise<void> => {
    if (hygieneTimer) clearInterval(hygieneTimer);
    server.close();
    await refineQueue.drain();
    await Promise.all([
      casStore.flushSharedWrites(),
      memoryStore.flushSharedWrites(),
      routingTable.flushSharedWrites(),
      refineQueue.flushSharedWrites(),
      auditRecorder.flushSharedWrites(),
    ]);
    await eventHub.close();
    await otlpExporter.close();
    await ledger.close();
    await stateStore.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main();
