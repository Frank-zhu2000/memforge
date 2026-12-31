import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { CasAssetStore, HierarchicalMemoryStore, InMemorySharedStateStore } from "@memforge/core";
import { DomainPackRegistry } from "@memforge/domain-pack";
import { AtifLedgerWriter, MemoryAtifSink } from "@memforge/ledger";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import { mountMemoryPanelRoutes, PanelEventHub } from "../src/index.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

describe("@memforge/panel — Control Console & Native Approval Bridge", () => {
  it("serves adaptive light-dark HTML, live overview JSON, and hash-verified PostTrain approval", async () => {
    const tmpPostTrain = mkdtempSync(path.join(REPO_ROOT, "data-panel-pt-"));
    try {
      const runDir = path.join(tmpPostTrain, "pt-ecom-001");
      mkdirSync(runDir, { recursive: true });
      const trainPath = path.join(runDir, "train.jsonl");
      const evalPath = path.join(runDir, "eval.jsonl");
      const trainData = '{"prompt":"a","chosen":"b","rejected":"c"}\n';
      const evalData = '{"id":"ecom-001"}\n';
      writeFileSync(trainPath, trainData, "utf8");
      writeFileSync(evalPath, evalData, "utf8");
      writeFileSync(
        path.join(runDir, "manifest.json"),
        JSON.stringify({
          run_id: "pt-ecom-001",
          domain_id: "ecommerce",
          lora_slot_id: "ecom_doc_audit_v1",
          base_model_family: "Qwen3-8B",
          training_mode: "dpo",
          status: "pending_approval",
          train_file: trainPath,
          eval_file: evalPath,
          dataset_sha256: sha256(trainData),
          eval_sha256: sha256(evalData),
          total_samples: 1,
          positive_samples: 1,
          negative_samples: 1,
          dropped_time_travel_leaks: 0,
          blind_eval: {
            eval_run_id: "eval-panel-1",
            passed: true,
            pass_rate: 0.96,
            baseline_pass_rate: 0.84,
            security_leak_rate: 0.0,
            improved_count: 3,
            regressed_count: 0,
            summary: "PASS 96%",
          },
        }),
        "utf8",
      );

      writeFileSync(
        path.join(runDir, "blind_eval_report.json"),
        JSON.stringify({
          eval_run_id: "eval-panel-1",
          eval_mode: "llm_judge",
          clone_copy_ms: 3.8,
          category_pass_rates: {
            single_turn_grounding: 1.0,
            temporal_validity: 1.0,
            multi_hop_ontology: 1.0,
            rule_compliance: 0.8,
            abstention_security: 1.0,
          },
          case_diffs: [
            {
              case_id: "ecom-001",
              scenario: "shopping_guide",
              category: "single_turn_grounding",
              baseline_passed: false,
              candidate_passed: true,
              diff_status: "improved",
              security_leak: false,
              judge_score: 0.94,
              notes: "judge(0.94): grounded accurately",
              candidate_answer_preview: "推荐修身M码并叠加满300减50。",
            },
          ],
        }),
        "utf8",
      );

      const candDir = path.join(tmpPostTrain, "_golden_candidates");
      mkdirSync(candDir, { recursive: true });
      writeFileSync(
        path.join(candDir, "ecommerce.json"),
        JSON.stringify([
          {
            candidate_id: "ecom-hv-999",
            domain_id: "ecommerce",
            scenario: "document_audit",
            category: "rule_compliance",
            as_of: "2026-11-22T10:00:00+00:00",
            query: "专票子公司抬头测试",
            expected_constraints: ["须附盖章授权函"],
            forbidden_terms: ["auto_approve"],
            source_trace_id: "tr-1",
            signal_id: "audit_human_review_match",
            reward_score: -1.0,
            correction_text: "须附盖章授权函",
            content_sha256: "abc",
            status: "pending_review",
          },
        ]),
        "utf8",
      );

      const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
      const piiDefense = new PiiDefenseEngine({ registry });
      const ledger = new AtifLedgerWriter(new MemoryAtifSink());
      const casStore = new CasAssetStore({ ledger });
      const memoryStore = new HierarchicalMemoryStore({ piiDefense });

      const app = new Hono();
      mountMemoryPanelRoutes(app, {
        registry,
        piiDefense,
        ledger,
        casStore,
        memoryStore,
        posttrainDir: tmpPostTrain,
      });

      // 1. HTML console check (color-scheme + light-dark + native dialogs + diff filter + versions dialog)
      const htmlResp = await app.request("/panel");
      expect(htmlResp.status).toBe(200);
      const html = await htmlResp.text();
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
      expect(html).toContain("light-dark(");
      expect(html).toContain("<dialog ");
      expect(html).toContain('id="diff-filter"');
      expect(html).toContain('id="versions-dialog"');
      expect(html).toContain('id="golden-tbody"');
      expect(html).toContain('id="audit-tbody"');
      expect(html).toContain('id="sse-status"');
      expect(html).toContain('new EventSource("/api/panel/events")');

      // 2. Overview JSON includes real packs, frozen posttrain run with rich diffs & golden candidates
      const ovResp = await app.request("/api/panel/overview");
      expect(ovResp.status).toBe(200);
      const ov = (await ovResp.json()) as {
        domains: Array<{ domain_id: string }>;
        posttrain_runs: Array<{ run_id: string; status: string; case_diffs: Array<{ judge_score: number }> }>;
        golden_candidates: Array<{ candidate_id: string; status: string }>;
      };
      expect(ov.domains.map((d) => d.domain_id)).toEqual(["ecommerce", "engineering", "sre"]);
      expect(ov.posttrain_runs[0]?.run_id).toBe("pt-ecom-001");
      expect(ov.posttrain_runs[0]?.case_diffs[0]?.judge_score).toBe(0.94);
      expect(ov.golden_candidates[0]?.candidate_id).toBe("ecom-hv-999");

      // 2b. Rejecting a harvested golden candidate updates its status cleanly without mutating repo seed file
      const rejGold = await app.request("/api/panel/golden/ecommerce/ecom-hv-999/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approver: "qa-lead", decision: "rejected", note: "synthetic test" }),
      });
      expect(rejGold.status).toBe(200);
      const rejGoldBody = (await rejGold.json()) as { status: string };
      expect(rejGoldBody.status).toBe("rejected");

      // 3. Approve frozen run via panel API -> verifies SHA-256 and updates manifest status
      const appResp = await app.request("/api/panel/posttrain/pt-ecom-001/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          approver: "ops-lead",
          approval_ref: "APPR-PANEL-01",
          decision: "approved",
          reason: "verified in MemoryPanel",
        }),
      });
      expect(appResp.status).toBe(200);
      const approved = (await appResp.json()) as { status: string; approval: { approval_ref: string } };
      expect(approved.status).toBe("approved");
      expect(approved.approval.approval_ref).toBe("APPR-PANEL-01");

      // 4. Tampered train.jsonl must return 409 Conflict
      writeFileSync(trainPath, trainData + "tampered\n", "utf8");
      const tamperResp = await app.request("/api/panel/posttrain/pt-ecom-001/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          approver: "ops-lead",
          approval_ref: "APPR-PANEL-02",
          decision: "approved",
        }),
      });
      expect(tamperResp.status).toBe(409);

      // 5. Immutable audit log API recorded all 3 admin actions (reject golden, approve posttrain, failed tampered approve)
      const auditResp = await app.request("/api/panel/audit?limit=10");
      expect(auditResp.status).toBe(200);
      const auditData = (await auditResp.json()) as {
        events: Array<{ action: string; outcome: string; approval_ref: string; target_id: string }>;
      };
      expect(auditData.events.length).toBe(3);
      expect(auditData.events[0]?.action).toBe("posttrain_approve");
      expect(auditData.events[0]?.outcome).toBe("failed");
      expect(auditData.events[1]?.action).toBe("posttrain_approve");
      expect(auditData.events[1]?.outcome).toBe("succeeded");
      expect(auditData.events[1]?.approval_ref).toBe("APPR-PANEL-01");
      expect(auditData.events[2]?.action).toBe("golden_reject");

      // 6. SSE /api/panel/events emits connected frame + replays missed audit_log events via Last-Event-ID!
      const sseResp = await app.request("/api/panel/events", {
        headers: { "Last-Event-ID": "1" },
      });
      expect(sseResp.status).toBe(200);
      expect(sseResp.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseResp.body!.getReader();
      const decoder = new TextDecoder();
      let sseText = "";
      for (let i = 0; i < 3; i += 1) {
        const chunk = await reader.read();
        if (chunk.done) break;
        sseText += decoder.decode(chunk.value, { stream: true });
        if (sseText.includes("event: audit_log")) break;
      }
      await reader.cancel();
      expect(sseText).toContain("event: connected");
      expect(sseText).toContain("event: audit_log");
      expect(sseText).toContain("APPR-PANEL-01");

      // 7. Audit pagination (offset=1&limit=1) & Blind Eval Trend exposure
      const page2 = (await (await app.request("/api/panel/audit?offset=1&limit=1")).json()) as {
        source: string;
        events: Array<{ approval_ref: string }>;
        offset: number;
      };
      expect(page2.source).toBe("memory");
      expect(page2.offset).toBe(1);
      expect(page2.events).toHaveLength(1);
      expect(page2.events[0]?.approval_ref).toBe("APPR-PANEL-01");

      const ovTrends = (await (await app.request("/api/panel/overview")).json()) as {
        eval_trends: Array<{ run_id: string; pass_rate: number; security_leak_rate: number }>;
      };
      expect(ovTrends.eval_trends[0]?.run_id).toBe("pt-ecom-001");
      expect(ovTrends.eval_trends[0]?.pass_rate).toBe(0.96);

      // 8. Cross-replica Pub/Sub SSE bus relays events from Hub A to Hub B without double delivery!
      const sharedBus = new InMemorySharedStateStore("mf-pubsub");
      const hubA = new PanelEventHub({ instanceId: "rep-a" });
      const hubB = new PanelEventHub({ instanceId: "rep-b" });
      await hubA.attachSharedBus(sharedBus);
      await hubB.attachSharedBus(sharedBus);

      const seenA: string[] = [];
      const seenB: string[] = [];
      hubA.subscribe((f) => seenA.push(`${f.type}:${String(f.data.slot_id)}`));
      hubB.subscribe((f) => seenB.push(`${f.type}:${String(f.data.slot_id)}`));

      hubA.publish("circuit_breaker", { domain_id: "ecommerce", slot_id: "ecom_doc_audit_v1" });
      await hubA.flushSharedPublishes();
      expect(seenA).toEqual(["circuit_breaker:ecom_doc_audit_v1"]);
      expect(seenB).toEqual(["circuit_breaker:ecom_doc_audit_v1"]);
      await Promise.all([hubA.close(), hubB.close()]);
    } finally {
      rmSync(tmpPostTrain, { recursive: true, force: true });
    }
  });
});
