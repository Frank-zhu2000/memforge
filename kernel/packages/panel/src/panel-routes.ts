import { Hono } from "hono";
import type { CasAssetStore, HierarchicalMemoryStore, SkillRegistry } from "@memforge/core";
import type { DomainPackRegistry } from "@memforge/domain-pack";
import type { AtifLedgerWriter } from "@memforge/ledger";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import { renderMemoryPanelHtml } from "./html.js";
import { decidePostTrainRunApproval, listPostTrainRuns } from "./posttrain-runs.js";

export interface PanelRouteListing {
  readonly domainId: string;
  readonly slotId: string;
  readonly loraVersion: string;
  readonly targetModel: string;
  readonly stage: string;
  readonly canaryPercent: number;
}

export interface MemoryPanelDeps {
  readonly registry: DomainPackRegistry;
  readonly piiDefense: PiiDefenseEngine;
  readonly ledger: AtifLedgerWriter;
  readonly casStore: CasAssetStore;
  readonly memoryStore?: HierarchicalMemoryStore;
  readonly skillRegistry?: SkillRegistry;
  readonly listLoraRoutes?: () => readonly PanelRouteListing[];
  readonly posttrainDir?: string;
}

export function mountMemoryPanelRoutes(app: Hono, deps: MemoryPanelDeps): void {
  app.get("/panel", (c) => {
    return c.html(renderMemoryPanelHtml());
  });

  app.get("/api/panel/overview", (c) => {
    const domains = deps.registry.list().map((p) => ({
      domain_id: p.domainId,
      name: p.manifest.name,
      version: p.manifest.version,
      scenarios: p.manifest.scenarios ?? [],
      isolation: p.manifest.isolation,
      pii_rules_count: deps.piiDefense.getRuleCounts(p.domainId),
      loadouts: p.manifest.loadouts,
      lora_slots: p.manifest.lora_slots,
      active_skills: deps.skillRegistry ? deps.skillRegistry.listActiveSkills(p.domainId) : [],
    }));

    return c.json({
      domains,
      ledger: deps.ledger.stats(),
      cas_tracks: deps.casStore.listTracks(),
      lora_routes: deps.listLoraRoutes ? deps.listLoraRoutes() : [],
      memory_layers: deps.memoryStore
        ? deps.memoryStore.countsByLayer()
        : { L0: 0, L1: 0, L2: 0, L3: 0 },
      posttrain_runs: listPostTrainRuns(deps.posttrainDir),
    });
  });

  app.post("/api/panel/posttrain/:runId/approve", async (c) => {
    if (!deps.posttrainDir) {
      return c.json(
        { error: "posttrain_dir_unconfigured", message: "PostTrain artifacts directory is not configured" },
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
    const approver = typeof rec.approver === "string" ? rec.approver : "";
    const approvalRef = typeof rec.approval_ref === "string" ? rec.approval_ref : "";
    const decision = rec.decision === "rejected" ? "rejected" : "approved";
    const reason = typeof rec.reason === "string" ? rec.reason : "";

    try {
      const updated = decidePostTrainRunApproval({
        posttrainDir: deps.posttrainDir,
        runId: c.req.param("runId"),
        approver,
        approvalRef,
        decision,
        reason,
      });
      return c.json(updated);
    } catch (err) {
      const msg = (err as Error).message;
      const status = msg.includes("tampered") ? 409 : msg.includes("not found") ? 404 : 400;
      return c.json({ error: "approval_failed", message: msg }, status);
    }
  });
}
