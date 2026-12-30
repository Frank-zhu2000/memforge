import { describe, expect, it, vi } from "vitest";
import { MEMFORGE_MCP_TOOLS, MemForgeMcpServer } from "../src/index.js";

describe("@memforge/mcp — Standard MCP JSON-RPC 2.0 Server Bridge", () => {
  it("handles initialize, tools/list, and tools/call forwarding API key & domain headers", async () => {
    const mockFetch: typeof fetch = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/domains")) {
        expect((init?.headers as Record<string, string>)["X-MemForge-Api-Key"]).toBe("mf_mcp_key");
        return new Response(JSON.stringify({ domains: [{ domain_id: "sre" }] }), { status: 200 });
      }
      if (u.endsWith("/v1/domains/sre/query")) {
        return new Response(
          JSON.stringify({ domain_id: "sre", query_backend: "falkordb_cypher", visible_edges: [] }),
          { status: 200 },
        );
      }
      if (u.endsWith("/v1/domains/sre/refine")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { async: boolean };
        expect(body.async).toBe(true);
        return new Response(JSON.stringify({ job_id: "job-mcp-1", status: "queued" }), { status: 202 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const server = new MemForgeMcpServer({
      proxyUrl: "http://127.0.0.1:8787",
      ontologyRsiUrl: "http://127.0.0.1:8790",
      apiKey: "mf_mcp_key",
      fetcher: mockFetch,
    });

    // 1. initialize handshake
    const initResp = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(initResp?.result?.protocolVersion).toBe("2024-11-05");
    expect((initResp?.result?.serverInfo as { name: string }).name).toBe("memforge-mcp");

    // 2. notifications/initialized produces no response
    expect(await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();

    // 3. tools/list returns all 7 domain-agnostic MCP tools
    const listResp = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = listResp?.result?.tools as typeof MEMFORGE_MCP_TOOLS;
    expect(tools).toHaveLength(7);
    expect(tools.map((t) => t.name)).toContain("memforge_ontology_query");
    expect(tools.map((t) => t.name)).toContain("memforge_refine_async");

    // 4. tools/call: list domains, ontology query, async refine
    const domCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "memforge_list_domains", arguments: {} },
    });
    expect(domCall?.result?.isError).toBe(false);
    expect(JSON.stringify(domCall?.result?.content)).toContain("sre");

    const ontCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "memforge_ontology_query", arguments: { domain_id: "sre", query: "OOM runbook" } },
    });
    expect(ontCall?.result?.isError).toBe(false);
    expect(JSON.stringify(ontCall?.result?.content)).toContain("falkordb_cypher");

    const refCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "memforge_refine_async",
        arguments: { domain_id: "sre", evidence_summary: "New runbook step", delta_rule_item: "Check memory limit first" },
      },
    });
    expect(refCall?.result?.isError).toBe(false);
    expect(JSON.stringify(refCall?.result?.content)).toContain("job-mcp-1");
  });
});
