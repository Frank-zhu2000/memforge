import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import {
  DomainPackManifestSchema,
  EVAL_CATEGORIES,
  PiiRulesExtensionFileSchema,
  type DomainId,
  type DomainPackManifest,
  type PiiRulesExtensionFile,
  type Sha256Hex,
} from "@memforge/contracts";

export interface StarterSkillTemplate {
  readonly skill_id: string;
  readonly name: string;
  readonly trigger_boundary: string;
  readonly instructions_markdown: string;
}

export interface LoadedRoleTemplate {
  readonly domain_id: DomainId;
  readonly role_id: string;
  readonly version: string;
  readonly system_prompt: string;
  readonly starter_skills: readonly StarterSkillTemplate[];
}

export interface LoadedDomainPack {
  readonly domainId: DomainId;
  readonly packDir: string;
  readonly manifestPath: string;
  readonly manifestSha256: Sha256Hex;
  readonly manifest: DomainPackManifest;
  readonly piiExtension: PiiRulesExtensionFile | null;
  readonly roleTemplates: ReadonlyMap<string, LoadedRoleTemplate>;
  readonly ontologyModuleAbsPath: string;
  readonly goldenDatasetAbsPath: string;
}

export class DomainPackValidationError extends Error {
  constructor(
    readonly packDir: string,
    readonly issues: readonly string[],
  ) {
    super(`Invalid Domain Pack at ${packDir}:\n  - ${issues.join("\n  - ")}`);
    this.name = "DomainPackValidationError";
  }
}

function sha256Hex(content: string): Sha256Hex {
  return createHash("sha256").update(content, "utf8").digest("hex") as Sha256Hex;
}

function resolveContainedPath(repoRoot: string, relativePath: string, label: string): string {
  const rootResolved = path.resolve(repoRoot);
  const resolved = path.resolve(rootResolved, relativePath);
  const rel = path.relative(rootResolved, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes repository root: ${relativePath}`);
  }
  return resolved;
}

function validateCrossReferences(manifest: DomainPackManifest): string[] {
  const issues: string[] = [];

  const roleIds = new Set(manifest.loadouts.map((l) => l.role_id));
  const toolIds = new Set(manifest.tools.map((t) => t.tool_id));

  if (roleIds.size !== manifest.loadouts.length) {
    issues.push("duplicate role_id in loadouts");
  }
  if (toolIds.size !== manifest.tools.length) {
    issues.push("duplicate tool_id in tools");
  }

  for (const tool of manifest.tools) {
    const unknownRoles = tool.allowed_roles.filter((r) => !roleIds.has(r));
    if (unknownRoles.length > 0) {
      issues.push(`tool '${tool.tool_id}' references unknown roles: ${unknownRoles.join(", ")}`);
    }
  }

  for (const loadout of manifest.loadouts) {
    const unknownTools = loadout.allowed_tools.filter((t) => !toolIds.has(t));
    if (unknownTools.length > 0) {
      issues.push(`loadout '${loadout.role_id}' references unknown tools: ${unknownTools.join(", ")}`);
    }
  }

  const slotIds = new Set<string>();
  for (const slot of manifest.lora_slots) {
    if (slotIds.has(slot.slot_id)) {
      issues.push(`duplicate lora slot_id '${slot.slot_id}'`);
    }
    slotIds.add(slot.slot_id);
  }

  const signalIds = new Set<string>();
  for (const sig of manifest.reward_signals) {
    if (signalIds.has(sig.signal_id)) {
      issues.push(`duplicate reward signal_id '${sig.signal_id}'`);
    }
    signalIds.add(sig.signal_id);
  }

  const requiredCats = new Set(manifest.eval_suite.required_categories);
  const missingCats = EVAL_CATEGORIES.filter((c) => !requiredCats.has(c));
  if (missingCats.length > 0) {
    issues.push(`eval_suite.required_categories missing: ${missingCats.join(", ")}`);
  }

  return issues;
}

export function loadDomainPackFromDir(opts: {
  repoRoot: string;
  packDir: string;
}): LoadedDomainPack {
  const manifestPath = path.join(opts.packDir, "pack.yaml");
  if (!existsSync(manifestPath)) {
    throw new DomainPackValidationError(opts.packDir, ["missing pack.yaml"]);
  }

  const rawText = readFileSync(manifestPath, "utf8");
  let parsedYaml: unknown;
  try {
    parsedYaml = yaml.load(rawText);
  } catch (err) {
    throw new DomainPackValidationError(opts.packDir, [
      `failed to parse pack.yaml: ${(err as Error).message}`,
    ]);
  }

  const manifestResult = DomainPackManifestSchema.safeParse(parsedYaml);
  if (!manifestResult.success) {
    const zodIssues = manifestResult.error.issues.map(
      (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
    );
    throw new DomainPackValidationError(opts.packDir, zodIssues);
  }

  const manifest = manifestResult.data;
  const issues = validateCrossReferences(manifest);

  let ontologyModuleAbsPath = "";
  let goldenDatasetAbsPath = "";
  try {
    ontologyModuleAbsPath = resolveContainedPath(
      opts.repoRoot,
      manifest.ontology.module,
      "ontology.module",
    );
    if (!existsSync(ontologyModuleAbsPath)) {
      issues.push(`missing ontology module: ${manifest.ontology.module}`);
    }
  } catch (err) {
    issues.push((err as Error).message);
  }

  try {
    goldenDatasetAbsPath = resolveContainedPath(
      opts.repoRoot,
      manifest.eval_suite.golden_dataset,
      "eval_suite.golden_dataset",
    );
    if (!existsSync(goldenDatasetAbsPath)) {
      issues.push(`missing golden dataset: ${manifest.eval_suite.golden_dataset}`);
    }
  } catch (err) {
    issues.push((err as Error).message);
  }

  let piiExtension: PiiRulesExtensionFile | null = null;
  if (manifest.pii_rules.extension_file !== null) {
    try {
      const piiPath = resolveContainedPath(
        opts.repoRoot,
        manifest.pii_rules.extension_file,
        "pii_rules.extension_file",
      );
      if (!existsSync(piiPath)) {
        issues.push(`missing pii extension file: ${manifest.pii_rules.extension_file}`);
      } else {
        const piiRaw = yaml.load(readFileSync(piiPath, "utf8"));
        const piiRes = PiiRulesExtensionFileSchema.safeParse(piiRaw);
        if (!piiRes.success) {
          for (const i of piiRes.error.issues) {
            issues.push(`pii_rules.${i.path.join(".") || "<root>"}: ${i.message}`);
          }
        } else {
          if (piiRes.data.domain_id !== manifest.domain_id) {
            issues.push(
              `pii_rules domain_id '${piiRes.data.domain_id}' does not match pack domain_id '${manifest.domain_id}'`,
            );
          }
          const ruleIds = new Set<string>();
          for (const rule of piiRes.data.rules) {
            if (ruleIds.has(rule.id)) {
              issues.push(`duplicate pii rule id '${rule.id}'`);
            }
            ruleIds.add(rule.id);
          }
          piiExtension = piiRes.data;
        }
      }
    } catch (err) {
      issues.push((err as Error).message);
    }
  }

  if (issues.length > 0) {
    throw new DomainPackValidationError(opts.packDir, issues);
  }

  // Optional Slot 6 role templates & starter skills (`loadouts/*.yaml`)
  const roleTemplates = new Map<string, LoadedRoleTemplate>();
  const loadoutsDir = path.join(opts.packDir, "loadouts");
  if (existsSync(loadoutsDir)) {
    const lfEntries = readdirSync(loadoutsDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".yaml"))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of lfEntries) {
      const parsed = yaml.load(readFileSync(path.join(loadoutsDir, entry.name), "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      const rec = parsed as Record<string, unknown>;
      const roleId = typeof rec.role_id === "string" ? rec.role_id.trim() : "";
      if (!roleId) continue;
      const rawSkills = Array.isArray(rec.starter_skills) ? rec.starter_skills : [];
      const starterSkills: StarterSkillTemplate[] = rawSkills
        .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === "object")
        .map((s) => ({
          skill_id: String(s.skill_id ?? ""),
          name: String(s.name ?? ""),
          trigger_boundary: String(s.trigger_boundary ?? ""),
          instructions_markdown: String(s.instructions_markdown ?? ""),
        }))
        .filter((s) => s.skill_id.length > 0);
      roleTemplates.set(roleId, {
        domain_id: manifest.domain_id,
        role_id: roleId,
        version: typeof rec.version === "string" ? rec.version : "1.0.0",
        system_prompt: typeof rec.system_prompt === "string" ? rec.system_prompt : "",
        starter_skills: starterSkills,
      });
    }
  }

  return {
    domainId: manifest.domain_id,
    packDir: path.resolve(opts.packDir),
    manifestPath: path.resolve(manifestPath),
    manifestSha256: sha256Hex(rawText),
    manifest,
    piiExtension,
    roleTemplates,
    ontologyModuleAbsPath,
    goldenDatasetAbsPath,
  };
}

export interface DomainPackLoadOptions {
  readonly repoRoot: string;
  readonly packsDir?: string;
  readonly strictCrossDomainTargets?: boolean;
}

export interface DomainPackReloadResult {
  readonly generation: number;
  readonly reloadedAt: string;
  readonly domains: readonly DomainId[];
  readonly added: readonly DomainId[];
  readonly removed: readonly DomainId[];
  readonly manifestShas: Readonly<Record<string, Sha256Hex>>;
}

export class DomainPackRegistry {
  private packs = new Map<DomainId, LoadedDomainPack>();
  private sourceOpts: DomainPackLoadOptions | undefined;
  private _generation = 1;
  private _lastReloadedAt = new Date().toISOString();

  constructor(packs: Iterable<LoadedDomainPack>, sourceOpts?: DomainPackLoadOptions) {
    this.sourceOpts = sourceOpts;
    for (const pack of packs) {
      if (this.packs.has(pack.domainId)) {
        throw new Error(`Duplicate domain_id registered: '${pack.domainId}'`);
      }
      this.packs.set(pack.domainId, pack);
    }
  }

  get generation(): number {
    return this._generation;
  }

  get lastReloadedAt(): string {
    return this._lastReloadedAt;
  }

  static loadFromDirectory(opts: DomainPackLoadOptions): DomainPackRegistry {
    const packsRoot = opts.packsDir
      ? path.resolve(opts.packsDir)
      : path.resolve(opts.repoRoot, "domain-packs");

    if (!existsSync(packsRoot)) {
      throw new Error(`Domain packs directory does not exist: ${packsRoot}`);
    }

    const entries = readdirSync(packsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("pack-"))
      .sort((a, b) => a.name.localeCompare(b.name));

    if (entries.length === 0) {
      throw new Error(`No pack-* directories found in ${packsRoot}`);
    }

    const loaded: LoadedDomainPack[] = [];
    for (const entry of entries) {
      loaded.push(
        loadDomainPackFromDir({
          repoRoot: opts.repoRoot,
          packDir: path.join(packsRoot, entry.name),
        }),
      );
    }

    const registry = new DomainPackRegistry(loaded, opts);

    if (opts.strictCrossDomainTargets ?? true) {
      for (const pack of registry.list()) {
        for (const allowedTarget of pack.manifest.isolation.allow_cross_domain_read_from) {
          if (!registry.has(allowedTarget)) {
            throw new DomainPackValidationError(pack.packDir, [
              `isolation.allow_cross_domain_read_from references unregistered domain '${allowedTarget}'`,
            ]);
          }
        }
      }
    }

    return registry;
  }

  /**
   * Zero-downtime atomic hot-reload.
   * Validates ALL packs (and optional `preCommitValidate`, e.g. PII regex compilation)
   * on a fresh candidate registry BEFORE swapping live state. Any error leaves the
   * currently active registry 100% untouched (fail-closed).
   */
  reloadFromDirectory(opts?: {
    readonly loadOptions?: DomainPackLoadOptions;
    readonly preCommitValidate?: (candidate: DomainPackRegistry) => void;
  }): DomainPackReloadResult {
    const resolvedOpts = opts?.loadOptions ?? this.sourceOpts;
    if (!resolvedOpts) {
      throw new Error("DomainPackRegistry was not loaded from a directory; provide loadOptions to reload");
    }

    const candidate = DomainPackRegistry.loadFromDirectory(resolvedOpts);
    opts?.preCommitValidate?.(candidate);

    const prevIds = new Set(this.packs.keys());
    const nextIds = new Set(candidate.packs.keys());
    const added = [...nextIds].filter((id) => !prevIds.has(id)).sort();
    const removed = [...prevIds].filter((id) => !nextIds.has(id)).sort();

    // Atomic in-place map swap (all downstream consumers hold a reference to this registry)
    this.packs = candidate.packs;
    this.sourceOpts = resolvedOpts;
    this._generation += 1;
    this._lastReloadedAt = new Date().toISOString();

    const manifestShas: Record<string, Sha256Hex> = {};
    for (const p of this.packs.values()) {
      manifestShas[p.domainId] = p.manifestSha256;
    }

    return {
      generation: this._generation,
      reloadedAt: this._lastReloadedAt,
      domains: this.listDomainIds(),
      added,
      removed,
      manifestShas,
    };
  }

  has(domainId: string): boolean {
    return this.packs.has(domainId as DomainId);
  }

  get(domainId: string): LoadedDomainPack | undefined {
    return this.packs.get(domainId as DomainId);
  }

  require(domainId: string): LoadedDomainPack {
    const pack = this.packs.get(domainId as DomainId);
    if (!pack) {
      throw new Error(`Unknown domain_id '${domainId}'`);
    }
    return pack;
  }

  list(): readonly LoadedDomainPack[] {
    return [...this.packs.values()];
  }

  listDomainIds(): readonly DomainId[] {
    return [...this.packs.keys()];
  }
}
