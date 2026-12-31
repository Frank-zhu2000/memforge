import { Hono } from "hono";
import type { CasAssetStore, HierarchicalMemoryStore, SkillRegistry } from "@memforge/core";
import type { DomainPackRegistry } from "@memforge/domain-pack";
import type { AtifLedgerWriter } from "@memforge/ledger";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import { AdminAuditRecorder, formatSseFrame, PanelEventHub } from "./events.js";
import { renderMemoryPanelHtml } from "./html.js";
import {
  decideGoldenCandidateApproval,
  decidePostTrainRunApproval,
  listGoldenCandidates,
  listPostTrainRuns,
} from "./posttrain-runs.js";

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
  readonly listAsyncJobs?: () => readonly Record<string, unknown>[];
  readonly listCircuitBreakerTrips?: () => readonly Record<string, unknown>[];
  readonly onReloadDomains?: () => Promise<Record<string, unknown>>;
  readonly auditRecorder?: AdminAuditRecorder;
  readonly eventHub?: PanelEventHub;
  readonly stateBackendKind?: string;
  readonly posttrainDir?: string;
}

export function mountMemoryPanelRoutes(app: Hono, deps: MemoryPanelDeps): void {
  const eventHub = deps.eventHub ?? new PanelEventHub();
  const auditRecorder =
    deps.auditRecorder ??
    new AdminAuditRecorder({
      ledger: deps.ledger,
      piiDefense: deps.piiDefense,
      eventHub,
    });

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
      pack_generation: deps.registry.generation,
      pack_reloaded_at: deps.registry.lastReloadedAt,
      state_backend: deps.stateBackendKind ?? "memory",
      ledger: deps.ledger.stats(),
      cas_tracks: deps.casStore.listTracks(),
      lora_routes: deps.listLoraRoutes ? deps.listLoraRoutes() : [],
      memory_layers: deps.memoryStore
        ? deps.memoryStore.countsByLayer()
        : { L0: 0, L1: 0, L2: 0, L3: 0 },
      posttrain_runs: listPostTrainRuns(deps.posttrainDir),
      golden_candidates: listGoldenCandidates(deps.posttrainDir),
      async_jobs: deps.listAsyncJobs ? deps.listAsyncJobs() : [],
      circuit_breaker_trips: deps.listCircuitBreakerTrips ? deps.listCircuitBreakerTrips() : [],
      audit_logs: auditRecorder.list({ limit: 50 }),
    });
  });

  app.get("/api/panel/audit", (c) => {
    const domainId = c.req.query("domain_id")?.trim() || undefined;
    const action = c.req.query("action")?.trim() || undefined;
    const limitRaw = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
    const events = auditRecorder.list({
      ...(domainId ? { domainId } : {}),
      ...(action ? { action } : {}),
      limit,
    });
    return c.json({ events, total: events.length });
  });

  // Real-time Server-Sent Events (SSE) stream for circuit breaker, refine jobs, audit logs, and reloads
  app.get("/api/panel/events", (c) => {
    const encoder = new TextEncoder();
    const lastEventIdRaw = Number(c.req.header("last-event-id") ?? c.req.query("last_event_id") ?? "0");
    const signal = c.req.raw.signal;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const cleanup = (): void => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: string): void => {
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            cleanup();
          }
        };

        send(
          formatSseFrame({
            id: eventHub.latestEventId,
            type: "connected",
            timestamp: new Date().toISOString(),
            data: {
              state_backend: deps.stateBackendKind ?? "memory",
              pack_generation: deps.registry.generation,
              subscribers: eventHub.subscriberCount + 1,
            },
          }),
        );

        if (Number.isFinite(lastEventIdRaw) && lastEventIdRaw > 0) {
          for (const missed of eventHub.replayAfter(lastEventIdRaw)) {
            send(formatSseFrame(missed));
          }
        }

        unsubscribe = eventHub.subscribe((ev) => {
          send(formatSseFrame(ev));
        });

        heartbeat = setInterval(() => {
          send(": keepalive\n\n");
        }, 20_000);
        heartbeat.unref();

        signal?.addEventListener("abort", () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        });
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  });

  app.post("/api/panel/domains/reload", async (c) => {
    if (!deps.onReloadDomains) {
      return c.json(
        { error: "reload_unavailable", message: "Domain pack hot-reload is not enabled on this instance" },
        501,
      );
    }
    const actor = c.req.header("x-memforge-actor")?.trim() || "panel-admin";
    try {
      const report = await deps.onReloadDomains();
      auditRecorder.record({
        domainId: "global",
        action: "domain_pack_reload",
        actor,
        targetId: "all-packs",
        outcome: "succeeded",
        detail: {
          generation: report.generation,
          domains: report.domains,
          added: report.added,
          removed: report.removed,
        },
      });
      eventHub.publish("domain_reload", report);
      return c.json(report, 200);
    } catch (err) {
      const msg = (err as Error).message;
      auditRecorder.record({
        domainId: "global",
        action: "domain_pack_reload",
        actor,
        targetId: "all-packs",
        outcome: "failed",
        detail: { error: msg, active_generation: deps.registry.generation },
      });
      return c.json(
        {
          error: "domain_pack_reload_failed",
          message: msg,
          active_generation: deps.registry.generation,
          active_domains: deps.registry.listDomainIds(),
        },
        422,
      );
    }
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
      auditRecorder.record({
        domainId: updated.domain_id,
        action: decision === "approved" ? "posttrain_approve" : "posttrain_reject",
        actor: approver || "panel-operator",
        targetId: updated.run_id,
        approvalRef,
        outcome: "succeeded",
        detail: {
          lora_slot_id: updated.lora_slot_id,
          dataset_sha256: updated.dataset_sha256,
          status: updated.status,
          reason,
        },
      });
      return c.json(updated);
    } catch (err) {
      const msg = (err as Error).message;
      auditRecorder.record({
        domainId: "global",
        action: decision === "approved" ? "posttrain_approve" : "posttrain_reject",
        actor: approver || "panel-operator",
        targetId: c.req.param("runId"),
        approvalRef,
        outcome: "failed",
        detail: { error: msg },
      });
      const status = msg.includes("tampered") ? 409 : msg.includes("not found") ? 404 : 400;
      return c.json({ error: "approval_failed", message: msg }, status);
    }
  });

  app.post("/api/panel/golden/:domainId/:candidateId/decide", async (c) => {
    if (!deps.posttrainDir) {
      return c.json(
        { error: "posttrain_dir_unconfigured", message: "PostTrain artifacts directory is not configured" },
        503,
      );
    }
    const domainId = c.req.param("domainId");
    const pack = deps.registry.get(domainId);
    if (!pack) {
      return c.json({ error: "unknown_domain", message: `Domain '${domainId}' not found` }, 404);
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
    const note = typeof rec.note === "string" ? rec.note : "";

    try {
      const updated = decideGoldenCandidateApproval({
        posttrainDir: deps.posttrainDir,
        domainId,
        candidateId: c.req.param("candidateId"),
        goldenDatasetPath: pack.goldenDatasetAbsPath,
        approver,
        approvalRef,
        decision,
        note,
      });
      auditRecorder.record({
        domainId,
        action: decision === "approved" ? "golden_approve" : "golden_reject",
        actor: approver || "panel-operator",
        targetId: updated.candidate_id,
        approvalRef,
        outcome: "succeeded",
        detail: { status: updated.status, note },
      });
      return c.json(updated);
    } catch (err) {
      const msg = (err as Error).message;
      auditRecorder.record({
        domainId,
        action: decision === "approved" ? "golden_approve" : "golden_reject",
        actor: approver || "panel-operator",
        targetId: c.req.param("candidateId"),
        approvalRef,
        outcome: "failed",
        detail: { error: msg },
      });
      const status = msg.includes("PII") ? 422 : msg.includes("not found") ? 404 : 400;
      return c.json({ error: "golden_decision_failed", message: msg }, status);
    }
  });
}
