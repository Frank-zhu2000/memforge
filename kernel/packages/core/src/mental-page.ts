import type { DomainId, Sha256Hex } from "@memforge/contracts";
import { sha256Hex } from "@memforge/ledger";
import type { PiiDefenseEngine } from "@memforge/pii-defense";

/**
 * L2/L3 Mental Page `full/delta` incremental refresher with `candidate_rejected`
 * write-refusal guard (inspired by Hindsight MIT `mental_model_refresh.py`).
 */

export type MentalPageLayer = "L2" | "L3";
export type RefreshMode = "full" | "delta";

export type RefreshOperationOutcome =
  | "content_written"
  | "content_unchanged"
  | "content_preserved_no_new_facts"
  | "refresh_failed_empty_candidate"
  | "refresh_failed_delta_not_applied"
  | "refresh_failed_candidate_rejected";

export type RefreshFailureReason =
  | "empty_candidate"
  | "delta_ops_all_skipped"
  | "candidate_rejected";

export interface MentalPageSection {
  readonly id: string;
  readonly title: string;
  readonly items: readonly string[];
}

export interface MentalPageDocument {
  readonly pageId: string;
  readonly domainId: DomainId;
  readonly layer: MentalPageLayer;
  readonly title: string;
  readonly sections: readonly MentalPageSection[];
  readonly version: number;
  readonly contentSha256: Sha256Hex;
  readonly lastMemorySeenAt: string;
}

export type DeltaPatchOp =
  | { readonly kind: "upsert_section"; readonly sectionId: string; readonly title: string; readonly items: readonly string[] }
  | { readonly kind: "append_item"; readonly sectionId: string; readonly item: string }
  | { readonly kind: "replace_item"; readonly sectionId: string; readonly oldItem: string; readonly newItem: string }
  | { readonly kind: "remove_item"; readonly sectionId: string; readonly item: string };

export type CandidateValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type MentalPageRefreshResult =
  | {
      readonly outcome: "content_written";
      readonly mode: RefreshMode;
      readonly document: MentalPageDocument;
      readonly renderedMarkdown: string;
      readonly prevSha256: string;
      readonly appliedOps: number;
      readonly redactedRules: readonly string[];
    }
  | {
      readonly outcome: "content_unchanged" | "content_preserved_no_new_facts";
      readonly mode: RefreshMode;
      readonly document: MentalPageDocument;
      readonly renderedMarkdown: string;
    }
  | {
      readonly outcome:
        | "refresh_failed_empty_candidate"
        | "refresh_failed_delta_not_applied"
        | "refresh_failed_candidate_rejected";
      readonly mode: RefreshMode;
      readonly failureReason: RefreshFailureReason;
      readonly message: string;
      readonly preservedDocument: MentalPageDocument;
    };

export function renderMentalPageMarkdown(
  title: string,
  sections: readonly MentalPageSection[],
): string {
  const lines: string[] = [`# ${title.trim()}`];
  for (const sec of sections) {
    if (sec.items.length === 0) continue;
    lines.push("", `## ${sec.title.trim()} [${sec.id}]`);
    for (const item of sec.items) {
      const cleaned = item.trim();
      if (cleaned) lines.push(`- ${cleaned}`);
    }
  }
  return lines.join("\n").trim();
}

export function createInitialMentalPage(input: {
  pageId: string;
  domainId: DomainId;
  layer: MentalPageLayer;
  title: string;
  sections: readonly MentalPageSection[];
  lastMemorySeenAt?: string;
}): MentalPageDocument {
  const rendered = renderMentalPageMarkdown(input.title, input.sections);
  return {
    pageId: input.pageId,
    domainId: input.domainId,
    layer: input.layer,
    title: input.title,
    sections: input.sections.map((s) => ({ id: s.id, title: s.title, items: [...s.items] })),
    version: 1,
    contentSha256: sha256Hex(rendered),
    lastMemorySeenAt: input.lastMemorySeenAt ?? new Date().toISOString(),
  };
}

function applyDeltaOps(
  baselineSections: readonly MentalPageSection[],
  ops: readonly DeltaPatchOp[],
): { sections: MentalPageSection[]; appliedCount: number } {
  const mutable = baselineSections.map((s) => ({
    id: s.id,
    title: s.title,
    items: [...s.items],
  }));
  let appliedCount = 0;

  for (const op of ops) {
    switch (op.kind) {
      case "upsert_section": {
        const idx = mutable.findIndex((s) => s.id === op.sectionId);
        const next = { id: op.sectionId, title: op.title, items: [...op.items] };
        if (idx === -1) {
          mutable.push(next);
        } else {
          mutable[idx] = next;
        }
        appliedCount += 1;
        break;
      }
      case "append_item": {
        const sec = mutable.find((s) => s.id === op.sectionId);
        const trimmed = op.item.trim();
        if (sec && trimmed.length > 0 && !sec.items.includes(trimmed)) {
          sec.items.push(trimmed);
          appliedCount += 1;
        }
        break;
      }
      case "replace_item": {
        const sec = mutable.find((s) => s.id === op.sectionId);
        if (sec) {
          const itemIdx = sec.items.indexOf(op.oldItem);
          const nextItem = op.newItem.trim();
          if (itemIdx !== -1 && nextItem.length > 0) {
            sec.items[itemIdx] = nextItem;
            appliedCount += 1;
          }
        }
        break;
      }
      case "remove_item": {
        const sec = mutable.find((s) => s.id === op.sectionId);
        if (sec) {
          const itemIdx = sec.items.indexOf(op.item);
          if (itemIdx !== -1) {
            sec.items.splice(itemIdx, 1);
            appliedCount += 1;
          }
        }
        break;
      }
      default: {
        const _exhaustive: never = op;
        throw new Error(`Unknown delta op: ${String(_exhaustive)}`);
      }
    }
  }

  return {
    sections: mutable.filter((s) => s.items.length > 0),
    appliedCount,
  };
}

export class MentalPageRefresher {
  constructor(
    private readonly opts: {
      readonly piiDefense: PiiDefenseEngine;
      readonly maxChars?: number;
      readonly candidateValidator?: (input: {
        domainId: DomainId;
        pageId: string;
        renderedMarkdown: string;
        sections: readonly MentalPageSection[];
      }) => CandidateValidationResult;
    },
  ) {}

  refresh(input: {
    baseline: MentalPageDocument;
    mode: RefreshMode;
    newFactsCount: number;
    fullSections?: readonly MentalPageSection[];
    deltaOps?: readonly DeltaPatchOp[];
    memoryWatermarkTs?: string;
  }): MentalPageRefreshResult {
    const baselineMarkdown = renderMentalPageMarkdown(input.baseline.title, input.baseline.sections);

    if (input.mode === "delta" && input.newFactsCount <= 0) {
      return {
        outcome: "content_preserved_no_new_facts",
        mode: "delta",
        document: input.baseline,
        renderedMarkdown: baselineMarkdown,
      };
    }

    let nextSections: MentalPageSection[];
    let appliedOps = 0;

    if (input.mode === "delta") {
      const ops = input.deltaOps ?? [];
      const deltaRes = applyDeltaOps(input.baseline.sections, ops);
      if (deltaRes.appliedCount === 0) {
        return {
          outcome: "refresh_failed_delta_not_applied",
          mode: "delta",
          failureReason: "delta_ops_all_skipped",
          message: "No delta operations could be applied to the baseline mental page",
          preservedDocument: input.baseline,
        };
      }
      nextSections = deltaRes.sections;
      appliedOps = deltaRes.appliedCount;
    } else {
      nextSections = (input.fullSections ?? [])
        .map((s) => ({ id: s.id, title: s.title, items: s.items.map((x) => x.trim()).filter(Boolean) }))
        .filter((s) => s.items.length > 0);
      appliedOps = nextSections.length;
    }

    const totalItems = nextSections.reduce((acc, s) => acc + s.items.length, 0);
    if (totalItems === 0) {
      return {
        outcome: "refresh_failed_empty_candidate",
        mode: input.mode,
        failureReason: "empty_candidate",
        message: "Candidate mental page contains zero durable items; baseline preserved",
        preservedDocument: input.baseline,
      };
    }

    // Screen every section item through PII defense before persisting
    const redactedRuleSet = new Set<string>();
    const sanitizedSections: MentalPageSection[] = [];
    for (const sec of nextSections) {
      const cleanItems: string[] = [];
      for (const item of sec.items) {
        const res = this.opts.piiDefense.screenText(item, { domainId: input.baseline.domainId });
        if (res.kind === "block") {
          return {
            outcome: "refresh_failed_candidate_rejected",
            mode: input.mode,
            failureReason: "candidate_rejected",
            message: `Candidate blocked by PII defense: ${res.blockedRules.join(", ")}`,
            preservedDocument: input.baseline,
          };
        }
        if (res.kind === "redact") {
          for (const r of res.matchedRules) redactedRuleSet.add(r);
        }
        cleanItems.push(res.ledgerText);
      }
      sanitizedSections.push({ id: sec.id, title: sec.title, items: cleanItems });
    }

    const rendered = renderMentalPageMarkdown(input.baseline.title, sanitizedSections);
    const maxChars = this.opts.maxChars ?? 16_000;
    if (rendered.length > maxChars) {
      return {
        outcome: "refresh_failed_candidate_rejected",
        mode: input.mode,
        failureReason: "candidate_rejected",
        message: `Candidate mental page exceeds budget (${rendered.length} > ${maxChars} chars)`,
        preservedDocument: input.baseline,
      };
    }

    if (this.opts.candidateValidator) {
      const verdict = this.opts.candidateValidator({
        domainId: input.baseline.domainId,
        pageId: input.baseline.pageId,
        renderedMarkdown: rendered,
        sections: sanitizedSections,
      });
      if (!verdict.ok) {
        return {
          outcome: "refresh_failed_candidate_rejected",
          mode: input.mode,
          failureReason: "candidate_rejected",
          message: verdict.reason,
          preservedDocument: input.baseline,
        };
      }
    }

    const nextSha = sha256Hex(rendered);
    if (nextSha === input.baseline.contentSha256) {
      return {
        outcome: "content_unchanged",
        mode: input.mode,
        document: input.baseline,
        renderedMarkdown: rendered,
      };
    }

    const updatedDoc: MentalPageDocument = {
      ...input.baseline,
      sections: sanitizedSections,
      version: input.baseline.version + 1,
      contentSha256: nextSha,
      lastMemorySeenAt: input.memoryWatermarkTs ?? new Date().toISOString(),
    };

    return {
      outcome: "content_written",
      mode: input.mode,
      document: updatedDoc,
      renderedMarkdown: rendered,
      prevSha256: input.baseline.contentSha256,
      appliedOps,
      redactedRules: [...redactedRuleSet],
    };
  }
}
