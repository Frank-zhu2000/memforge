import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DomainIsolationError, DomainIsolationGuard, DomainPackRegistry } from "@memforge/domain-pack";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import {
  DeclarativeBusinessAdapterRouter,
  KnowledgeToolGateway,
  LocalCodeGraphEngine,
  LocalWikiEngine,
  ToolGatewayError,
} from "../src/index.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

describe("@memforge/knowledge — /v3/tools/list & /v3/tools/call", () => {
  it("lists role-scoped tools and enforces cross-role ACLs", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const guard = new DomainIsolationGuard(registry);
    const piiDefense = new PiiDefenseEngine({ registry });
    const gateway = new KnowledgeToolGateway({ isolationGuard: guard, piiDefense });

    const auditorTools = gateway.listTools({ domainId: "ecommerce", roleId: "document_auditor" });
    expect(auditorTools.tools.map((t) => t.tool_id)).toEqual([
      "ecom_ontology_query",
      "ecom_sop_wiki_search",
      "ecom_document_evidence_fetch",
    ]);

    const guideTools = gateway.listTools({ domainId: "ecommerce", roleId: "shopping_guide" });
    expect(guideTools.tools.map((t) => t.tool_id)).not.toContain("ecom_document_evidence_fetch");
  });

  it("executes codegraph, wiki, ontology-rsi proxy, and business-adapter tools with PII output defense", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const guard = new DomainIsolationGuard(registry);
    const piiDefense = new PiiDefenseEngine({ registry });

    const codeGraphEngine = new LocalCodeGraphEngine({
      rootDir: path.join(REPO_ROOT, "kernel", "packages", "domain-pack", "src"),
    });
    const wikiEngine = new LocalWikiEngine({
      docsRoot: path.join(REPO_ROOT, "docs"),
    });

    const mockFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ domain_id: "ecommerce", visible_edges: [{ fact: "生鲜不支持7天无理由" }] }),
        { status: 200 },
      ),
    );

    const gateway = new KnowledgeToolGateway({
      isolationGuard: guard,
      piiDefense,
      ontologyRsiUrl: "http://127.0.0.1:8790",
      codeGraphEngine,
      wikiEngine,
      fetcher: mockFetch,
    });

    // 1. CodeGraph explore & callers in engineering domain
    const cgRes = await gateway.callTool({
      domainId: "engineering",
      roleId: "builder",
      toolId: "eng_codegraph_explore",
      args: { action: "explore", query: "DomainIsolationGuard" },
    });
    expect(cgRes.engine).toBe("codegraph");
    expect(Number(cgRes.result.count)).toBeGreaterThanOrEqual(1);

    // 2. Wiki search in engineering domain
    const wikiRes = await gateway.callTool({
      domainId: "engineering",
      roleId: "scout",
      toolId: "eng_wiki_search",
      args: { action: "search", query: "bitemporal" },
    });
    expect(wikiRes.engine).toBe("wiki");
    expect(Array.isArray(wikiRes.result.hits)).toBe(true);

    // 3. Ontology-RSI HTTP proxy in ecommerce domain
    const ontRes = await gateway.callTool({
      domainId: "ecommerce",
      roleId: "document_auditor",
      toolId: "ecom_ontology_query",
      args: { query: "生鲜退货", as_of: "2026-11-15T09:00:00Z" },
    });
    expect(ontRes.engine).toBe("ontology-rsi");

    // 4. Business adapter scrubs PII on output and blocks raw payment secrets
    gateway.registerBusinessAdapter("ecom_document_evidence_fetch", () => ({
      order_id: "ORD-1",
      contact: "买家手机 13800138000",
    }));
    const bizRes = await gateway.callTool({
      domainId: "ecommerce",
      roleId: "document_auditor",
      toolId: "ecom_document_evidence_fetch",
      args: { order_id: "ORD-1" },
    });
    expect(bizRes.result.contact).toBe("买家手机 [REDACTED:cn_mobile]");

    // Cross-role attempt blocked fail-closed
    await expect(
      gateway.callTool({
        domainId: "ecommerce",
        roleId: "shopping_guide",
        toolId: "ecom_document_evidence_fetch",
        args: { order_id: "ORD-1" },
      }),
    ).rejects.toThrow(DomainIsolationError);

    // Payment secret in adapter output blocked (422)
    gateway.registerBusinessAdapter("ecom_document_evidence_fetch", () => ({
      raw: "mch_key=AbCdEfGh1234567890xy",
    }));
    await expect(
      gateway.callTool({
        domainId: "ecommerce",
        roleId: "document_auditor",
        toolId: "ecom_document_evidence_fetch",
        args: { order_id: "ORD-2" },
      }),
    ).rejects.toThrow(ToolGatewayError);
  });

  it("routes business-adapter tools via read-only HTTP GET with circuit breaker & local pack fallback", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const guard = new DomainIsolationGuard(registry);
    const piiDefense = new PiiDefenseEngine({ registry });

    // 1. Healthy remote read-only HTTP GET
    const liveFetch: typeof fetch = vi.fn(async (url, init) => {
      expect(init?.method).toBe("GET");
      expect(String(url)).toContain("sku_key=SKU-DOWN-M");
      return new Response(
        JSON.stringify({ found: true, sku: { sku_key: "SKU-DOWN-M", list_price_cents: 69900 } }),
        { status: 200 },
      );
    });
    const router = new DeclarativeBusinessAdapterRouter({
      registry,
      env: { MEMFORGE_BIZ_ADAPTER_ECOMMERCE_URL: "http://127.0.0.1:9999/api/readonly" },
      fetcher: liveFetch,
      failureThreshold: 2,
      cooldownMs: 30_000,
    });
    const gwLive = new KnowledgeToolGateway({
      isolationGuard: guard,
      piiDefense,
      defaultBusinessAdapter: router.asHandler(),
    });
    const okRes = await gwLive.callTool({
      domainId: "ecommerce",
      roleId: "shopping_guide",
      toolId: "ecom_catalog_pricing_lookup",
      args: { sku_key: "SKU-DOWN-M" },
    });
    expect(okRes.result.found).toBe(true);
    expect((okRes.result._adapter_meta as { source: string }).source).toBe("remote_http");

    // 2. Upstream outage trips circuit breaker after 2 failures and falls back cleanly to pack adapters.py!
    const failingFetch: typeof fetch = vi.fn(async () => new Response("down", { status: 503 }));
    const cbRouter = new DeclarativeBusinessAdapterRouter({
      registry,
      env: { MEMFORGE_BIZ_ADAPTER_ECOMMERCE_URL: "http://127.0.0.1:9999/api/readonly" },
      fetcher: failingFetch,
      failureThreshold: 2,
      cooldownMs: 30_000,
    });
    const gwFallback = new KnowledgeToolGateway({
      isolationGuard: guard,
      piiDefense,
      defaultBusinessAdapter: cbRouter.asHandler(),
    });
    const fb1 = await gwFallback.callTool({
      domainId: "ecommerce",
      roleId: "shopping_guide",
      toolId: "ecom_catalog_pricing_lookup",
      args: { sku_key: "SKU-FRESH-001" },
    });
    const fb2 = await gwFallback.callTool({
      domainId: "ecommerce",
      roleId: "shopping_guide",
      toolId: "ecom_catalog_pricing_lookup",
      args: { sku_key: "SKU-FRESH-001" },
    });
    expect(fb1.result.found).toBe(true);
    expect(fb2.result.found).toBe(true);
    expect(cbRouter.getCircuitStatus("ecommerce", "ecom_catalog_pricing_lookup").state).toBe("open");

    // 3rd call skips failing fetch completely because circuit is open!
    const fb3 = await gwFallback.callTool({
      domainId: "ecommerce",
      roleId: "shopping_guide",
      toolId: "ecom_catalog_pricing_lookup",
      args: { sku_key: "SKU-FRESH-001" },
    });
    expect((fb3.result._adapter_meta as { fallback_reason: string }).fallback_reason).toBe("circuit_open");
    expect(failingFetch).toHaveBeenCalledTimes(2);
  });

  it("delegates CodeGraph queries to external .codegraph/ Rust CLI when available and fails soft to local scanner", () => {
    const srcRoot = path.join(REPO_ROOT, "kernel", "packages", "domain-pack", "src");

    // 1. External CLI healthy -> uses external_codegraph_cli backend directly
    const invokedArgs: string[][] = [];
    const extEngine = new LocalCodeGraphEngine({
      rootDir: srcRoot,
      enableExternalCli: true,
      externalRunner: (_cli, args) => {
        invokedArgs.push([...args]);
        return "Symbol: DomainIsolationGuard (kernel/packages/domain-pack/src/isolation.ts:12)\nCallers: KnowledgeToolGateway";
      },
    });
    const extRes = extEngine.execute({ action: "impact", symbol: "DomainIsolationGuard" });
    expect(extRes.backend).toBe("external_codegraph_cli");
    expect(String(extRes.output)).toContain("DomainIsolationGuard");
    expect(invokedArgs).toEqual([["explore", "impact DomainIsolationGuard"]]);

    // 2. External CLI unavailable/throws -> fail-soft fallback to built-in regex scanner
    const fallbackEngine = new LocalCodeGraphEngine({
      rootDir: srcRoot,
      enableExternalCli: true,
      externalRunner: () => {
        throw new Error("ENOENT: codegraph binary not found");
      },
    });
    const fbRes = fallbackEngine.execute({ action: "explore", query: "DomainIsolationGuard" });
    expect(fbRes.backend).toBe("local_regex_scanner");
    expect(Number(fbRes.count)).toBeGreaterThanOrEqual(1);
  });

  it("serves 3rd declarative Domain Pack (pack-sre) adapter & PII defense with zero kernel code changes", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const guard = new DomainIsolationGuard(registry);
    const piiDefense = new PiiDefenseEngine({ registry });
    const router = new DeclarativeBusinessAdapterRouter({ registry });
    const gateway = new KnowledgeToolGateway({
      isolationGuard: guard,
      piiDefense,
      defaultBusinessAdapter: router.asHandler(),
    });

    const res = await gateway.callTool({
      domainId: "sre",
      roleId: "oncall_responder",
      toolId: "sre_alert_context_fetch",
      args: { alert_code: "ALT-GW-P99" },
    });
    expect(res.result.found).toBe(true);
    expect((res.result.alert as { service: string }).service).toBe("gateway-edge");

    // Cross-domain ACL: sre can read engineering, strictly denied from ecommerce
    expect(guard.canReadDomain({ requesterDomainId: "sre", targetDomainId: "engineering" })).toBe(true);
    expect(guard.canReadDomain({ requesterDomainId: "sre", targetDomainId: "ecommerce" })).toBe(false);

    // SRE PII extension blocks k8s_service_account_token & redacts internal private IP
    const blocked = piiDefense.screenText("kube_token=eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9_demo", {
      domainId: "sre",
    });
    expect(blocked.kind).toBe("block");
    if (blocked.kind === "block") {
      expect(blocked.blockedRules).toContain("k8s_service_account_token");
    }

    const redacted = piiDefense.screenText("upstream node 10.24.88.19:6443 timed out", {
      domainId: "sre",
    });
    expect(redacted.kind).toBe("redact");
    if (redacted.kind === "redact") {
      expect(redacted.ledgerText).toContain("[REDACTED:internal_host_ip]");
      expect(redacted.ledgerText).not.toContain("10.24.88.19");
    }
  });
});
