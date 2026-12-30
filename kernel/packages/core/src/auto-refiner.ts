import { z } from "zod";
import { noopLogger, type DomainId, type KernelLogger } from "@memforge/contracts";
import type { PiiDefenseEngine } from "@memforge/pii-defense";
import type { DeltaPatchOp, MentalPageDocument } from "./mental-page.js";

/**
 * Autonomous L0->L1 Atomic Fact Distiller & Outer-Flywheel `delta_ops` Synthesizer.
 *
 * Strictly domain-agnostic: consumes redacted L0 turns, hard-verified external feedback,
 * and the current MentalPage structure, and uses an OpenAI-compatible LLM (e.g. DashScope
 * `qwen-plus`) to synthesize Zod-validated L1 atomic facts and structured `DeltaPatchOp[]`.
 * All synthesized outputs pass `PiiDefenseEngine` screening before persisting.
 */

const DistilledL1FactSchema = z.object({
  title: z.string().min(1).max(160),
  content: z.string().min(2).max(1200),
  slot_tag: z.string().min(1).max(80).default("L1_atomic_fact"),
});

const DeltaPatchOpSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("upsert_section"),
    sectionId: z.string().min(1),
    title: z.string().min(1),
    items: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    kind: z.literal("append_item"),
    sectionId: z.string().min(1),
    item: z.string().min(1),
  }),
  z.object({
    kind: z.literal("replace_item"),
    sectionId: z.string().min(1),
    oldItem: z.string().min(1),
    newItem: z.string().min(1),
  }),
  z.object({
    kind: z.literal("remove_item"),
    sectionId: z.string().min(1),
    item: z.string().min(1),
  }),
]);

const CandidateFactSchema = z.object({
  relation: z.string().min(1),
  fact: z.string().min(2).max(500),
});

const RawDistillationResponseSchema = z.object({
  l1_atomic_facts: z.array(DistilledL1FactSchema).default([]),
  delta_ops: z.array(DeltaPatchOpSchema).default([]),
  candidate_facts: z.array(CandidateFactSchema).default([]),
  evidence_summary: z.string().default(""),
});

export interface DistilledMemoryBundle {
  readonly l1AtomicFacts: ReadonlyArray<{ readonly title: string; readonly content: string; readonly slotTag: string }>;
  readonly deltaOps: readonly DeltaPatchOp[];
  readonly candidateFacts: ReadonlyArray<{ readonly relation: string; readonly fact: string }>;
  readonly evidenceSummary: string;
  readonly model: string;
  readonly latencyMs: number;
}

export interface LlmMemoryDistillerConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly piiDefense: PiiDefenseEngine;
  readonly fetcher?: typeof fetch;
  readonly logger?: KernelLogger;
}

function normalizeChatEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

function extractJsonObject(rawText: string): unknown {
  let cleaned = rawText.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Distiller LLM did not return parseable JSON");
  }
}

export class LlmMemoryDistiller {
  private readonly endpoint: string;
  private readonly apiKey: string;
  readonly model: string;
  private readonly timeoutMs: number;
  private readonly piiDefense: PiiDefenseEngine;
  private readonly fetcher: typeof fetch;
  private readonly logger: KernelLogger;

  constructor(config: LlmMemoryDistillerConfig) {
    this.endpoint = normalizeChatEndpoint(config.baseUrl);
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.timeoutMs = config.timeoutMs ?? 25_000;
    this.piiDefense = config.piiDefense;
    this.fetcher = config.fetcher ?? globalThis.fetch.bind(globalThis);
    this.logger = config.logger ?? noopLogger;
  }

  isUsable(): boolean {
    return this.endpoint.length > 0 && this.model.length > 0;
  }

  async distill(input: {
    readonly domainId: DomainId;
    readonly recentL0Turns: readonly string[];
    readonly hardFeedbackNotes: readonly string[];
    readonly baselinePage: MentalPageDocument;
    readonly allowedRelations: readonly string[];
  }): Promise<DistilledMemoryBundle> {
    const startedAt = Date.now();
    const sectionsOutline = input.baselinePage.sections.map((s) => ({
      sectionId: s.id,
      title: s.title,
      items: s.items,
    }));

    const systemPrompt = [
      "你是 MemForge 外飞轮记忆提炼器（L0->L1 事实抽取 + L2/L3 心智页 Delta 补丁起草器）。",
      "严禁包含任何真实 PII 或密钥；只依据给定的脱敏回合与外部硬反馈提炼可复用的长期规则或原子事实。",
      "必须严格输出单个 JSON 对象（不要输出额外解释），格式如下：",
      '{',
      '  "l1_atomic_facts": [{"title": "简短标题", "content": "脱敏原子事实", "slot_tag": "L1_atomic_fact"}],',
      '  "delta_ops": [{"kind": "append_item", "sectionId": "<现有sectionId>", "item": "新增规则条款"}],',
      '  "candidate_facts": [{"relation": "<从allowed_relations任选>", "fact": "规范化关系事实"}],',
      '  "evidence_summary": "一句话总结本次变更与旧规则的差异（供决策门裁决）"',
      '}',
    ].join("\n");

    const userPayload = JSON.stringify(
      {
        domain_id: input.domainId,
        current_mental_page: {
          page_id: input.baselinePage.pageId,
          title: input.baselinePage.title,
          sections: sectionsOutline,
        },
        allowed_relations: input.allowedRelations,
        recent_l0_turns_redacted: input.recentL0Turns.slice(-8),
        hard_verified_feedback_notes: input.hardFeedbackNotes.slice(-8),
      },
      null,
      2,
    );

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const resp = await this.fetcher(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        max_tokens: 600,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPayload },
        ],
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!resp.ok) {
      throw new Error(`Distiller LLM HTTP ${resp.status}`);
    }
    const respJson = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawContent = respJson.choices?.[0]?.message?.content ?? "";
    const parsed = RawDistillationResponseSchema.parse(extractJsonObject(rawContent));

    const allowedRelSet = new Set(input.allowedRelations);

    // Screen every synthesized artifact through PiiDefenseEngine (drop blocked, scrub redactable)
    const cleanL1: Array<{ title: string; content: string; slotTag: string }> = [];
    for (const f of parsed.l1_atomic_facts) {
      const s = this.piiDefense.screenText(`${f.title}\n${f.content}`, { domainId: input.domainId });
      if (s.kind === "block") continue;
      const [cleanTitle, ...rest] = s.ledgerText.split("\n");
      cleanL1.push({
        title: (cleanTitle ?? f.title).trim(),
        content: rest.join("\n").trim() || f.content,
        slotTag: f.slot_tag,
      });
    }

    const cleanOps: DeltaPatchOp[] = [];
    for (const op of parsed.delta_ops) {
      const s = this.piiDefense.screenJson(op, { domainId: input.domainId });
      if (s.kind === "block") continue;
      cleanOps.push(s.ledgerValue);
    }

    const cleanFacts: Array<{ relation: string; fact: string }> = [];
    for (const cf of parsed.candidate_facts) {
      if (allowedRelSet.size > 0 && !allowedRelSet.has(cf.relation)) continue;
      const s = this.piiDefense.screenText(cf.fact, { domainId: input.domainId });
      if (s.kind === "block") continue;
      cleanFacts.push({ relation: cf.relation, fact: s.ledgerText });
    }

    const summaryScreen = this.piiDefense.screenText(parsed.evidence_summary, {
      domainId: input.domainId,
    });
    const cleanSummary = summaryScreen.kind === "block" ? "distilled domain rule update" : summaryScreen.ledgerText;

    const latencyMs = Date.now() - startedAt;
    this.logger.info("core.distiller.ok", {
      domainId: input.domainId,
      model: this.model,
      l1Count: cleanL1.length,
      deltaOpsCount: cleanOps.length,
      latencyMs,
    });

    return {
      l1AtomicFacts: cleanL1,
      deltaOps: cleanOps,
      candidateFacts: cleanFacts,
      evidenceSummary: cleanSummary,
      model: this.model,
      latencyMs,
    };
  }
}
