import { z } from "zod";
import { DomainIdSchema, Sha256HexSchema } from "./ids.js";

/**
 * Runtime schemas mirroring the 5 ClickHouse tables in `shared/contracts/atif_ledger.sql`.
 */

export const ATIF_LEDGER_TABLES = [
  "atif_trajectories",
  "decision_gate_logs",
  "external_reward_events",
  "cas_asset_versions",
  "admin_audit_logs",
] as const;

export type AtifLedgerTable = (typeof ATIF_LEDGER_TABLES)[number];

/** ClickHouse DateTime64(3, 'UTC') string: "YYYY-MM-DD HH:MM:SS.mmm" */
export const ClickHouseTimestampSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/,
    "ClickHouse DateTime64(3, 'UTC') must be YYYY-MM-DD HH:MM:SS.mmm",
  );

export const AtifTrajectoryRowSchema = z
  .object({
    trace_id: z.string().min(1),
    turn_id: z.string().min(1),
    turn_seq: z.number().int().nonnegative(),
    domain_id: DomainIdSchema,
    scenario_id: z.string().min(1),
    team_id: z.string().default("default"),
    agent_id: z.string().default("default"),
    role_id: z.string().min(1),
    session_id: z.string().min(1),
    as_of_ts: ClickHouseTimestampSchema,
    created_at: ClickHouseTimestampSchema.optional(),
    model_id: z.string().min(1),
    lora_slot_id: z.string().default(""),
    lora_version: z.string().default(""),
    prompt_version_sha256: Sha256HexSchema,
    skill_versions_json: z.string().default("[]"),
    retrieved_refs_json: z.string().default("[]"),
    user_input_redacted: z.string(),
    reasoning_redacted: z.string().default(""),
    tool_calls_json: z.string().default("[]"),
    tool_results_json: z.string().default("[]"),
    assistant_output: z.string(),
    is_rewound: z.union([z.literal(0), z.literal(1)]).default(0),
    has_tool_error: z.union([z.literal(0), z.literal(1)]).default(0),
    input_tokens: z.number().int().nonnegative().default(0),
    output_tokens: z.number().int().nonnegative().default(0),
    latency_ms: z.number().int().nonnegative().default(0),
  })
  .strict();

export type AtifTrajectoryRow = z.infer<typeof AtifTrajectoryRowSchema>;

export const DecisionGateLogRowSchema = z
  .object({
    gate_id: z.string().min(1),
    trace_id: z.string().min(1),
    turn_id: z.string().min(1),
    domain_id: DomainIdSchema,
    gate_type: z.string().min(1),
    provider_name: z.string().min(1),
    model_id: z.string().min(1),
    lora_version: z.string().default(""),
    state_sha256: Sha256HexSchema,
    state_redacted: z.string(),
    criteria_json: z.string(),
    chosen_label: z.string(),
    probabilities_json: z.string().default("{}"),
    confidence: z.number().min(0).max(1).default(0),
    latency_ms: z.number().int().nonnegative().default(0),
    created_at: ClickHouseTimestampSchema.optional(),
  })
  .strict();

export type DecisionGateLogRow = z.infer<typeof DecisionGateLogRowSchema>;

export const ExternalRewardEventRowSchema = z
  .object({
    reward_id: z.string().min(1),
    trace_id: z.string().min(1),
    turn_id: z.string().min(1),
    domain_id: DomainIdSchema,
    signal_id: z.string().min(1),
    source: z.string().min(1),
    hard_verified: z.union([z.literal(0), z.literal(1)]).default(1),
    reward_score: z.number().min(-1).max(1),
    correction_text: z.string().default(""),
    metadata_json: z.string().default("{}"),
    event_ts: ClickHouseTimestampSchema,
    ingested_at: ClickHouseTimestampSchema.optional(),
  })
  .strict();

export type ExternalRewardEventRow = z.infer<typeof ExternalRewardEventRowSchema>;

export const CasAssetTypeSchema = z.enum([
  "memory_prompt",
  "skill",
  "delta_page",
  "ontology_config",
  "proxy_route",
]);

export const CasAssetStatusSchema = z.enum([
  "candidate",
  "shadow",
  "canary",
  "active",
  "rolled_back",
  "rejected",
]);

export const CasFlywheelSourceSchema = z.enum([
  "outer_harness",
  "inner_posttrain",
  "manual",
]);

export const CasAssetVersionRowSchema = z
  .object({
    asset_id: z.string().min(1),
    domain_id: DomainIdSchema,
    asset_type: CasAssetTypeSchema,
    version: z.number().int().positive(),
    content_sha256: Sha256HexSchema,
    expected_prev_sha256: z.string(),
    status: CasAssetStatusSchema,
    flywheel_source: CasFlywheelSourceSchema,
    eval_run_id: z.string().min(1),
    approval_ref: z.string().default(""),
    diff_summary: z.string(),
    created_by: z.string().min(1),
    created_at: ClickHouseTimestampSchema.optional(),
  })
  .strict();

export type CasAssetVersionRow = z.infer<typeof CasAssetVersionRowSchema>;

export const AdminAuditActionSchema = z.enum([
  "posttrain_approve",
  "posttrain_reject",
  "golden_approve",
  "golden_reject",
  "lora_route_update",
  "lora_route_rollback",
  "cas_rollback",
  "domain_pack_reload",
  "circuit_breaker_trip",
  "hygiene_run",
  "hygiene_gate_conflicts",
]);

export type AdminAuditAction = z.infer<typeof AdminAuditActionSchema>;

export const AdminAuditLogRowSchema = z
  .object({
    audit_id: z.string().min(1),
    domain_id: z.string().min(1),
    action: AdminAuditActionSchema,
    actor: z.string().min(1),
    target_id: z.string().min(1),
    approval_ref: z.string().default(""),
    outcome: z.enum(["succeeded", "failed"]),
    detail_json: z.string().default("{}"),
    created_at: ClickHouseTimestampSchema.optional(),
  })
  .strict();

export type AdminAuditLogRow = z.infer<typeof AdminAuditLogRowSchema>;
