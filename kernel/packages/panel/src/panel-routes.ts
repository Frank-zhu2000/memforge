import { Hono, type Context } from "hono";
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
  readonly onRunHygiene?: (
    domainId: string,
    payload: { readonly dry_run: boolean; readonly stale_days?: number },
  ) => Promise<Record<string, unknown>>;
  readonly onGateHygieneConflicts?: (
    domainId: string,
    payload: { readonly apply_if_passed: boolean },
  ) => Promise<Record<string, unknown>>;
  readonly listHygieneReports?: () => readonly Record<string, unknown>[];
  readonly resolvePanelPrincipal?: (c: Context) => { readonly actor: string; readonly role: string };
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
    const principal = deps.resolvePanelPrincipal?.(c) ?? { actor: "local-dev", role: "admin" };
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

    const posttrainRuns = listPostTrainRuns(deps.posttrainDir);
    const evalTrends = posttrainRuns
      .filter((r) => r.blind_eval !== null)
      .map((r) => ({
        run_id: r.run_id,
        domain_id: r.domain_id,
        lora_slot_id: r.lora_slot_id,
        eval_run_id: r.blind_eval!.eval_run_id,
        baseline_pass_rate: r.blind_eval!.baseline_pass_rate,
        pass_rate: r.blind_eval!.pass_rate,
        security_leak_rate: r.blind_eval!.security_leak_rate,
        passed: r.blind_eval!.passed,
      }));

    return c.json({
      domains,
      panel_principal: principal,
      pack_generation: deps.registry.generation,
      pack_reloaded_at: deps.registry.lastReloadedAt,
      state_backend: deps.stateBackendKind ?? "memory",
      ledger: deps.ledger.stats(),
      cas_tracks: deps.casStore.listTracks(),
      lora_routes: deps.listLoraRoutes ? deps.listLoraRoutes() : [],
      memory_layers: deps.memoryStore
        ? deps.memoryStore.countsByLayer()
        : { L0: 0, L1: 0, L2: 0, L3: 0 },
      posttrain_runs: posttrainRuns,
      eval_trends: evalTrends,
      golden_candidates: listGoldenCandidates(deps.posttrainDir),
      async_jobs: deps.listAsyncJobs ? deps.listAsyncJobs() : [],
      circuit_breaker_trips: deps.listCircuitBreakerTrips ? deps.listCircuitBreakerTrips() : [],
      hygiene_reports: deps.listHygieneReports ? deps.listHygieneReports() : [],
      audit_logs: auditRecorder.list({ limit: 50 }),
    });
  });

  app.get("/api/panel/audit", async (c) => {
    const domainId = c.req.query("domain_id")?.trim() || undefined;
    const action = c.req.query("action")?.trim() || undefined;
    const actor = c.req.query("actor")?.trim() || undefined;
    const sinceIso = c.req.query("since")?.trim() || undefined;
    const untilIso = c.req.query("until")?.trim() || undefined;
    const limitRaw = Number(c.req.query("limit") ?? "50");
    const offsetRaw = Number(c.req.query("offset") ?? "0");
    const sourceRaw = c.req.query("source")?.trim();
    const source =
      sourceRaw === "clickhouse" || sourceRaw === "memory" || sourceRaw === "auto"
        ? sourceRaw
        : "auto";
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 50;
    const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;

    const result = await auditRecorder.query({
      ...(domainId ? { domainId } : {}),
      ...(action ? { action } : {}),
      ...(actor ? { actor } : {}),
      ...(sinceIso ? { sinceIso } : {}),
      ...(untilIso ? { untilIso } : {}),
      limit,
      offset,
      source,
    });
    return c.json({
      source: result.source,
      events: result.events,
      total: result.events.length,
      limit: result.limit,
      offset: result.offset,
    });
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
    const principal = deps.resolvePanelPrincipal?.(c);
    const actor =
      (principal && principal.actor !== "local-dev" ? principal.actor : undefined) ||
      c.req.header("x-memforge-actor")?.trim() ||
      "panel-admin";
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

  app.post("/api/panel/hygiene/:domainId/run", async (c) => {
    if (!deps.onRunHygiene) {
      return c.json({ error: "hygiene_unavailable", message: "Ontology-RSI URL is not configured" }, 501);
    }
    const domainId = c.req.param("domainId");
    if (!deps.registry.has(domainId)) {
      return c.json({ error: "unknown_domain", message: `Domain '${domainId}' not found` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const dryRun = body.dry_run !== false;
    const staleDays = typeof body.stale_days === "number" ? body.stale_days : undefined;
    const principal = deps.resolvePanelPrincipal?.(c) ?? { actor: "panel-operator", role: "admin" };

    try {
      const report = await deps.onRunHygiene(domainId, {
        dry_run: dryRun,
        ...(staleDays !== undefined ? { stale_days: staleDays } : {}),
      });
      auditRecorder.record({
        domainId,
        action: "hygiene_run",
        actor: principal.actor,
        targetId: domainId,
        outcome: "succeeded",
        detail: {
          dry_run: dryRun,
          stale_count: Array.isArray(report.stale_candidates) ? report.stale_candidates.length : 0,
          conflict_count: Array.isArray(report.conflict_proposals) ? report.conflict_proposals.length : 0,
          decayed_count: Array.isArray(report.decayed_edge_ids) ? report.decayed_edge_ids.length : 0,
        },
      });
      eventHub.publish("hygiene_report", { kind: "hygiene_run", domain_id: domainId, ...report });
      return c.json(report, 200);
    } catch (err) {
      const msg = (err as Error).message;
      auditRecorder.record({
        domainId,
        action: "hygiene_run",
        actor: principal.actor,
        targetId: domainId,
        outcome: "failed",
        detail: { error: msg },
      });
      return c.json({ error: "hygiene_run_failed", message: msg }, 502);
    }
  });

  app.post("/api/panel/hygiene/:domainId/gate-conflicts", async (c) => {
    if (!deps.onGateHygieneConflicts) {
      return c.json({ error: "hygiene_unavailable", message: "Ontology-RSI URL is not configured" }, 501);
    }
    const domainId = c.req.param("domainId");
    if (!deps.registry.has(domainId)) {
      return c.json({ error: "unknown_domain", message: `Domain '${domainId}' not found` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const applyIfPassed = body.apply_if_passed === true;
    const principal = deps.resolvePanelPrincipal?.(c) ?? { actor: "panel-admin", role: "admin" };

    try {
      const report = await deps.onGateHygieneConflicts(domainId, { apply_if_passed: applyIfPassed });
      const evalRep = report.eval_report as { eval_run_id?: string; passed?: boolean } | null | undefined;
      auditRecorder.record({
        domainId,
        action: "hygiene_gate_conflicts",
        actor: principal.actor,
        targetId: domainId,
        outcome: "succeeded",
        detail: {
          conflicts_found: report.conflicts_found,
          applied: report.applied,
          eval_run_id: evalRep?.eval_run_id ?? null,
          eval_passed: evalRep?.passed ?? null,
        },
      });
      eventHub.publish("hygiene_report", { kind: "gate_conflicts", domain_id: domainId, ...report });
      return c.json(report, 200);
    } catch (err) {
      const msg = (err as Error).message;
      auditRecorder.record({
        domainId,
        action: "hygiene_gate_conflicts",
        actor: principal.actor,
        targetId: domainId,
        outcome: "failed",
        detail: { error: msg },
      });
      return c.json({ error: "hygiene_gate_failed", message: msg }, 502);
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
