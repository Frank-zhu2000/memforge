import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDomainId } from "@memforge/contracts";
import { CasAssetStore } from "@memforge/core";
import { createDecisionProvider } from "@memforge/decision";
import { DomainIsolationGuard, DomainPackRegistry } from "@memforge/domain-pack";
import { AtifLedgerWriter, JsonlAtifSink } from "@memforge/ledger";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import { createMemForgeProxyApp, ProxyRoutingTable } from "../src/index.js";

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
    expect(healthJson.domains).toEqual(["ecommerce", "engineering"]);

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
});
