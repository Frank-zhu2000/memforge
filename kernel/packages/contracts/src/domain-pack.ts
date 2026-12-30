import { z } from "zod";
import { DomainIdSchema } from "./ids.js";

/**
 * Runtime Zod schemas mirroring `shared/contracts/domain_pack.schema.json`
 * and `domain-packs/pack-<domain>/pii_rules.yaml`.
 */

export const EVAL_CATEGORIES = [
  "single_turn_grounding",
  "temporal_validity",
  "multi_hop_ontology",
  "rule_compliance",
  "abstention_security",
] as const;

export type EvalCategory = (typeof EVAL_CATEGORIES)[number];

export const ToolEngineSchema = z.enum([
  "ontology-rsi",
  "codegraph",
  "wiki",
  "business-adapter",
]);

export const DomainToolSchema = z
  .object({
    tool_id: z.string().min(1),
    engine: ToolEngineSchema,
    description: z.string().optional(),
    read_only: z.boolean(),
    requires_approval: z.boolean().default(false),
    allowed_roles: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const RewardSignalSchema = z
  .object({
    signal_id: z.string().min(1),
    source: z.string().min(1),
    polarity: z.enum(["positive", "negative", "scalar"]),
    weight: z.number().min(0).max(1),
    attribution_window_hours: z.number().int().min(0),
    hard_verified: z.boolean().default(true),
  })
  .strict();

export const LoadoutSchema = z
  .object({
    role_id: z.string().min(1),
    name: z.string().min(1),
    inject_layers: z.array(z.string()),
    token_budget: z.number().int().min(200).max(16000),
    allowed_tools: z.array(z.string()),
  })
  .strict();

export const LoraSlotSchema = z
  .object({
    slot_id: z.string().min(1),
    target_task: z.string().min(1),
    base_model_family: z.string().min(1),
    training_modes: z.array(z.enum(["sft_lora", "dpo", "grpo"])).optional(),
    promotion_gate: z
      .object({
        min_daily_calls: z.number().int().min(100),
        min_stable_days: z.number().int().min(7),
        min_accuracy: z.number().min(0.8).max(1.0),
      })
      .strict(),
    fallback_trigger: z
      .object({
        max_negative_rate_delta: z.number().min(0.005).max(0.2),
        window_minutes: z.number().int().min(5),
      })
      .strict(),
  })
  .strict();

export const DomainPackManifestSchema = z
  .object({
    api_version: z.literal("memforge/v1"),
    domain_id: DomainIdSchema,
    name: z.string().min(2),
    version: z.string().regex(/^\d+\.\d+\.\d+$/, "version must be semver x.y.z"),
    description: z.string().optional(),
    scenarios: z.array(z.string().min(1)).min(1).optional(),
    isolation: z
      .object({
        default_visibility: z.enum(["private", "team", "restricted"]),
        allow_cross_domain_read_from: z.array(DomainIdSchema),
      })
      .strict(),
    ontology: z
      .object({
        module: z.string().min(1),
        bitemporal_required: z.literal(true),
        entities: z.array(z.string().min(1)).min(1),
        relations: z.array(z.string().min(1)).min(1),
      })
      .strict(),
    tools: z.array(DomainToolSchema).min(1),
    pii_rules: z
      .object({
        inherit_base_45_rules: z.literal(true),
        extension_file: z.string().min(1).nullable(),
      })
      .strict(),
    reward_signals: z.array(RewardSignalSchema).min(1),
    eval_suite: z
      .object({
        golden_dataset: z.string().min(1),
        min_pass_rate: z.number().min(0.5).max(1.0),
        max_security_leak_rate: z.literal(0.0),
        required_categories: z.array(z.enum(EVAL_CATEGORIES)).min(5),
      })
      .strict(),
    loadouts: z.array(LoadoutSchema).min(1),
    lora_slots: z.array(LoraSlotSchema).min(1),
  })
  .strict();

export type DomainPackManifest = z.infer<typeof DomainPackManifestSchema>;
export type DomainTool = z.infer<typeof DomainToolSchema>;
export type DomainLoadout = z.infer<typeof LoadoutSchema>;
export type DomainLoraSlot = z.infer<typeof LoraSlotSchema>;
export type DomainRewardSignal = z.infer<typeof RewardSignalSchema>;

export const PiiRuleActionSchema = z.enum(["redact", "block"]);
export type PiiRuleAction = z.infer<typeof PiiRuleActionSchema>;

export const PiiExtensionRuleSchema = z
  .object({
    id: z.string().min(1),
    description: z.string().default(""),
    pattern: z.string().min(1),
    action: PiiRuleActionSchema,
    replacement: z.string().min(1),
  })
  .strict();

export const PiiRulesExtensionFileSchema = z
  .object({
    version: z.string().min(1),
    domain_id: DomainIdSchema,
    rules: z.array(PiiExtensionRuleSchema).min(1),
  })
  .strict();

export type PiiExtensionRule = z.infer<typeof PiiExtensionRuleSchema>;
export type PiiRulesExtensionFile = z.infer<typeof PiiRulesExtensionFileSchema>;
