import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseDomainId } from "@memforge/contracts";
import {
  AtifLedgerWriter,
  ClickHouseAtifSink,
  formatClickHouseUtc,
  JsonlAtifSink,
  sha256Hex,
  splitSqlStatements,
  type ClickHouseClientLike,
} from "../src/index.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const DDL_PATH = path.join(REPO_ROOT, "shared", "contracts", "atif_ledger.sql");

describe("AtifLedgerWriter (ClickHouse + JSONL dual-mode)", () => {
  it("parses all 5 CREATE TABLE statements from shared/contracts/atif_ledger.sql", () => {
    const ddl = readFileSync(DDL_PATH, "utf8");
    const stmts = splitSqlStatements(ddl);
    expect(stmts.length).toBe(5);
    expect(stmts[0]).toContain("CREATE TABLE IF NOT EXISTS atif_trajectories");
    expect(stmts[1]).toContain("CREATE TABLE IF NOT EXISTS decision_gate_logs");
    expect(stmts[2]).toContain("CREATE TABLE IF NOT EXISTS external_reward_events");
    expect(stmts[3]).toContain("CREATE TABLE IF NOT EXISTS cas_asset_versions");
    expect(stmts[4]).toContain("CREATE TABLE IF NOT EXISTS admin_audit_logs");
  });

  it("batches, flushes, retries on transient error, and runs DDL against ClickHouseClientLike", async () => {
    const commands: string[] = [];
    const inserted: Array<{ table: string; count: number }> = [];
    let failOnce = true;

    const fakeClient: ClickHouseClientLike = {
      command: vi.fn(async ({ query }: { query: string }) => {
        commands.push(query);
      }),
      insert: vi.fn(async ({ table, values }) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("ECONNRESET transient");
        }
        inserted.push({ table, count: values.length });
      }),
      close: vi.fn(async () => {}),
    };

    const sink = new ClickHouseAtifSink({
      url: "http://127.0.0.1:8123",
      database: "memforge",
      flushIntervalMs: 0,
      flushThreshold: 10,
      client: fakeClient,
    });
    const writer = new AtifLedgerWriter(sink);

    await writer.ensureSchemaFromFile(DDL_PATH);
    expect(commands.length).toBe(5);

    writer.recordTrajectory({
      trace_id: "tr-1",
      turn_id: "turn-1",
      turn_seq: 1,
      domain_id: parseDomainId("ecommerce"),
      scenario_id: "document_audit",
      team_id: "team-a",
      agent_id: "auditor-1",
      role_id: "document_auditor",
      session_id: "sess-1",
      as_of_ts: new Date("2026-11-15T09:00:00.123Z"),
      model_id: "qwen3-8b",
      lora_slot_id: "ecom_doc_audit_v1",
      lora_version: "v1.0.0",
      prompt_version_sha256: sha256Hex("prompt-v1"),
      skill_versions_json: "[]",
      retrieved_refs_json: "[]",
      user_input_redacted: "审单：手机号 [REDACTED:cn_mobile]",
      reasoning_redacted: "",
      tool_calls_json: "[]",
      tool_results_json: "[]",
      assistant_output: "建议人工复核",
      is_rewound: 0,
      has_tool_error: 0,
      input_tokens: 120,
      output_tokens: 45,
      latency_ms: 210,
    });

    // First flush fails transiently -> row stays requeued
    await writer.flush();
    expect(writer.stats().failedFlushes).toBe(1);
    expect(writer.stats().queuedRows).toBe(1);
    expect(writer.stats().flushedRows).toBe(0);

    // Second flush succeeds -> row delivered
    await writer.flush();
    expect(writer.stats().queuedRows).toBe(0);
    expect(writer.stats().flushedRows).toBe(1);
    expect(inserted).toEqual([{ table: "atif_trajectories", count: 1 }]);

    // Verify parameterized read-only ClickHouse historical audit query & SQL injection guard
    const capturedQueries: string[] = [];
    const querySink = new ClickHouseAtifSink({
      url: "http://127.0.0.1:8123",
      database: "memforge",
      flushIntervalMs: 0,
      client: {
        ...fakeClient,
        query: vi.fn(async ({ query }) => {
          capturedQueries.push(query);
          return {
            json: async () => [
              {
                audit_id: "aud-ch-1",
                domain_id: "ecommerce",
                action: "domain_pack_reload",
                actor: "root-admin",
                target_id: "all-packs",
                approval_ref: "",
                outcome: "succeeded",
                detail_json: "{}",
                created_at: "2026-12-31 10:00:00.000",
              },
            ],
          };
        }),
      },
    });
    const chRows = await querySink.queryAdminAuditLogs({
      domainId: "ecommerce",
      action: "domain_pack_reload",
      sinceIso: "2026-12-01T00:00:00Z",
      limit: 20,
      offset: 5,
    });
    expect(chRows).toHaveLength(1);
    expect(chRows[0]?.audit_id).toBe("aud-ch-1");
    expect(capturedQueries[0]).toContain("WHERE domain_id = 'ecommerce' AND action = 'domain_pack_reload'");
    expect(capturedQueries[0]).toContain("LIMIT 20 OFFSET 5");
    await expect(
      querySink.queryAdminAuditLogs({ domainId: "ecommerce'; DROP TABLE admin_audit_logs;--" }),
    ).rejects.toThrow(/Invalid domain_id/);

    await writer.close();
  });

  it("writes all 4 ATIF tables to local JSONL WAL files when ClickHouse is not configured", async () => {
    const tmpDir = mkdtempSync(path.join(REPO_ROOT, "data-test-ledger-"));
    try {
      const writer = AtifLedgerWriter.fromEnv({
        env: {},
        fallbackDir: tmpDir,
      });
      expect(writer.sink.kind).toBe("jsonl");

      const domainId = parseDomainId("engineering");
      const now = formatClickHouseUtc(new Date("2026-12-15T10:00:00.000Z"));

      writer.recordTrajectory({
        trace_id: "tr-eng-1",
        turn_id: "t-1",
        turn_seq: 1,
        domain_id: domainId,
        scenario_id: "code_development",
        team_id: "core-dev",
        agent_id: "builder-1",
        role_id: "builder",
        session_id: "s-eng-1",
        as_of_ts: now,
        model_id: "gpt-4o",
        lora_slot_id: "",
        lora_version: "",
        prompt_version_sha256: sha256Hex("eng-prompt-v1"),
        skill_versions_json: "[]",
        retrieved_refs_json: "[]",
        user_input_redacted: "检查 auth-v1 兼容路由",
        reasoning_redacted: "",
        tool_calls_json: "[]",
        tool_results_json: "[]",
        assistant_output: "已召回 CodingRule，保留兼容路由",
        is_rewound: 0,
        has_tool_error: 0,
        input_tokens: 300,
        output_tokens: 80,
        latency_ms: 420,
      });

      writer.recordDecisionGate({
        gate_id: "gate-1",
        trace_id: "tr-eng-1",
        turn_id: "t-1",
        domain_id: domainId,
        gate_type: "jev_l3_change",
        provider_name: "local-hs-decide",
        model_id: "hs-decide-1-flash",
        lora_version: "",
        state_sha256: sha256Hex("state-redacted"),
        state_redacted: "scene diff summary",
        criteria_json: JSON.stringify({ conflict: "...", none: "..." }),
        chosen_label: "new_rule",
        probabilities_json: JSON.stringify({ new_rule: 0.91, none: 0.09 }),
        confidence: 0.91,
        latency_ms: 18,
      });

      writer.recordExternalReward({
        reward_id: "rew-1",
        trace_id: "tr-eng-1",
        turn_id: "t-1",
        domain_id: domainId,
        signal_id: "ci_unit_and_lint_pass",
        source: "ci_pipeline",
        hard_verified: 1,
        reward_score: 1.0,
        correction_text: "",
        metadata_json: JSON.stringify({ passed: 42 }),
        event_ts: now,
      });

      writer.recordCasAssetVersion({
        asset_id: "eng-l3-coding-rules",
        domain_id: domainId,
        asset_type: "memory_prompt",
        version: 1,
        content_sha256: sha256Hex("v1-body"),
        expected_prev_sha256: "",
        status: "active",
        flywheel_source: "outer_harness",
        eval_run_id: "eval-001",
        approval_ref: "",
        diff_summary: "Initial coding redlines",
        created_by: "harness-rsi",
      });

      writer.recordAdminAudit({
        audit_id: "aud-eng-1",
        domain_id: domainId,
        action: "posttrain_approve",
        actor: "ops-lead",
        target_id: "pt-eng-01",
        approval_ref: "APPR-ENG-1",
        outcome: "succeeded",
        detail_json: JSON.stringify({ note: "verified" }),
        created_at: now,
      });

      await writer.close();

      const jsonlSink = writer.sink as JsonlAtifSink;
      expect(jsonlSink.readRows("atif_trajectories")).toHaveLength(1);
      expect(jsonlSink.readRows("decision_gate_logs")[0]?.chosen_label).toBe("new_rule");
      expect(jsonlSink.readRows("external_reward_events")[0]?.reward_score).toBe(1);
      expect(jsonlSink.readRows("cas_asset_versions")[0]?.status).toBe("active");
      expect(jsonlSink.readRows("admin_audit_logs")[0]?.action).toBe("posttrain_approve");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
