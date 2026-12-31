import { randomUUID } from "node:crypto";
import type { DomainId } from "@memforge/contracts";
import type { SharedStateStore } from "@memforge/core";

export type AsyncJobKind = "refine" | "consolidate";
export type AsyncJobStatus = "queued" | "running" | "succeeded" | "failed";

export interface AsyncFlywheelJob {
  readonly job_id: string;
  readonly kind: AsyncJobKind;
  readonly domain_id: DomainId;
  readonly page_id: string;
  status: AsyncJobStatus;
  readonly created_at: string;
  started_at: string | null;
  finished_at: string | null;
  attempts: number;
  result: Record<string, unknown> | null;
  error: string | null;
}

export interface RefineJobQueueOptions {
  readonly maxHistory?: number;
  readonly maxRetries?: number;
  readonly stateStore?: SharedStateStore;
  readonly distributedLockTtlMs?: number;
  readonly onStatusChange?: (job: AsyncFlywheelJob) => void;
}

/**
 * Per-(domain, page) serialized async job queue for Outer Flywheel `/refine` & `/memory/consolidate`.
 *
 * Guarantees:
 * - Immediate non-blocking `202 Accepted` enqueue on HTTP hot path
 * - Strict serial execution per `(domain_id, page_id)` eliminating concurrent CAS lock collisions
 * - Bounded retry on transient upstream failures and bounded in-memory history
 */
export class RefineJobQueue {
  private readonly jobs = new Map<string, AsyncFlywheelJob>();
  private readonly orderedIds: string[] = [];
  private readonly keyLocks = new Map<string, Promise<void>>();
  private readonly maxHistory: number;
  private readonly maxRetries: number;
  private readonly stateStore: SharedStateStore | undefined;
  private readonly distributedLockTtlMs: number;
  private readonly pendingSharedWrites = new Set<Promise<void>>();
  private onStatusChange: ((job: AsyncFlywheelJob) => void) | undefined;

  constructor(opts: RefineJobQueueOptions = {}) {
    this.maxHistory = Math.max(20, opts.maxHistory ?? 200);
    this.maxRetries = Math.max(0, opts.maxRetries ?? 1);
    this.stateStore = opts.stateStore;
    this.distributedLockTtlMs = Math.max(2_000, opts.distributedLockTtlMs ?? 60_000);
    this.onStatusChange = opts.onStatusChange;
  }

  setStatusListener(listener: ((job: AsyncFlywheelJob) => void) | undefined): void {
    this.onStatusChange = listener;
  }

  private persistJob(job: AsyncFlywheelJob): void {
    if (!this.stateStore) return;
    const p = this.stateStore
      .hset("refine:jobs", job.job_id, JSON.stringify(job))
      .catch(() => undefined)
      .finally(() => {
        this.pendingSharedWrites.delete(p);
      });
    this.pendingSharedWrites.add(p);
  }

  async hydrateFromSharedStore(): Promise<number> {
    if (!this.stateStore) return 0;
    const raw = await this.stateStore.hgetall("refine:jobs");
    const loaded: AsyncFlywheelJob[] = [];
    for (const jsonStr of Object.values(raw)) {
      try {
        const job = JSON.parse(jsonStr) as AsyncFlywheelJob;
        if (job && typeof job.job_id === "string") loaded.push(job);
      } catch {
        // Ignore malformed entries
      }
    }
    loaded.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    for (const job of loaded.slice(-this.maxHistory)) {
      if (!this.jobs.has(job.job_id)) {
        this.orderedIds.push(job.job_id);
      }
      this.jobs.set(job.job_id, job);
    }
    return loaded.length;
  }

  async getJobShared(jobId: string): Promise<AsyncFlywheelJob | undefined> {
    if (this.stateStore) {
      try {
        const raw = await this.stateStore.hget("refine:jobs", jobId);
        if (raw) {
          const parsed = JSON.parse(raw) as AsyncFlywheelJob;
          this.jobs.set(jobId, parsed);
          return parsed;
        }
      } catch {
        // Fall through to local map
      }
    }
    return this.jobs.get(jobId);
  }

  async flushSharedWrites(): Promise<void> {
    await Promise.allSettled([...this.pendingSharedWrites]);
  }

  private async acquirePageDistributedLock(lockKey: string): Promise<string | null> {
    if (!this.stateStore || this.stateStore.kind !== "redis") return null;
    const deadline = Date.now() + Math.min(10_000, this.distributedLockTtlMs);
    while (Date.now() < deadline) {
      try {
        const token = await this.stateStore.acquireLock(`refine:${lockKey}`, this.distributedLockTtlMs);
        if (token) return token;
      } catch {
        return null;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return null;
  }

  enqueue(
    meta: {
      readonly kind: AsyncJobKind;
      readonly domainId: DomainId;
      readonly pageId: string;
    },
    runner: () => Promise<Record<string, unknown>>,
  ): AsyncFlywheelJob {
    const job: AsyncFlywheelJob = {
      job_id: `job-${randomUUID().slice(0, 12)}`,
      kind: meta.kind,
      domain_id: meta.domainId,
      page_id: meta.pageId,
      status: "queued",
      created_at: new Date().toISOString(),
      started_at: null,
      finished_at: null,
      attempts: 0,
      result: null,
      error: null,
    };

    this.jobs.set(job.job_id, job);
    this.orderedIds.push(job.job_id);
    while (this.orderedIds.length > this.maxHistory) {
      const oldest = this.orderedIds.shift();
      if (oldest) this.jobs.delete(oldest);
    }
    this.persistJob(job);
    this.onStatusChange?.(job);

    const lockKey = `${meta.domainId}::${meta.pageId}`;
    const prev = this.keyLocks.get(lockKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const distToken = await this.acquirePageDistributedLock(lockKey);
        try {
          job.status = "running";
          job.started_at = new Date().toISOString();
          this.persistJob(job);
          this.onStatusChange?.(job);

          let lastErr = "";
          for (let attempt = 1; attempt <= this.maxRetries + 1; attempt += 1) {
            job.attempts = attempt;
            try {
              const output = await runner();
              job.result = output;
              job.status = "succeeded";
              job.finished_at = new Date().toISOString();
              this.persistJob(job);
              this.onStatusChange?.(job);
              return;
            } catch (err) {
              lastErr = (err as Error).message || String(err);
            }
          }

          job.error = lastErr;
          job.status = "failed";
          job.finished_at = new Date().toISOString();
          this.persistJob(job);
          this.onStatusChange?.(job);
        } finally {
          if (distToken && this.stateStore) {
            await this.stateStore.releaseLock(`refine:${lockKey}`, distToken).catch(() => undefined);
          }
        }
      })
      .finally(() => {
        if (this.keyLocks.get(lockKey) === next) {
          this.keyLocks.delete(lockKey);
        }
      });

    this.keyLocks.set(lockKey, next);
    return job;
  }

  getJob(jobId: string): AsyncFlywheelJob | undefined {
    return this.jobs.get(jobId);
  }

  listJobs(domainId?: string, limit = 50): readonly AsyncFlywheelJob[] {
    const out: AsyncFlywheelJob[] = [];
    for (let i = this.orderedIds.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const id = this.orderedIds[i];
      if (!id) continue;
      const job = this.jobs.get(id);
      if (!job) continue;
      if (domainId && job.domain_id !== domainId) continue;
      out.push(job);
    }
    return out;
  }

  stats(): { queued: number; running: number; succeeded: number; failed: number } {
    let queued = 0;
    let running = 0;
    let succeeded = 0;
    let failed = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "queued") queued += 1;
      else if (job.status === "running") running += 1;
      else if (job.status === "succeeded") succeeded += 1;
      else failed += 1;
    }
    return { queued, running, succeeded, failed };
  }

  /** Awaits all currently pending serial chains (used in graceful shutdown and tests). */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.keyLocks.values()]);
  }
}
