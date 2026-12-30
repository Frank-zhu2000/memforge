import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DomainIsolationError, DomainIsolationGuard, DomainPackRegistry } from "@memforge/domain-pack";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import {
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
});
