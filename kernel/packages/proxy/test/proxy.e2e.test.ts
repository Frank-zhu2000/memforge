import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDomainId } from "@memforge/contracts";
import { CasAssetStore, InMemorySharedStateStore } from "@memforge/core";
import { createDecisionProvider } from "@memforge/decision";
import { DomainIsolationGuard, DomainPackRegistry } from "@memforge/domain-pack";
import { AtifLedgerWriter, JsonlAtifSink } from "@memforge/ledger";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import {
  createMemForgeProxyApp,
  DomainRateLimiter,
  OtlpSpanExporter,
  PanelAdminAuthGuard,
  ProxyRoutingTable,
  RefineJobQueue,
  signTenantJwt,
  TenantAuthGuard,
} from "../src/index.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

function startLocalServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        handler(req, Buffer.concat(chunks).toString("utf8"), res);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("MemForge Proxy E2E (real HTTP upstream + real hs-decide mock + real JSONL ledger)", () => {
  let upstreamServer: http.Server;
  let upstreamUrl: string;
  let hsDecideServer: http.Server;
  let hsDecideUrl: string;
  let lastUpstreamBody: Record<string, unknown> | null = null;
  let tmpLedgerDir: string;

  beforeAll(async () => {
    tmpLedgerDir = mkdtempSync(path.join(REPO_ROOT, "data-e2e-ledger-"));

    const upstream = await startLocalServer((req, body, res) => {
      const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
      lastUpstreamBody = parsed;
      if (req.url === "/v1/chat/completions" && parsed.stream === true) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          'data: {"id":"cmpl-sse","model":"gpt-4o","choices":[{"delta":{"content":"流式结论："}}]}\n\n' +
            'data: {"id":"cmpl-sse","model":"gpt-4o","choices":[{"delta":{"content":"已核验退换货规则"}}],"usage":{"prompt_tokens":64,"completion_tokens":18}}\n\n' +
            "data: [DONE]\n\n",
        );
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/v1/messages") {
        res.end(
          JSON.stringify({
            id: "msg_1",
            model: parsed.model ?? "claude-mock",
            content: [{ type: "text", text: "审单结论：缺少子公司授权函，请转人工复核。联系电话 13900139000" }],
            usage: { input_tokens: 88, output_tokens: 34 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: "chatcmpl_1",
          model: parsed.model ?? "gpt-mock",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "推荐 M 码修身羽绒服，当前活动有效。" },
            },
          ],
          usage: { prompt_tokens: 110, completion_tokens: 42 },
        }),
      );
    });
    upstreamServer = upstream.server;
    upstreamUrl = upstream.baseUrl;

    const hs = await startLocalServer((_req, body, res) => {
      const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
      const state = String(parsed.state ?? "");
      const label = state.includes("冲突") ? "conflict" : "reinforcement";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: parsed.model ?? "hs-decide-1-flash",
          answers: {
            memory_change: {
              type: "choice",
              choice: label,
              probabilities: { [label]: 0.93, none: 0.07 },
              confidence: 0.93,
            },
          },
        }),
      );
    });
    hsDecideServer = hs.server;
    hsDecideUrl = hs.baseUrl;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    await new Promise<void>((resolve) => hsDecideServer.close(() => resolve()));
    rmSync(tmpLedgerDir, { recursive: true, force: true });
  });

  it("enforces domain isolation, blocks payment secrets (422), redacts PII before LLM & ledger, routes LoRA with rollback, and logs hs-decide gates", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const guard = new DomainIsolationGuard(registry);
    const piiDefense = new PiiDefenseEngine({ registry });
    const ledger = AtifLedgerWriter.fromConfig({ kind: "jsonl", directory: tmpLedgerDir });
    const casStore = new CasAssetStore({ ledger });
    const routingTable = new ProxyRoutingTable(guard);

    const v1 = casStore.proposeCandidate({
      domainId: parseDomainId("ecommerce"),
      assetType: "memory_prompt",
      assetId: "ecom-audit-prompt",
      content: "v1 prompt",
      expectedPrevSha256: "",
      flywheelSource: "outer_harness",
      evalRunId: "eval-seed-1",
      diffSummary: "v1",
      createdBy: "seed",
    });
    casStore.resolveCandidate({
      domainId: parseDomainId("ecommerce"),
      assetType: "memory_prompt",
      assetId: "ecom-audit-prompt",
      version: v1.version,
      evalPassed: true,
      evalRunId: "eval-seed-1",
      actor: "seed",
    });
    const v2 = casStore.proposeCandidate({
      domainId: parseDomainId("ecommerce"),
      assetType: "memory_prompt",
      assetId: "ecom-audit-prompt",
      content: "v2 prompt",
      expectedPrevSha256: v1.contentSha256,
      flywheelSource: "outer_harness",
      evalRunId: "eval-seed-2",
      diffSummary: "v2",
      createdBy: "seed",
    });
    casStore.resolveCandidate({
      domainId: parseDomainId("ecommerce"),
      assetType: "memory_prompt",
      assetId: "ecom-audit-prompt",
      version: v2.version,
      evalPassed: true,
      evalRunId: "eval-seed-2",
      actor: "seed",
    });

    routingTable.upsertRoute({
      domainId: parseDomainId("ecommerce"),
      slotId: "ecom_doc_audit_v1",
      loraVersion: "v1.2.0",
      targetModel: "qwen3-8b-ecom-audit-v1.2",
      roleId: "document_auditor",
      scenarioId: "document_audit",
      stage: "full",
    });

    const decisionProvider = createDecisionProvider("local-hs-decide", {
      endpoint: hsDecideUrl,
      apiKey: "",
      model: "hs-decide-1-flash",
      timeoutMs: 3_000,
    });

    const app = createMemForgeProxyApp({
      upstreamBaseUrl: upstreamUrl,
      registry,
      piiDefense,
      ledger,
      casStore,
      decisionProvider,
      routingTable,
    });

    // 1. Health & Domains discovery
    const healthResp = await app.request("/health");
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as { domains: string[] };
    expect(healthJson.domains).toEqual(["ecommerce", "engineering", "sre"]);

    // 2. Unknown domain fail-closed (403)
    const unknownResp = await app.request("/v1/domains/unknown_biz/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(unknownResp.status).toBe(403);

    // 3. Payment secret -> hard HTTP 422 block, NEVER reaches upstream LLM
    lastUpstreamBody = null;
    const blockedResp = await app.request("/v1/domains/ecommerce/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MemForge-Role": "shopping_guide",
        "X-MemForge-Scenario": "shopping_guide",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "核对商户密钥 mch_key=AbCdEfGh1234567890xy" }],
      }),
    });
    expect(blockedResp.status).toBe(422);
    expect(lastUpstreamBody).toBeNull();
    const blockedJson = (await blockedResp.json()) as {
      error: string;
      blocked_rules: string[];
      hits: Array<{ preview: string }>;
    };
    expect(blockedJson.error).toBe("pii_blocked");
    expect(blockedJson.blocked_rules).toEqual(["payment_trade_token"]);
    expect(blockedJson.hits[0]?.preview).not.toContain("AbCdEfGh1234567890xy");

    // 4. Document audit via Anthropic /messages -> hits LoRA full route + redacts BOTH user & assistant PII in ledger
    const auditResp = await app.request("/v1/domains/ecommerce/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MemForge-Role": "document_auditor",
        "X-MemForge-Scenario": "document_audit",
        "X-MemForge-Session-Id": "sess-audit-99",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        messages: [{ role: "user", content: "审单：客户手机号 13800138000，税号 91310115MA1K3AB12X" }],
      }),
    });
    expect(auditResp.status).toBe(200);
    expect(auditResp.headers.get("x-memforge-route-mode")).toBe("lora_full");
    expect(lastUpstreamBody?.model).toBe("qwen3-8b-ecom-audit-v1.2");
    // Default fail-safe: upstream also receives redacted text
    expect(JSON.stringify(lastUpstreamBody)).not.toContain("13800138000");

    // 5. Instant LoRA rollback -> next request immediately falls back to base model (SSE stream:true + context injection!)
    expect(routingTable.rollback("ecommerce", "ecom_doc_audit_v1")).toBe(true);
    const rolledBackResp = await app.request("/v1/domains/ecommerce/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MemForge-Role": "document_auditor",
        "X-MemForge-Scenario": "document_audit",
        "X-MemForge-Inject-Context": "true",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "复核退款单据" }],
      }),
    });
    expect(rolledBackResp.status).toBe(200);
    expect(rolledBackResp.headers.get("x-memforge-route-mode")).toBe("base");
    expect(lastUpstreamBody?.model).toBe("gpt-4o");
    expect(JSON.stringify(lastUpstreamBody?.messages)).toContain("[MemForge Role:document_auditor]");

    // 6. Real HTTP call to hs-decide-1-flash 0.8B decision endpoint (with PII redaction before model)
    const decResp = await app.request("/v1/domains/ecommerce/decision/evaluate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        state: "规则冲突：买家13800138000对应生鲜类目新条款覆盖旧条款",
        gate_type: "jev_l3_change",
      }),
    });
    expect(decResp.status).toBe(200);
    const decJson = (await decResp.json()) as {
      evaluation: { kind: string; label: string; shouldTriggerOuterFlywheel: boolean };
    };
    expect(decJson.evaluation.kind).toBe("immediate");
    expect(decJson.evaluation.label).toBe("conflict");
    expect(decJson.evaluation.shouldTriggerOuterFlywheel).toBe(true);

    // 6b. Hard external reward ingest (unknown signal rejected 400; valid negative signal redacts & triggers outer flywheel)
    const badReward = await app.request("/v1/domains/ecommerce/rewards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signal_id: "ci_unit_and_lint_pass", reward_score: -1 }),
    });
    expect(badReward.status).toBe(400);

    const goodReward = await app.request("/v1/domains/ecommerce/rewards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        signal_id: "audit_human_review_match",
        reward_score: -0.9,
        correction_text: "人工驳回：联系电话 13800138000 未提供授权函",
      }),
    });
    expect(goodReward.status).toBe(200);
    const rewJson = (await goodReward.json()) as { outer_flywheel_trigger: { shouldFire: boolean } };
    expect(rewJson.outer_flywheel_trigger.shouldFire).toBe(true);

    // 6c. 1-second atomic CAS asset rollback via HTTP
    const rbResp = await app.request("/v1/domains/ecommerce/assets/memory_prompt/ecom-audit-prompt/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "oncall", reason: "regression spike" }),
    });
    expect(rbResp.status).toBe(200);
    const rbJson = (await rbResp.json()) as { restored_active_version: number };
    expect(rbJson.restored_active_version).toBe(1);

    // 6d. Inner-flywheel LoRA rollout API enforces approval_ref (403 without) and applies canary + rollback
    const unapprovedRoute = await app.request("/v1/domains/ecommerce/routes/lora", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slot_id: "ecom_doc_audit_v1",
        lora_version: "v2.0.0",
        target_model: "qwen3-8b-ecom-audit-v2",
        stage: "canary",
        canary_percent: 20,
        eval_run_id: "eval-pt-1",
      }),
    });
    expect(unapprovedRoute.status).toBe(403);

    const approvedRoute = await app.request("/v1/domains/ecommerce/routes/lora", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slot_id: "ecom_doc_audit_v1",
        lora_version: "v2.0.0",
        target_model: "qwen3-8b-ecom-audit-v2",
        stage: "full",
        eval_run_id: "eval-pt-1",
        approval_ref: "APPR-2026-1129-01",
      }),
    });
    expect(approvedRoute.status).toBe(200);

    const offRoute = await app.request("/v1/domains/ecommerce/routes/lora", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slot_id: "ecom_doc_audit_v1", stage: "off", reason: "drill" }),
    });
    expect(offRoute.status).toBe(200);

    // 7. Flush & verify persisted JSONL ATIF ledger files (zero PII anywhere!)
    await ledger.close();
    const jsonlSink = ledger.sink as JsonlAtifSink;
    const trajectories = jsonlSink.readRows("atif_trajectories");
    expect(trajectories).toHaveLength(2);
    expect(trajectories[0]?.domain_id).toBe("ecommerce");
    expect(trajectories[0]?.lora_slot_id).toBe("ecom_doc_audit_v1");
    expect(trajectories[0]?.user_input_redacted).toContain("[REDACTED:cn_mobile]");
    expect(trajectories[0]?.user_input_redacted).toContain("[REDACTED:tax_id]");
    expect(trajectories[0]?.assistant_output).toContain("[REDACTED:cn_mobile]");
    expect(trajectories[0]?.assistant_output).not.toContain("13900139000");
    // Verify starter skills seeded from pack-ecommerce/loadouts/ are recorded in skill_versions_json
    expect(trajectories[0]?.skill_versions_json).toContain("ecom_audit_evidence_checklist");
    // Verify SSE stream:true response was parsed into lossless assistant_output & tokens
    expect(trajectories[1]?.assistant_output).toBe("流式结论：已核验退换货规则");
    expect(trajectories[1]?.input_tokens).toBe(64);
    expect(trajectories[1]?.output_tokens).toBe(18);

    const gateLogs = jsonlSink.readRows("decision_gate_logs");
    expect(gateLogs).toHaveLength(1);
    expect(gateLogs[0]?.state_redacted).toContain("[REDACTED:cn_mobile]");
    expect(gateLogs[0]?.state_redacted).not.toContain("13800138000");
    expect(gateLogs[0]?.chosen_label).toBe("conflict");
  });

  it("enforces multi-tenant auth/rate-limit, async /refine queue, auto circuit-breaker with vLLM unload, and Prometheus /metrics", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const piiDefense = new PiiDefenseEngine({ registry });
    const ledger = AtifLedgerWriter.fromConfig({ kind: "memory" });
    const refineQueue = new RefineJobQueue();

    const vllmUnloaded: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/unload_lora_adapter")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { lora_name: string };
        vllmUnloaded.push(body.lora_name);
        return new Response("unloaded", { status: 200 });
      }
      if (u.endsWith("/v1/eval/gate")) {
        return new Response(
          JSON.stringify({
            eval_run_id: "eval-cb-1",
            passed: true,
            pass_rate: 1.0,
            security_leak_rate: 0.0,
            regressed_count: 0,
            summary: "PASS",
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/v1/feedback/trace")) {
        return new Response(JSON.stringify({ accepted: true }), { status: 200 });
      }
      if (u.endsWith("/v1/systemone")) {
        return new Response(
          JSON.stringify({
            answers: {
              memory_change: { choice: "conflict", confidence: 0.91, probabilities: { conflict: 0.91 } },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          id: "chat-ok",
          model: "base-llm",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200 },
      );
    };

    const jwtSecret = "unit-test-jwt-secret-memforge";
    const authGuard = new TenantAuthGuard({
      apiKeys: [
        {
          key: "mf_ecom_key",
          tenant_id: "tenant-ecom",
          domains: ["ecommerce"],
          roles: ["document_auditor", "operations"],
          rpm: 100,
        },
      ],
      jwtSecret,
    });
    const rateLimiter = new DomainRateLimiter(2);
    const decisionProvider = createDecisionProvider(
      "local-hs-decide",
      { endpoint: "http://127.0.0.1:8000", model: "hs-decide-1-flash", timeoutMs: 2000 },
      { fetcher: mockFetch },
    );

    const app = createMemForgeProxyApp({
      upstreamBaseUrl: "http://127.0.0.1:9999",
      registry,
      piiDefense,
      ledger,
      ontologyRsiUrl: "http://127.0.0.1:8790",
      decisionProvider,
      authGuard,
      rateLimiter,
      refineQueue,
      vllmUrl: "http://127.0.0.1:8001",
      circuitBreakerMinSamples: 2,
      fetcher: mockFetch,
    });

    // 1. Auth enforcement: missing key -> 401; wrong domain -> 403; wrong role -> 403
    const noKey = await app.request("/v1/domains");
    expect(noKey.status).toBe(401);
    expect(noKey.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const crossDom = await app.request("/v1/domains/engineering/memory/assemble", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MemForge-Api-Key": "mf_ecom_key" },
      body: JSON.stringify({}),
    });
    expect(crossDom.status).toBe(403);

    const crossRole = await app.request("/v1/domains/ecommerce/memory/assemble", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MemForge-Api-Key": "mf_ecom_key",
        "X-MemForge-Role": "shopping_guide",
      },
      body: JSON.stringify({}),
    });
    expect(crossRole.status).toBe(403);

    // 2. HS256 JWT + Per-domain RPM Rate Limiter (defaultRpm=2 -> 3rd call hits 429)
    const jwt = signTenantJwt(
      { sub: "jwt-eng", domains: ["engineering"], exp: Math.floor(Date.now() / 1000) + 300 },
      jwtSecret,
    );
    const r1 = await app.request("/v1/domains/engineering/memory/assemble", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}`, "X-MemForge-Role": "builder" },
      body: JSON.stringify({}),
    });
    const r2 = await app.request("/v1/domains/engineering/memory/assemble", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}`, "X-MemForge-Role": "builder" },
      body: JSON.stringify({}),
    });
    const r3 = await app.request("/v1/domains/engineering/memory/assemble", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}`, "X-MemForge-Role": "builder" },
      body: JSON.stringify({}),
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    // 3. Async /refine (202 Accepted) -> drains cleanly -> GET /v1/jobs/:jobId succeeded
    const asyncRef = await app.request("/v1/domains/ecommerce/refine?async=true", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MemForge-Api-Key": "mf_ecom_key",
        "X-MemForge-Role": "document_auditor",
      },
      body: JSON.stringify({
        page_id: "async-rules-page",
        is_manual_refine: true,
        hard_verified: true,
        evidence_summary: "Async rule update verified",
        delta_ops: [{ kind: "append_item", sectionId: "rules", item: "异步精炼规则条目" }],
      }),
    });
    expect(asyncRef.status).toBe(202);
    const queuedJob = (await asyncRef.json()) as { job_id: string; status: string };
    await refineQueue.drain();

    const jobPoll = await app.request(`/v1/jobs/${queuedJob.job_id}`, {
      headers: { "X-MemForge-Api-Key": "mf_ecom_key" },
    });
    expect(jobPoll.status).toBe(200);
    const doneJob = (await jobPoll.json()) as { status: string; result: { outcome: string } };
    expect(doneJob.status).toBe("succeeded");
    expect(doneJob.result.outcome).toBe("promoted");

    // 4. Autonomous Inner -> Outer Circuit Breaker: activate LoRA canary -> mutation reward trips breaker!
    const activate = await app.request("/v1/domains/ecommerce/routes/lora", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MemForge-Api-Key": "mf_ecom_key" },
      body: JSON.stringify({
        slot_id: "ecom_doc_audit_v1",
        lora_version: "v3.0.0",
        target_model: "qwen3-8b-ecom-audit-v3",
        stage: "canary",
        canary_percent: 25,
        eval_run_id: "eval-cb-1",
        approval_ref: "APPR-CB-01",
      }),
    });
    expect(activate.status).toBe(200);

    const tripReward = await app.request("/v1/domains/ecommerce/rewards", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MemForge-Api-Key": "mf_ecom_key" },
      body: JSON.stringify({
        signal_id: "audit_human_review_match",
        reward_score: -1.0,
        hard_verified: true,
        lora_slot_id: "ecom_doc_audit_v1",
        campaign_mutation_flagged: true,
        correction_text: "大促临时新规生效，专票审单改由外飞轮补丁接管。",
      }),
    });
    expect(tripReward.status).toBe(200);
    const tripBody = (await tripReward.json()) as {
      circuit_breaker_trips: Array<{ slot_id: string; vllm_unload_status: string; refine_job_id: string | null }>;
    };
    expect(tripBody.circuit_breaker_trips).toHaveLength(1);
    expect(tripBody.circuit_breaker_trips[0]?.slot_id).toBe("ecom_doc_audit_v1");
    expect(tripBody.circuit_breaker_trips[0]?.vllm_unload_status).toBe("unloaded");
    expect(tripBody.circuit_breaker_trips[0]?.refine_job_id).toBeTruthy();
    expect(vllmUnloaded).toEqual(["qwen3-8b-ecom-audit-v3"]);
    await refineQueue.drain();

    // Verify Prometheus GET /metrics exposes all expected counters & gauges
    const metricsResp = await app.request("/metrics");
    expect(metricsResp.status).toBe(200);
    const prom = await metricsResp.text();
    expect(prom).toContain("memforge_proxy_requests_total");
    expect(prom).toContain("memforge_proxy_auth_rejects_total");
    expect(prom).toContain("memforge_proxy_rate_limit_rejects_total");
    expect(prom).toContain("memforge_circuit_breaker_trips_total");
    expect(prom).toContain("memforge_refine_jobs_total");
    expect(prom).toContain("memforge_active_lora_routes 0");
  });

  it("enforces isolated /panel administrator authentication and exports OTLP/HTTP trace spans", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const piiDefense = new PiiDefenseEngine({ registry });
    const ledger = AtifLedgerWriter.fromConfig({ kind: "memory" });

    const otlpBatches: Array<{ url: string; payload: Record<string, unknown> }> = [];
    const otlpFetch: typeof fetch = async (url, init) => {
      otlpBatches.push({
        url: String(url),
        payload: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response("{}", { status: 200 });
    };

    const otlpExporter = new OtlpSpanExporter({
      endpoint: "http://127.0.0.1:4318",
      flushThreshold: 10,
      flushIntervalMs: 0,
      fetcher: otlpFetch,
    });

    const authGuard = new TenantAuthGuard({
      apiKeys: [{ key: "mf_tenant_only", tenant_id: "t1", domains: ["ecommerce"] }],
    });
    const adminAuthGuard = new PanelAdminAuthGuard("panel-super-admin-token");

    const app = createMemForgeProxyApp({
      upstreamBaseUrl: "http://127.0.0.1:9999",
      registry,
      piiDefense,
      ledger,
      authGuard,
      adminAuthGuard,
      otlpExporter,
    });

    // 1. /health reports both admin auth & OTLP enabled
    const health = (await (await app.request("/health")).json()) as {
      panel_admin_auth_enabled: boolean;
      otlp_enabled: boolean;
    };
    expect(health.panel_admin_auth_enabled).toBe(true);
    expect(health.otlp_enabled).toBe(true);

    // 2. /panel & /api/panel/* reject unauthenticated and tenant-key callers
    const panelUnauth = await app.request("/panel");
    expect(panelUnauth.status).toBe(401);
    expect(panelUnauth.headers.get("WWW-Authenticate")).toContain("Basic");

    const apiTenantKey = await app.request("/api/panel/overview", {
      headers: { "X-MemForge-Api-Key": "mf_tenant_only" },
    });
    expect(apiTenantKey.status).toBe(401);

    // 3. Valid Basic Auth on /panel, Bearer & X-MemForge-Admin-Token on /api/panel/overview succeed
    const basicHeader = `Basic ${Buffer.from("admin:panel-super-admin-token", "utf8").toString("base64")}`;
    expect((await app.request("/panel", { headers: { Authorization: basicHeader } })).status).toBe(200);
    expect(
      (await app.request("/api/panel/overview", { headers: { Authorization: "Bearer panel-super-admin-token" } }))
        .status,
    ).toBe(200);
    expect(
      (
        await app.request("/api/panel/overview", {
          headers: { "X-MemForge-Admin-Token": "panel-super-admin-token" },
        })
      ).status,
    ).toBe(200);

    // 4. Traced /v1 request emits valid OTLP/HTTP JSON resourceSpans on flush
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const apiRes = await app.request("/v1/domains", {
      headers: { "X-MemForge-Api-Key": "mf_tenant_only", traceparent },
    });
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get("traceparent")).toBe(traceparent);

    const exported = await otlpExporter.flush();
    expect(exported).toBe(1);
    expect(otlpBatches).toHaveLength(1);
    expect(otlpBatches[0]?.url).toBe("http://127.0.0.1:4318/v1/traces");
    const resourceSpans = otlpBatches[0]?.payload.resourceSpans as Array<{
      scopeSpans: Array<{ spans: Array<{ traceId: string; spanId: string }> }>;
    }>;
    expect(resourceSpans[0]?.scopeSpans[0]?.spans[0]?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(resourceSpans[0]?.scopeSpans[0]?.spans[0]?.spanId).toBe("00f067aa0ba902b7");
    await otlpExporter.close();
  });

  it("coordinates multi-replica shared state, hot-reloads Domain Packs, and exports Histogram quantiles & LoRA ROI metrics", async () => {
    const sharedState = new InMemorySharedStateStore("mf-ha");
    const sidecarReloadCalls: string[] = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/admin/reload-packs")) {
        sidecarReloadCalls.push(String((init?.headers as Record<string, string> | undefined)?.["X-MemForge-Admin-Token"] ?? ""));
        return new Response(
          JSON.stringify({ status: "reloaded", generation: 2, domains: ["ecommerce", "engineering", "sre"] }),
          { status: 200 },
        );
      }
      if (u.endsWith("/v1/eval/gate")) {
        return new Response(
          JSON.stringify({ eval_run_id: "eval-ha", passed: true, pass_rate: 1.0, security_leak_rate: 0.0, summary: "PASS" }),
          { status: 200 },
        );
      }
      if (u.endsWith("/v1/feedback/trace")) {
        return new Response(JSON.stringify({ accepted: true }), { status: 200 });
      }
      if (u.endsWith("/v1/systemone")) {
        return new Response(
          JSON.stringify({ answers: { memory_change: { choice: "new_rule", confidence: 0.95 } } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          id: "chat-roi",
          model: "qwen3-8b-ecom-audit",
          choices: [{ message: { role: "assistant", content: "核验通过" } }],
          usage: { prompt_tokens: 120, completion_tokens: 35 },
        }),
        { status: 200 },
      );
    };

    const makeReplica = () => {
      const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
      const piiDefense = new PiiDefenseEngine({ registry });
      const ledger = AtifLedgerWriter.fromConfig({ kind: "memory" });
      const guard = new DomainIsolationGuard(registry);
      const routingTable = new ProxyRoutingTable(guard, { stateStore: sharedState });
      const refineQueue = new RefineJobQueue({ stateStore: sharedState });
      const rateLimiter = new DomainRateLimiter(2, { stateStore: sharedState });
      const adminAuthGuard = new PanelAdminAuthGuard("adm-reload-tok");
      const decisionProvider = createDecisionProvider(
        "local-hs-decide",
        { endpoint: "http://127.0.0.1:8000", model: "hs-decide-1-flash", timeoutMs: 2_000 },
        { fetcher: mockFetch },
      );
      const app = createMemForgeProxyApp({
        upstreamBaseUrl: "http://127.0.0.1:9999",
        registry,
        piiDefense,
        ledger,
        routingTable,
        refineQueue,
        rateLimiter,
        stateStore: sharedState,
        adminAuthGuard,
        panelAdminToken: "adm-reload-tok",
        ontologyRsiUrl: "http://127.0.0.1:8790",
        decisionProvider,
        fetcher: mockFetch,
      });
      return { app, routingTable, refineQueue };
    };

    const replicaA = makeReplica();
    const replicaB = makeReplica();

    // 1. Activate LoRA on Replica A -> hydrate onto Replica B -> Replica B routes to LoRA & records ROI tokens!
    replicaA.routingTable.upsertRoute({
      domainId: parseDomainId("ecommerce"),
      slotId: "ecom_doc_audit_v1",
      loraVersion: "v4.0.0",
      targetModel: "qwen3-8b-ecom-audit",
      roleId: "document_auditor",
      scenarioId: "document_audit",
      stage: "full",
    });
    await replicaA.routingTable.flushSharedWrites();
    expect(await replicaB.routingTable.hydrateFromSharedStore()).toBe(1);

    // 2. Distributed RPM rate limit (limit=2 across cluster): req1 -> A (200), req2 -> B (200), req3 -> A (429)!
    const r1 = await replicaA.app.request("/v1/domains/ecommerce/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "审单测试1" }] }),
    });
    const r2 = await replicaB.app.request("/v1/domains/ecommerce/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "审单测试2" }] }),
    });
    const r3 = await replicaA.app.request("/v1/domains/ecommerce/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MemForge-Role": "document_auditor", "X-MemForge-Scenario": "document_audit" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "审单测试3" }] }),
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-memforge-route-mode")).toBe("lora_full");
    expect(r3.status).toBe(429);

    // 3. Async /refine enqueued on Replica A is visible via GET /v1/jobs/:jobId on Replica B!
    const enq = await replicaA.app.request("/v1/domains/engineering/refine?async=true", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MemForge-Role": "builder" },
      body: JSON.stringify({
        page_id: "ha-shared-job",
        is_manual_refine: true,
        hard_verified: true,
        evidence_summary: "shared refine job",
        delta_ops: [{ kind: "append_item", sectionId: "rules", item: "多副本任务可见性校验" }],
      }),
    });
    expect(enq.status).toBe(202);
    const { job_id } = (await enq.json()) as { job_id: string };
    await replicaA.refineQueue.drain();
    await replicaA.refineQueue.flushSharedWrites();

    const pollOnB = await replicaB.app.request(`/v1/jobs/${job_id}`);
    expect(pollOnB.status).toBe(200);
    const jobOnB = (await pollOnB.json()) as { status: string; result: { outcome: string } };
    expect(jobOnB.status).toBe("succeeded");
    expect(jobOnB.result.outcome).toBe("promoted");

    // 4. Admin-protected zero-downtime hot-reload updates generation & syncs ontology-rsi sidecar
    const unauthReload = await replicaB.app.request("/api/panel/domains/reload", { method: "POST" });
    expect(unauthReload.status).toBe(401);
    expect((await replicaB.app.request("/api/panel/audit")).status).toBe(401);
    expect((await replicaB.app.request("/api/panel/events")).status).toBe(401);

    const okReload = await replicaB.app.request("/api/panel/domains/reload", {
      method: "POST",
      headers: { "X-MemForge-Admin-Token": "adm-reload-tok" },
    });
    expect(okReload.status).toBe(200);
    const reloadBody = (await okReload.json()) as {
      status: string;
      generation: number;
      ontology_rsi: { ok: boolean; generation: number };
    };
    expect(reloadBody.status).toBe("reloaded");
    expect(reloadBody.generation).toBe(2);
    expect(reloadBody.ontology_rsi.ok).toBe(true);
    expect(sidecarReloadCalls).toEqual(["adm-reload-tok"]);

    // Verify immutable audit log & SSE stream on Replica B under admin token
    const auditB = await replicaB.app.request("/api/panel/audit", {
      headers: { "X-MemForge-Admin-Token": "adm-reload-tok" },
    });
    expect(auditB.status).toBe(200);
    const auditBJson = (await auditB.json()) as { events: Array<{ action: string; outcome: string }> };
    expect(auditBJson.events.some((e) => e.action === "domain_pack_reload" && e.outcome === "succeeded")).toBe(true);

    // 5. Prometheus /metrics exposes native Histogram buckets, LoRA ROI tokens, state backend & pack generation
    const metricsText = await (await replicaB.app.request("/metrics")).text();
    expect(metricsText).toContain("# TYPE memforge_proxy_request_duration_ms histogram");
    expect(metricsText).toContain('memforge_proxy_request_duration_ms_bucket{domain="ecommerce",endpoint="/v1/domains/:domain/chat/completions",le="+Inf"} 1');
    expect(metricsText).toContain('memforge_proxy_route_requests_total{domain="ecommerce",route_mode="lora_full"} 1');
    expect(metricsText).toContain('memforge_proxy_tokens_total{domain="ecommerce",route_mode="lora_full",direction="input"} 120');
    expect(metricsText).toContain('memforge_proxy_tokens_total{domain="ecommerce",route_mode="lora_full",direction="output"} 35');
    expect(metricsText).toContain('memforge_domain_reload_total{status="succeeded"} 1');
    expect(metricsText).toContain('memforge_state_backend_info{kind="memory"} 1');
    expect(metricsText).toContain("memforge_domain_pack_generation 2");
  });

  it("enforces 3-tier control-plane RBAC (viewer / approver / admin) and records verified actor identity", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const piiDefense = new PiiDefenseEngine({ registry });
    const ledger = AtifLedgerWriter.fromConfig({ kind: "memory" });
    const adminAuthGuard = new PanelAdminAuthGuard({
      accounts: [
        { token: "tok-viewer", actor: "alice-viewer", role: "viewer" },
        { token: "tok-approver", actor: "bob-approver", role: "approver" },
        { token: "tok-admin", actor: "root-admin", role: "admin" },
      ],
    });

    const app = createMemForgeProxyApp({
      upstreamBaseUrl: "http://127.0.0.1:9999",
      ontologyRsiUrl: "http://127.0.0.1:8790",
      registry,
      piiDefense,
      ledger,
      adminAuthGuard,
      fetcher: async (url) => {
        const u = String(url);
        if (u.endsWith("/hygiene")) {
          return new Response(
            JSON.stringify({ domain_id: "sre", dry_run: true, stale_candidates: [], conflict_proposals: [{ id: 1 }] }),
            { status: 200 },
          );
        }
        if (u.endsWith("/hygiene/gate-conflicts")) {
          return new Response(
            JSON.stringify({
              domain_id: "sre",
              conflicts_found: 1,
              applied: true,
              applied_edge_ids: ["e-weak"],
              eval_report: { eval_run_id: "eval-hyg-1", passed: true, security_leak_rate: 0 },
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      },
    });

    // 1. Viewer: allowed on read endpoints, 403 on approve & reload
    const ovViewer = await app.request("/api/panel/overview", {
      headers: { "X-MemForge-Admin-Token": "tok-viewer" },
    });
    expect(ovViewer.status).toBe(200);
    const ovJson = (await ovViewer.json()) as { panel_principal: { actor: string; role: string } };
    expect(ovJson.panel_principal).toEqual({ actor: "alice-viewer", role: "viewer", authKind: "panel_token" });

    expect(
      (
        await app.request("/api/panel/posttrain/run-1/approve", {
          method: "POST",
          headers: { "X-MemForge-Admin-Token": "tok-viewer", "Content-Type": "application/json" },
          body: JSON.stringify({ approver: "spoof", decision: "approved" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/panel/domains/reload", {
          method: "POST",
          headers: { "X-MemForge-Admin-Token": "tok-viewer" },
        })
      ).status,
    ).toBe(403);

    // 2. Approver: passes RBAC on approve (503 since posttrainDir unset, NOT 401/403), 403 on reload
    expect(
      (
        await app.request("/api/panel/posttrain/run-1/approve", {
          method: "POST",
          headers: { "X-MemForge-Admin-Token": "tok-approver", "Content-Type": "application/json" },
          body: JSON.stringify({ approver: "bob", decision: "approved" }),
        })
      ).status,
    ).toBe(503);
    expect(
      (
        await app.request("/api/panel/domains/reload", {
          method: "POST",
          headers: { "X-MemForge-Admin-Token": "tok-approver" },
        })
      ).status,
    ).toBe(403);

    // 3. Admin: reload succeeds and immutable audit log records verified actor "root-admin" (ignoring spoofed header)
    const reloadOk = await app.request("/api/panel/domains/reload", {
      method: "POST",
      headers: { "X-MemForge-Admin-Token": "tok-admin", "X-MemForge-Actor": "spoofed-actor" },
    });
    expect(reloadOk.status).toBe(200);

    const audit = (
      await (
        await app.request("/api/panel/audit", { headers: { "X-MemForge-Admin-Token": "tok-viewer" } })
      ).json()
    ) as { events: Array<{ actor: string; action: string }> };
    expect(audit.events[0]?.action).toBe("domain_pack_reload");
    expect(audit.events[0]?.actor).toBe("root-admin");

    // 4. Hygiene RBAC: viewer can run dry_run=true, forbidden on gate-conflicts; admin can gate conflicts & logs audit!
    const hygViewer = await app.request("/api/panel/hygiene/sre/run?dry_run=true", {
      method: "POST",
      headers: { "X-MemForge-Admin-Token": "tok-viewer", "Content-Type": "application/json" },
      body: JSON.stringify({ dry_run: true }),
    });
    expect(hygViewer.status).toBe(200);
    expect(
      (
        await app.request("/api/panel/hygiene/sre/gate-conflicts", {
          method: "POST",
          headers: { "X-MemForge-Admin-Token": "tok-viewer", "Content-Type": "application/json" },
          body: JSON.stringify({ apply_if_passed: true }),
        })
      ).status,
    ).toBe(403);

    const gateAdmin = await app.request("/api/panel/hygiene/sre/gate-conflicts", {
      method: "POST",
      headers: { "X-MemForge-Admin-Token": "tok-admin", "Content-Type": "application/json" },
      body: JSON.stringify({ apply_if_passed: true }),
    });
    expect(gateAdmin.status).toBe(200);
    const gateJson = (await gateAdmin.json()) as { applied: boolean; conflicts_found: number };
    expect(gateJson.conflicts_found).toBe(1);
    expect(gateJson.applied).toBe(true);
  });
});
