import type { PiiExtensionRule, PiiRuleAction } from "@memforge/contracts";
import type { DomainPackRegistry } from "@memforge/domain-pack";
import { HINDSIGHT_BASE_RULES, isLuhnValidCard, UUID_PATTERN } from "./base-rules.js";
import { fingerprintValue } from "./fingerprint.js";
import { compilePortableRegex } from "./regex-compat.js";

export interface PiiHit {
  readonly ruleId: string;
  readonly action: PiiRuleAction;
  readonly preview: string;
  readonly source: "base" | "domain";
}

export type PiiScreenResult =
  | {
      readonly kind: "allow";
      readonly ledgerText: string;
      readonly upstreamText: string;
      readonly matchedRules: readonly [];
      readonly hits: readonly [];
    }
  | {
      readonly kind: "redact";
      readonly ledgerText: string;
      readonly upstreamText: string;
      readonly matchedRules: readonly string[];
      readonly hits: readonly PiiHit[];
    }
  | {
      readonly kind: "block";
      readonly blockedRules: readonly string[];
      readonly hits: readonly PiiHit[];
      readonly message: string;
    };

export interface DomainPiiPolicy {
  /**
   * When false (default), redacted text is sent to BOTH ledger and upstream LLM.
   * When true, `ledgerText` is STILL 100% redacted while `upstreamText` keeps
   * original non-blocked text (e.g., for audited internal document verification).
   */
  readonly passthroughRedactToUpstream?: boolean;
  /** Optional base rule IDs promoted from `redact` to `block` for strict deployments. */
  readonly blockBaseRules?: readonly string[];
  /** Optional base rule IDs explicitly excluded for a domain. */
  readonly excludeBaseRules?: readonly string[];
}

interface CompiledRule {
  readonly id: string;
  readonly regex: RegExp;
  readonly action: PiiRuleAction;
  readonly replacement: string;
  readonly source: "base" | "domain";
  readonly requiresLuhnCheck: boolean;
}

interface CompiledDomainRuleSet {
  readonly blockRules: readonly CompiledRule[];
  readonly redactRules: readonly CompiledRule[];
  readonly passthroughRedactToUpstream: boolean;
}

function overlapsUuid(content: string, matchStart: number, matchEnd: number): boolean {
  const windowStart = Math.max(0, matchStart - 35);
  const windowEnd = Math.min(content.length, matchEnd + 36);
  const slice = content.slice(windowStart, windowEnd);
  const uuidRe = new RegExp(UUID_PATTERN.source, "g");
  let m: RegExpExecArray | null;
  while ((m = uuidRe.exec(slice)) !== null) {
    const absStart = windowStart + m.index;
    const absEnd = absStart + m[0].length;
    if (absStart < matchEnd && absEnd > matchStart) {
      return true;
    }
  }
  return false;
}

function applyLuhnRule(
  content: string,
  rule: CompiledRule,
  hits: PiiHit[],
): { text: string; matched: boolean } {
  const parts: string[] = [];
  let searchStart = 0;
  let copiedUntil = 0;
  let matched = false;

  const re = new RegExp(rule.regex.source, rule.regex.flags);
  while (searchStart < content.length) {
    re.lastIndex = searchStart;
    const match = re.exec(content);
    if (!match) break;

    const value = match[0];
    const matchStart = match.index;
    const matchEnd = matchStart + value.length;
    // Advance by 1 on rejection so a non-card prefix cannot swallow a valid card immediately after.
    searchStart = matchStart + 1;

    if (!isLuhnValidCard(value)) continue;
    if (overlapsUuid(content, matchStart, matchEnd)) continue;

    matched = true;
    hits.push({
      ruleId: rule.id,
      action: rule.action,
      preview: fingerprintValue(value),
      source: rule.source,
    });
    parts.push(content.slice(copiedUntil, matchStart), rule.replacement);
    copiedUntil = matchEnd;
    searchStart = matchEnd;
  }

  if (!matched) {
    return { text: content, matched: false };
  }
  parts.push(content.slice(copiedUntil));
  return { text: parts.join(""), matched: true };
}

function applyStandardRule(
  content: string,
  rule: CompiledRule,
  hits: PiiHit[],
): { text: string; matched: boolean } {
  const re = new RegExp(rule.regex.source, rule.regex.flags);
  let matched = false;
  const text = content.replace(re, (fullMatch) => {
    matched = true;
    hits.push({
      ruleId: rule.id,
      action: rule.action,
      preview: fingerprintValue(fullMatch),
      source: rule.source,
    });
    return rule.replacement;
  });
  return { text, matched };
}

function collectBlockHits(content: string, rule: CompiledRule): PiiHit[] {
  const out: PiiHit[] = [];
  const re = new RegExp(rule.regex.source, rule.regex.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const value = m[0];
    if (rule.requiresLuhnCheck && (!isLuhnValidCard(value) || overlapsUuid(content, m.index, m.index + value.length))) {
      re.lastIndex = m.index + 1;
      continue;
    }
    out.push({
      ruleId: rule.id,
      action: "block",
      preview: fingerprintValue(value),
      source: rule.source,
    });
    if (value.length === 0) {
      re.lastIndex += 1;
    }
  }
  return out;
}

function compileRuleSet(
  extensionRules: readonly PiiExtensionRule[],
  policy: DomainPiiPolicy = {},
): CompiledDomainRuleSet {
  const excludeSet = new Set(policy.excludeBaseRules ?? []);
  const promoteToBlock = new Set(policy.blockBaseRules ?? []);

  const blockRules: CompiledRule[] = [];
  const redactRules: CompiledRule[] = [];

  // 1. Domain extension rules take precedence over generic base rules.
  for (const ext of extensionRules) {
    const compiled: CompiledRule = {
      id: ext.id,
      regex: compilePortableRegex(ext.pattern, "g"),
      action: ext.action,
      replacement: ext.replacement,
      source: "domain",
      requiresLuhnCheck: false,
    };
    if (compiled.action === "block") {
      blockRules.push(compiled);
    } else {
      redactRules.push(compiled);
    }
  }

  // 2. All 46 Hindsight base rules.
  for (const base of HINDSIGHT_BASE_RULES) {
    if (excludeSet.has(base.id)) continue;
    const action: PiiRuleAction = promoteToBlock.has(base.id) ? "block" : base.action;
    const compiled: CompiledRule = {
      id: base.id,
      regex: compilePortableRegex(base.pattern, "g"),
      action,
      replacement: base.replacement,
      source: "base",
      requiresLuhnCheck: base.requiresLuhnCheck ?? false,
    };
    if (action === "block") {
      blockRules.push(compiled);
    } else {
      redactRules.push(compiled);
    }
  }

  return {
    blockRules,
    redactRules,
    passthroughRedactToUpstream: policy.passthroughRedactToUpstream ?? false,
  };
}

export class PiiDefenseEngine {
  private readonly baseOnlySet: CompiledDomainRuleSet;
  private readonly defaultPolicy: DomainPiiPolicy;
  private readonly domainPolicies: Readonly<Record<string, DomainPiiPolicy>>;
  private domainRuleSets = new Map<string, CompiledDomainRuleSet>();

  constructor(opts?: {
    registry?: DomainPackRegistry;
    domainPolicies?: Readonly<Record<string, DomainPiiPolicy>>;
    defaultPolicy?: DomainPiiPolicy;
  }) {
    this.defaultPolicy = opts?.defaultPolicy ?? {};
    this.domainPolicies = opts?.domainPolicies ?? {};
    this.baseOnlySet = compileRuleSet([], this.defaultPolicy);

    if (opts?.registry) {
      this.domainRuleSets = this.compileRegistryRuleSets(opts.registry);
    }
  }

  /** Compiles all domain extension + base rules without mutating active state (pre-commit validation). */
  compileRegistryRuleSets(registry: DomainPackRegistry): Map<string, CompiledDomainRuleSet> {
    const compiled = new Map<string, CompiledDomainRuleSet>();
    for (const pack of registry.list()) {
      const policy = this.domainPolicies[pack.domainId] ?? this.defaultPolicy;
      const extRules = pack.piiExtension?.rules ?? [];
      compiled.set(pack.domainId, compileRuleSet(extRules, policy));
    }
    return compiled;
  }

  /** Atomically swaps compiled PII rule sets after a validated DomainPackRegistry hot-reload. */
  reloadFromRegistry(registry: DomainPackRegistry): void {
    const nextSets = this.compileRegistryRuleSets(registry);
    this.domainRuleSets = nextSets;
  }

  getRuleCounts(domainId?: string): { base: number; domain: number; total: number } {
    const set = domainId ? (this.domainRuleSets.get(domainId) ?? this.baseOnlySet) : this.baseOnlySet;
    const all = [...set.blockRules, ...set.redactRules];
    const base = all.filter((r) => r.source === "base").length;
    const domain = all.filter((r) => r.source === "domain").length;
    return { base, domain, total: base + domain };
  }

  /**
   * Screens a single text string under the active domain's merged (base + extension) rule set.
   * Block rules ALWAYS execute first against original text so no redact rule can hide a block hit.
   */
  screenText(
    content: string,
    opts?: { domainId?: string; passthroughRedactToUpstream?: boolean },
  ): PiiScreenResult {
    const ruleSet = opts?.domainId
      ? (this.domainRuleSets.get(opts.domainId) ?? this.baseOnlySet)
      : this.baseOnlySet;

    // Phase 1: Block rules (fail-closed)
    const blockHits: PiiHit[] = [];
    const blockedRules: string[] = [];
    for (const rule of ruleSet.blockRules) {
      const ruleHits = collectBlockHits(content, rule);
      if (ruleHits.length > 0) {
        blockedRules.push(rule.id);
        blockHits.push(...ruleHits);
      }
    }
    if (blockedRules.length > 0) {
      return {
        kind: "block",
        blockedRules,
        hits: blockHits,
        message: `Blocked by PII/secret defense rules: ${blockedRules.join(", ")}`,
      };
    }

    // Phase 2: Redact rules (ledgerText ALWAYS redacted)
    let redacted = content;
    const matchedRules: string[] = [];
    const redactHits: PiiHit[] = [];

    for (const rule of ruleSet.redactRules) {
      const res = rule.requiresLuhnCheck
        ? applyLuhnRule(redacted, rule, redactHits)
        : applyStandardRule(redacted, rule, redactHits);
      if (res.matched) {
        matchedRules.push(rule.id);
        redacted = res.text;
      }
    }

    if (matchedRules.length === 0) {
      return {
        kind: "allow",
        ledgerText: content,
        upstreamText: content,
        matchedRules: [],
        hits: [],
      };
    }

    const passthrough = opts?.passthroughRedactToUpstream ?? ruleSet.passthroughRedactToUpstream;
    return {
      kind: "redact",
      ledgerText: redacted,
      upstreamText: passthrough ? content : redacted,
      matchedRules,
      hits: redactHits,
    };
  }

  /**
   * Recursively screens an arbitrary JSON payload (e.g., OpenAI/Anthropic request body).
   * Returns a discriminated union producing sanitized `ledgerValue` & `upstreamValue`,
   * or short-circuiting with `block` (carrying fingerprinted hits only).
   */
  screenJson<T>(
    value: T,
    opts?: { domainId?: string; passthroughRedactToUpstream?: boolean },
  ):
    | {
        readonly kind: "allow" | "redact";
        readonly ledgerValue: T;
        readonly upstreamValue: T;
        readonly matchedRules: readonly string[];
        readonly hits: readonly PiiHit[];
      }
    | {
        readonly kind: "block";
        readonly blockedRules: readonly string[];
        readonly hits: readonly PiiHit[];
        readonly message: string;
      } {
    const matchedRuleSet = new Set<string>();
    const allHits: PiiHit[] = [];
    let blockedResult:
      | {
          readonly kind: "block";
          readonly blockedRules: readonly string[];
          readonly hits: readonly PiiHit[];
          readonly message: string;
        }
      | null = null;

    const walk = (node: unknown): { ledger: unknown; upstream: unknown } => {
      if (blockedResult) return { ledger: null, upstream: null };
      if (typeof node === "string") {
        const res = this.screenText(node, opts);
        if (res.kind === "block") {
          blockedResult = res;
          return { ledger: null, upstream: null };
        }
        if (res.kind === "redact") {
          for (const r of res.matchedRules) matchedRuleSet.add(r);
          allHits.push(...res.hits);
        }
        return { ledger: res.ledgerText, upstream: res.upstreamText };
      }
      if (Array.isArray(node)) {
        const ledgerArr: unknown[] = [];
        const upstreamArr: unknown[] = [];
        for (const item of node) {
          const walked = walk(item);
          if (blockedResult) return { ledger: null, upstream: null };
          ledgerArr.push(walked.ledger);
          upstreamArr.push(walked.upstream);
        }
        return { ledger: ledgerArr, upstream: upstreamArr };
      }
      if (node !== null && typeof node === "object") {
        const ledgerObj: Record<string, unknown> = {};
        const upstreamObj: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node)) {
          const walked = walk(v);
          if (blockedResult) return { ledger: null, upstream: null };
          ledgerObj[k] = walked.ledger;
          upstreamObj[k] = walked.upstream;
        }
        return { ledger: ledgerObj, upstream: upstreamObj };
      }
      return { ledger: node, upstream: node };
    };

    const walked = walk(value);
    if (blockedResult) {
      return blockedResult;
    }

    const matchedRules = [...matchedRuleSet];
    return {
      kind: matchedRules.length > 0 ? "redact" : "allow",
      ledgerValue: walked.ledger as T,
      upstreamValue: walked.upstream as T,
      matchedRules,
      hits: allHits,
    };
  }
}
