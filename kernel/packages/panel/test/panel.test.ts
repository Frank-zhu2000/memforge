import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { CasAssetStore, HierarchicalMemoryStore } from "@memforge/core";
import { DomainPackRegistry } from "@memforge/domain-pack";
import { AtifLedgerWriter, MemoryAtifSink } from "@memforge/ledger";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import { mountMemoryPanelRoutes } from "../src/index.js";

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
        }),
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

      // 1. HTML console check (color-scheme + light-dark + native dialog)
      const htmlResp = await app.request("/panel");
      expect(htmlResp.status).toBe(200);
      const html = await htmlResp.text();
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
      expect(html).toContain("light-dark(");
      expect(html).toContain("<dialog ");

      // 2. Overview JSON includes real packs & frozen posttrain run
      const ovResp = await app.request("/api/panel/overview");
      expect(ovResp.status).toBe(200);
      const ov = (await ovResp.json()) as {
        domains: Array<{ domain_id: string }>;
        posttrain_runs: Array<{ run_id: string; status: string }>;
      };
      expect(ov.domains.map((d) => d.domain_id)).toEqual(["ecommerce", "engineering"]);
      expect(ov.posttrain_runs[0]?.run_id).toBe("pt-ecom-001");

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
    } finally {
      rmSync(tmpPostTrain, { recursive: true, force: true });
    }
  });
});
