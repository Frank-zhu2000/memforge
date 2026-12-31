import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CasAssetVersionRow,
  DomainId,
  Sha256Hex,
} from "@memforge/contracts";
import { formatClickHouseUtc, sha256Hex, type AtifLedgerWriter } from "@memforge/ledger";
import type { SharedStateStore } from "./state-store.js";

export type CasAssetType = CasAssetVersionRow["asset_type"];
export type CasAssetStatus = CasAssetVersionRow["status"];
export type CasFlywheelSource = CasAssetVersionRow["flywheel_source"];

export interface StoredAssetVersion {
  readonly assetId: string;
  readonly domainId: DomainId;
  readonly assetType: CasAssetType;
  readonly version: number;
  readonly content: string;
  readonly contentSha256: Sha256Hex;
  readonly expectedPrevSha256: string;
  readonly status: CasAssetStatus;
  readonly flywheelSource: CasFlywheelSource;
  readonly evalRunId: string;
  readonly approvalRef: string;
  readonly diffSummary: string;
  readonly createdBy: string;
  readonly createdAt: string;
}

export class CasConflictError extends Error {
  constructor(
    readonly assetId: string,
    readonly expectedPrevSha256: string,
    readonly actualActiveSha256: string,
  ) {
    super(
      `CAS conflict on asset '${assetId}': expected prev sha '${expectedPrevSha256}', actual active sha '${actualActiveSha256}'`,
    );
    this.name = "CasConflictError";
  }
}

export class CasPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CasPolicyError";
  }
}

interface AssetTrack {
  activeVersion: number | null;
  activeHistory: number[];
  versions: StoredAssetVersion[];
}

interface PersistedCasState {
  tracks: Record<string, AssetTrack>;
}

/**
 * Optimistic CAS version store for non-parameter assets (`memory_prompt`, `skill`,
 * `delta_page`, `ontology_config`, `proxy_route`) strictly partitioned by `domain_id`.
 *
 * Guarantees:
 * - Concurrent writers must present matching `expectedPrevSha256` (no lost updates)
 * - `inner_posttrain` releases require non-empty `approvalRef`
 * - O(1) atomic rollback to previous active version with full ledger audit trail
 */
export class CasAssetStore {
  private readonly tracks = new Map<string, AssetTrack>();
  private readonly ledger: AtifLedgerWriter | undefined;
  private readonly stateFilePath: string | undefined;
  private readonly stateStore: SharedStateStore | undefined;
  private readonly pendingSharedWrites = new Set<Promise<void>>();

  constructor(opts?: {
    ledger?: AtifLedgerWriter;
    stateFilePath?: string;
    stateStore?: SharedStateStore;
  }) {
    this.ledger = opts?.ledger;
    this.stateStore = opts?.stateStore;
    this.stateFilePath = opts?.stateFilePath ? path.resolve(opts.stateFilePath) : undefined;
    if (this.stateFilePath && existsSync(this.stateFilePath)) {
      const parsed = JSON.parse(readFileSync(this.stateFilePath, "utf8")) as PersistedCasState;
      for (const [k, v] of Object.entries(parsed.tracks ?? {})) {
        this.tracks.set(k, v);
      }
    }
  }

  private static trackKey(domainId: string, assetType: CasAssetType, assetId: string): string {
    return `${domainId}::${assetType}::${assetId}`;
  }

  private persistState(changedTrackKey?: string): void {
    if (this.stateFilePath) {
      mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const serialized: PersistedCasState = {
        tracks: Object.fromEntries(this.tracks.entries()),
      };
      writeFileSync(this.stateFilePath, JSON.stringify(serialized, null, 2), "utf8");
    }
    if (this.stateStore && changedTrackKey) {
      const track = this.tracks.get(changedTrackKey);
      if (track) {
        const p = this.stateStore
          .hset("cas:tracks", changedTrackKey, JSON.stringify(track))
          .catch(() => undefined)
          .finally(() => {
            this.pendingSharedWrites.delete(p);
          });
        this.pendingSharedWrites.add(p);
      }
    }
  }

  /** Hydrates all CAS asset tracks from the shared Redis/StateStore for stateless replica startup. */
  async hydrateFromSharedStore(): Promise<number> {
    if (!this.stateStore) return 0;
    const raw = await this.stateStore.hgetall("cas:tracks");
    let count = 0;
    for (const [k, jsonStr] of Object.entries(raw)) {
      try {
        const track = JSON.parse(jsonStr) as AssetTrack;
        if (track && Array.isArray(track.versions)) {
          this.tracks.set(k, track);
          count += 1;
        }
      } catch {
        // Ignore malformed entries
      }
    }
    return count;
  }

  /** Refreshes a single track from SharedStateStore before CAS writes in multi-replica clusters. */
  async syncTrackFromSharedStore(input: {
    domainId: DomainId;
    assetType: CasAssetType;
    assetId: string;
  }): Promise<void> {
    if (!this.stateStore) return;
    const key = CasAssetStore.trackKey(input.domainId, input.assetType, input.assetId);
    const jsonStr = await this.stateStore.hget("cas:tracks", key);
    if (!jsonStr) return;
    try {
      const track = JSON.parse(jsonStr) as AssetTrack;
      if (track && Array.isArray(track.versions)) {
        this.tracks.set(key, track);
      }
    } catch {
      // Ignore malformed entries
    }
  }

  /** Awaits all in-flight write-through writes to SharedStateStore. */
  async flushSharedWrites(): Promise<void> {
    await Promise.allSettled([...this.pendingSharedWrites]);
  }

  private emitLedger(record: StoredAssetVersion): void {
    this.ledger?.recordCasAssetVersion({
      asset_id: record.assetId,
      domain_id: record.domainId,
      asset_type: record.assetType,
      version: record.version,
      content_sha256: record.contentSha256,
      expected_prev_sha256: record.expectedPrevSha256,
      status: record.status,
      flywheel_source: record.flywheelSource,
      eval_run_id: record.evalRunId,
      approval_ref: record.approvalRef,
      diff_summary: record.diffSummary,
      created_by: record.createdBy,
      created_at: record.createdAt,
    });
  }

  getActive(input: {
    domainId: DomainId;
    assetType: CasAssetType;
    assetId: string;
  }): StoredAssetVersion | null {
    const track = this.tracks.get(
      CasAssetStore.trackKey(input.domainId, input.assetType, input.assetId),
    );
    if (!track || track.activeVersion === null) return null;
    return track.versions.find((v) => v.version === track.activeVersion) ?? null;
  }

  getHistory(input: {
    domainId: DomainId;
    assetType: CasAssetType;
    assetId: string;
  }): readonly StoredAssetVersion[] {
    const track = this.tracks.get(
      CasAssetStore.trackKey(input.domainId, input.assetType, input.assetId),
    );
    return track ? [...track.versions] : [];
  }

  listTracks(domainId?: DomainId): ReadonlyArray<{
    readonly domainId: DomainId;
    readonly assetType: CasAssetType;
    readonly assetId: string;
    readonly activeVersion: number | null;
    readonly canRollback: boolean;
    readonly versions: readonly StoredAssetVersion[];
  }> {
    const out: Array<{
      readonly domainId: DomainId;
      readonly assetType: CasAssetType;
      readonly assetId: string;
      readonly activeVersion: number | null;
      readonly canRollback: boolean;
      readonly versions: readonly StoredAssetVersion[];
    }> = [];
    for (const track of this.tracks.values()) {
      const sample = track.versions[0];
      if (!sample) continue;
      if (domainId && sample.domainId !== domainId) continue;
      out.push({
        domainId: sample.domainId,
        assetType: sample.assetType,
        assetId: sample.assetId,
        activeVersion: track.activeVersion,
        canRollback: track.activeVersion !== null && track.activeHistory.length > 0,
        versions: [...track.versions],
      });
    }
    return out;
  }

  proposeCandidate(input: {
    domainId: DomainId;
    assetType: CasAssetType;
    assetId: string;
    content: string;
    expectedPrevSha256: string;
    flywheelSource: CasFlywheelSource;
    evalRunId: string;
    approvalRef?: string;
    diffSummary: string;
    createdBy: string;
  }): StoredAssetVersion {
    const approvalRef = input.approvalRef?.trim() ?? "";
    if (input.flywheelSource === "inner_posttrain" && approvalRef.length === 0) {
      throw new CasPolicyError(
        "inner_posttrain releases require a non-empty approvalRef before proposing candidate",
      );
    }

    const key = CasAssetStore.trackKey(input.domainId, input.assetType, input.assetId);
    let track = this.tracks.get(key);
    if (!track) {
      track = { activeVersion: null, activeHistory: [], versions: [] };
      this.tracks.set(key, track);
    }

    const currentActive =
      track.activeVersion !== null
        ? track.versions.find((v) => v.version === track.activeVersion)
        : undefined;
    const actualActiveSha = currentActive?.contentSha256 ?? "";

    if (input.expectedPrevSha256 !== actualActiveSha) {
      throw new CasConflictError(input.assetId, input.expectedPrevSha256, actualActiveSha);
    }

    const nextVersion = (track.versions.at(-1)?.version ?? 0) + 1;
    const candidate: StoredAssetVersion = {
      assetId: input.assetId,
      domainId: input.domainId,
      assetType: input.assetType,
      version: nextVersion,
      content: input.content,
      contentSha256: sha256Hex(input.content),
      expectedPrevSha256: input.expectedPrevSha256,
      status: "candidate",
      flywheelSource: input.flywheelSource,
      evalRunId: input.evalRunId,
      approvalRef,
      diffSummary: input.diffSummary,
      createdBy: input.createdBy,
      createdAt: formatClickHouseUtc(),
    };

    track.versions.push(candidate);
    this.emitLedger(candidate);
    this.persistState(key);
    return candidate;
  }

  /**
   * Transitions a candidate version based on eval gate verdict.
   * - `evalPassed: false` -> marks version `rejected` (never becomes active)
   * - `evalPassed: true`  -> verifies CAS `expectedPrevSha256` is still current active, then promotes
   */
  resolveCandidate(input: {
    domainId: DomainId;
    assetType: CasAssetType;
    assetId: string;
    version: number;
    evalPassed: boolean;
    evalRunId: string;
    targetStatus?: "shadow" | "canary" | "active";
    actor: string;
    note?: string;
  }): StoredAssetVersion {
    const key = CasAssetStore.trackKey(input.domainId, input.assetType, input.assetId);
    const track = this.tracks.get(key);
    if (!track) {
      throw new CasPolicyError(`Asset '${input.assetId}' does not exist in domain '${input.domainId}'`);
    }
    const idx = track.versions.findIndex((v) => v.version === input.version);
    if (idx === -1) {
      throw new CasPolicyError(`Version ${input.version} not found for asset '${input.assetId}'`);
    }
    const candidate = track.versions[idx]!;

    if (!input.evalPassed) {
      const rejected: StoredAssetVersion = {
        ...candidate,
        status: "rejected",
        evalRunId: input.evalRunId,
        diffSummary: input.note ? `${candidate.diffSummary} [rejected: ${input.note}]` : candidate.diffSummary,
        createdBy: input.actor,
        createdAt: formatClickHouseUtc(),
      };
      track.versions[idx] = rejected;
      this.emitLedger(rejected);
      this.persistState(key);
      return rejected;
    }

    const currentActive =
      track.activeVersion !== null
        ? track.versions.find((v) => v.version === track.activeVersion)
        : undefined;
    const actualActiveSha = currentActive?.contentSha256 ?? "";
    if (candidate.expectedPrevSha256 !== actualActiveSha) {
      throw new CasConflictError(input.assetId, candidate.expectedPrevSha256, actualActiveSha);
    }

    const nextStatus = input.targetStatus ?? "active";
    const promoted: StoredAssetVersion = {
      ...candidate,
      status: nextStatus,
      evalRunId: input.evalRunId,
      createdBy: input.actor,
      createdAt: formatClickHouseUtc(),
    };
    track.versions[idx] = promoted;
    if (nextStatus === "active") {
      if (track.activeVersion !== null) {
        track.activeHistory.push(track.activeVersion);
      }
      track.activeVersion = promoted.version;
    }
    this.emitLedger(promoted);
    this.persistState(key);
    return promoted;
  }

  /**
   * 1-second atomic rollback to the immediately preceding active version.
   */
  rollback(input: {
    domainId: DomainId;
    assetType: CasAssetType;
    assetId: string;
    actor: string;
    reason: string;
  }): { readonly rolledBackFrom: StoredAssetVersion; readonly restoredActive: StoredAssetVersion } {
    const key = CasAssetStore.trackKey(input.domainId, input.assetType, input.assetId);
    const track = this.tracks.get(key);
    if (!track || track.activeVersion === null) {
      throw new CasPolicyError(`No active version to roll back for asset '${input.assetId}'`);
    }
    const prevVersionNum = track.activeHistory.pop();
    if (prevVersionNum === undefined) {
      throw new CasPolicyError(`Asset '${input.assetId}' has no previous active version to restore`);
    }

    const currentIdx = track.versions.findIndex((v) => v.version === track.activeVersion);
    const prevIdx = track.versions.findIndex((v) => v.version === prevVersionNum);
    if (currentIdx === -1 || prevIdx === -1) {
      throw new CasPolicyError(`Corrupted version history for asset '${input.assetId}'`);
    }

    const current = track.versions[currentIdx]!;
    const previous = track.versions[prevIdx]!;
    const now = formatClickHouseUtc();

    const rolledBackRecord: StoredAssetVersion = {
      ...current,
      status: "rolled_back",
      diffSummary: `rollback: ${input.reason}`,
      createdBy: input.actor,
      createdAt: now,
    };
    track.versions[currentIdx] = rolledBackRecord;
    track.activeVersion = previous.version;

    const restoredRecord: StoredAssetVersion = {
      ...previous,
      status: "active",
      diffSummary: `restored from rollback of v${current.version}: ${input.reason}`,
      createdBy: input.actor,
      createdAt: now,
    };
    track.versions[prevIdx] = restoredRecord;

    this.emitLedger(rolledBackRecord);
    this.emitLedger(restoredRecord);
    this.persistState(key);

    return { rolledBackFrom: rolledBackRecord, restoredActive: restoredRecord };
  }
}
