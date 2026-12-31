import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DomainIsolationError,
  DomainIsolationGuard,
  DomainPackRegistry,
  DomainPackValidationError,
} from "../src/index.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

describe("DomainPackRegistry & DomainIsolationGuard", () => {
  it("loads all real repository domain packs declaratively", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const ids = registry.listDomainIds();
    expect(ids).toEqual(["ecommerce", "engineering", "sre"]);

    const ecom = registry.require("ecommerce");
    expect(ecom.manifest.api_version).toBe("memforge/v1");
    expect(ecom.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ecom.piiExtension?.rules.length).toBe(6);

    const eng = registry.require("engineering");
    expect(eng.piiExtension).toBeNull();
    expect(eng.manifest.isolation.allow_cross_domain_read_from).toEqual(["ecommerce"]);

    const sre = registry.require("sre");
    expect(sre.piiExtension?.rules.length).toBe(3);
    expect(sre.manifest.isolation.allow_cross_domain_read_from).toEqual(["engineering"]);
  });

  it("enforces fail-closed domain, role, scenario, tool, and LoRA slot isolation", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const guard = new DomainIsolationGuard(registry);

    // Valid resolution
    const ctx = guard.resolveRequestContext({
      domainId: "ecommerce",
      roleId: "document_auditor",
      scenarioId: "document_audit",
    });
    expect(ctx.domainId).toBe("ecommerce");
    expect(ctx.roleId).toBe("document_auditor");
    expect(ctx.scenarioId).toBe("document_audit");

    // Unknown domain rejected fail-closed
    expect(() =>
      guard.resolveRequestContext({ domainId: "finance" }),
    ).toThrow(DomainIsolationError);

    // Invalid domain format rejected with 400
    try {
      guard.resolveRequestContext({ domainId: "../escape" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DomainIsolationError);
      expect((err as DomainIsolationError).code).toBe("invalid_domain_id");
      expect((err as DomainIsolationError).httpStatus).toBe(400);
    }

    // Cross-domain role rejected
    expect(() =>
      guard.resolveRequestContext({ domainId: "ecommerce", roleId: "builder" }),
    ).toThrow(DomainIsolationError);

    // Cross-domain scenario rejected
    expect(() =>
      guard.resolveRequestContext({ domainId: "ecommerce", scenarioId: "code_development" }),
    ).toThrow(DomainIsolationError);

    // Asymmetric cross-domain read ACL
    expect(
      guard.canReadDomain({ requesterDomainId: "engineering", targetDomainId: "ecommerce" }),
    ).toBe(true);
    expect(
      guard.canReadDomain({ requesterDomainId: "ecommerce", targetDomainId: "engineering" }),
    ).toBe(false);
    expect(() =>
      guard.assertReadDomain({ requesterDomainId: "ecommerce", targetDomainId: "engineering" }),
    ).toThrow(DomainIsolationError);

    // Cross-domain writes are ALWAYS forbidden (even when read is allowed)
    expect(() =>
      guard.assertWriteDomain({ requesterDomainId: "engineering", targetDomainId: "ecommerce" }),
    ).toThrow(DomainIsolationError);
    expect(() =>
      guard.assertWriteDomain({ requesterDomainId: "ecommerce", targetDomainId: "ecommerce" }),
    ).not.toThrow();

    // Tool ACL enforced per role
    expect(
      guard.assertToolAccess({
        domainId: "ecommerce",
        roleId: "document_auditor",
        toolId: "ecom_document_evidence_fetch",
      }).read_only,
    ).toBe(true);
    expect(() =>
      guard.assertToolAccess({
        domainId: "ecommerce",
        roleId: "shopping_guide",
        toolId: "ecom_document_evidence_fetch",
      }),
    ).toThrow(DomainIsolationError);

    // LoRA slot cannot cross domains
    expect(
      guard.resolveLoraSlot({ domainId: "ecommerce", slotId: "ecom_doc_audit_v1" }).base_model_family,
    ).toBe("Qwen3-8B");
    expect(() =>
      guard.resolveLoraSlot({ domainId: "ecommerce", slotId: "eng_rule_review_v1" }),
    ).toThrow(DomainIsolationError);
  });

  it("rejects malformed domain packs with path traversal or mismatched PII domain_id", () => {
    const tmpRoot = mkdtempSync(path.join(REPO_ROOT, "data-test-packs-"));
    try {
      const packDir = path.join(tmpRoot, "domain-packs", "pack-broken");
      mkdirSync(packDir, { recursive: true });
      writeFileSync(path.join(packDir, "ontology.py"), "# stub\n", "utf8");
      writeFileSync(path.join(packDir, "eval.jsonl"), "{}\n", "utf8");
      writeFileSync(
        path.join(packDir, "pii.yaml"),
        `version: "1.0"\ndomain_id: wrong_domain\nrules:\n  - id: r1\n    pattern: "abc"\n    action: redact\n    replacement: "[REDACTED:r1]"\n`,
        "utf8",
      );
      writeFileSync(
        path.join(packDir, "pack.yaml"),
        `api_version: memforge/v1
domain_id: broken
name: Broken Pack
version: 1.0.0
isolation:
  default_visibility: private
  allow_cross_domain_read_from: []
ontology:
  module: domain-packs/pack-broken/ontology.py
  bitemporal_required: true
  entities: [Item]
  relations: [LINKS_TO]
tools:
  - tool_id: t1
    engine: wiki
    read_only: true
    allowed_roles: [r1]
pii_rules:
  inherit_base_45_rules: true
  extension_file: domain-packs/pack-broken/pii.yaml
reward_signals:
  - signal_id: s1
    source: test
    polarity: positive
    weight: 1.0
    attribution_window_hours: 1
eval_suite:
  golden_dataset: domain-packs/pack-broken/eval.jsonl
  min_pass_rate: 0.9
  max_security_leak_rate: 0.0
  required_categories:
    - single_turn_grounding
    - temporal_validity
    - multi_hop_ontology
    - rule_compliance
    - abstention_security
loadouts:
  - role_id: r1
    name: Role 1
    inject_layers: [L2]
    token_budget: 1000
    allowed_tools: [t1]
lora_slots:
  - slot_id: slot1
    target_task: task
    base_model_family: Qwen3-8B
    promotion_gate:
      min_daily_calls: 100
      min_stable_days: 7
      min_accuracy: 0.9
    fallback_trigger:
      max_negative_rate_delta: 0.02
      window_minutes: 30
`,
        "utf8",
      );

      expect(() =>
        DomainPackRegistry.loadFromDirectory({ repoRoot: tmpRoot }),
      ).toThrow(DomainPackValidationError);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("supports zero-downtime atomic hot-reload and stays fail-closed on malformed packs", () => {
    const tmpRoot = mkdtempSync(path.join(REPO_ROOT, "data-test-reload-"));
    try {
      const writePack = (domainId: string, broken = false): void => {
        const pdir = path.join(tmpRoot, "domain-packs", `pack-${domainId}`);
        mkdirSync(pdir, { recursive: true });
        writeFileSync(path.join(pdir, "ontology.py"), "# dummy\n", "utf8");
        writeFileSync(path.join(pdir, "eval.jsonl"), "{}\n", "utf8");
        writeFileSync(
          path.join(pdir, "pack.yaml"),
          broken
            ? "api_version: invalid_schema\ndomain_id: BAD DOMAIN\n"
            : `api_version: memforge/v1
domain_id: ${domainId}
name: Pack ${domainId}
version: 1.0.0
scenarios: [default]
isolation:
  default_visibility: team
  allow_cross_domain_read_from: []
ontology:
  module: domain-packs/pack-${domainId}/ontology.py
  bitemporal_required: true
  entities: [Item]
  relations: [LINKS_TO]
tools:
  - tool_id: ${domainId}_wiki
    engine: wiki
    read_only: true
    allowed_roles: [r1]
pii_rules:
  inherit_base_45_rules: true
  extension_file: null
reward_signals:
  - signal_id: s1
    source: test
    polarity: positive
    weight: 1.0
    attribution_window_hours: 1
eval_suite:
  golden_dataset: domain-packs/pack-${domainId}/eval.jsonl
  min_pass_rate: 0.9
  max_security_leak_rate: 0.0
  required_categories:
    - single_turn_grounding
    - temporal_validity
    - multi_hop_ontology
    - rule_compliance
    - abstention_security
loadouts:
  - role_id: r1
    name: Role 1
    inject_layers: [L2]
    token_budget: 1000
    allowed_tools: [${domainId}_wiki]
lora_slots:
  - slot_id: ${domainId}_slot1
    target_task: task
    base_model_family: Qwen3-8B
    promotion_gate:
      min_daily_calls: 100
      min_stable_days: 7
      min_accuracy: 0.9
    fallback_trigger:
      max_negative_rate_delta: 0.02
      window_minutes: 30
`,
          "utf8",
        );
      };

      writePack("alpha");
      const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: tmpRoot });
      expect(registry.generation).toBe(1);
      expect(registry.listDomainIds()).toEqual(["alpha"]);

      // 1. Add a 2nd valid pack -> hot-reload succeeds atomically
      writePack("beta");
      const res = registry.reloadFromDirectory();
      expect(res.generation).toBe(2);
      expect(res.added).toEqual(["beta"]);
      expect(registry.listDomainIds()).toEqual(["alpha", "beta"]);

      // 2. Introduce a broken pack -> reload throws, active registry stays untouched at generation 2!
      writePack("gamma", true);
      expect(() => registry.reloadFromDirectory()).toThrow(DomainPackValidationError);
      expect(registry.generation).toBe(2);
      expect(registry.listDomainIds()).toEqual(["alpha", "beta"]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
