import { randomUUID } from "node:crypto";
import net from "node:net";

/**
 * Shared State Store abstraction enabling stateless multi-replica horizontal scaling
 * for MemForge Kernel (`CasAssetStore`, `HierarchicalMemoryStore`, `ProxyRoutingTable`,
 * `RefineJobQueue`, and distributed sliding-window `DomainRateLimiter`).
 *
 * Includes:
 * - `InMemorySharedStateStore`: zero-setup default for single-node dev & unit tests
 * - `RedisSharedStateStore`: zero-dependency binary-safe RESP2 TCP client compatible
 *   with both standalone Redis/Valkey and the existing FalkorDB OSS container.
 */

export type SharedStateBackendKind = "memory" | "redis";

export interface SlidingWindowResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly retryAfterSec: number;
}

export interface SharedStateStore {
  readonly kind: SharedStateBackendKind;
  readonly keyPrefix: string;
  ping(): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs?: number): Promise<void>;
  del(key: string): Promise<void>;
  hset(hashKey: string, field: string, value: string): Promise<void>;
  hget(hashKey: string, field: string): Promise<string | null>;
  hgetall(hashKey: string): Promise<Record<string, string>>;
  hdel(hashKey: string, field: string): Promise<void>;
  acquireLock(lockKey: string, ttlMs: number): Promise<string | null>;
  releaseLock(lockKey: string, token: string): Promise<boolean>;
  checkSlidingWindow(input: {
    readonly key: string;
    readonly windowMs: number;
    readonly limit: number;
    readonly nowMs?: number;
  }): Promise<SlidingWindowResult>;
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string, listener: (message: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

/** In-memory reference implementation sharing the exact contract as RedisSharedStateStore. */
export class InMemorySharedStateStore implements SharedStateStore {
  readonly kind: SharedStateBackendKind = "memory";
  readonly keyPrefix: string;
  private readonly kv = new Map<string, { value: string; expiresAtMs: number | null }>();
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly windows = new Map<string, number[]>();
  private readonly channels = new Map<string, Set<(message: string) => void>>();

  constructor(keyPrefix = "memforge") {
    this.keyPrefix = keyPrefix.replace(/:+$/, "") || "memforge";
  }

  private fullKey(k: string): string {
    return `${this.keyPrefix}:${k}`;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async get(key: string): Promise<string | null> {
    const fk = this.fullKey(key);
    const entry = this.kv.get(fk);
    if (!entry) return null;
    if (entry.expiresAtMs !== null && Date.now() >= entry.expiresAtMs) {
      this.kv.delete(fk);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    const fk = this.fullKey(key);
    this.kv.set(fk, {
      value,
      expiresAtMs: ttlMs && ttlMs > 0 ? Date.now() + ttlMs : null,
    });
  }

  async del(key: string): Promise<void> {
    const fk = this.fullKey(key);
    this.kv.delete(fk);
    this.hashes.delete(fk);
    this.windows.delete(fk);
  }

  async hset(hashKey: string, field: string, value: string): Promise<void> {
    const fk = this.fullKey(hashKey);
    let h = this.hashes.get(fk);
    if (!h) {
      h = new Map<string, string>();
      this.hashes.set(fk, h);
    }
    h.set(field, value);
  }

  async hget(hashKey: string, field: string): Promise<string | null> {
    const h = this.hashes.get(this.fullKey(hashKey));
    return h?.get(field) ?? null;
  }

  async hgetall(hashKey: string): Promise<Record<string, string>> {
    const h = this.hashes.get(this.fullKey(hashKey));
    return h ? Object.fromEntries(h.entries()) : {};
  }

  async hdel(hashKey: string, field: string): Promise<void> {
    this.hashes.get(this.fullKey(hashKey))?.delete(field);
  }

  async acquireLock(lockKey: string, ttlMs: number): Promise<string | null> {
    const fk = this.fullKey(`lock:${lockKey}`);
    const now = Date.now();
    const existing = this.kv.get(fk);
    if (existing && (existing.expiresAtMs === null || existing.expiresAtMs > now)) {
      return null;
    }
    const token = randomUUID();
    this.kv.set(fk, { value: token, expiresAtMs: now + Math.max(100, ttlMs) });
    return token;
  }

  async releaseLock(lockKey: string, token: string): Promise<boolean> {
    const fk = this.fullKey(`lock:${lockKey}`);
    const existing = this.kv.get(fk);
    if (!existing || existing.value !== token) return false;
    this.kv.delete(fk);
    return true;
  }

  async checkSlidingWindow(input: {
    readonly key: string;
    readonly windowMs: number;
    readonly limit: number;
    readonly nowMs?: number;
  }): Promise<SlidingWindowResult> {
    if (input.limit <= 0) return { allowed: true, count: 0, retryAfterSec: 0 };
    const fk = this.fullKey(`rl:${input.key}`);
    const nowMs = input.nowMs ?? Date.now();
    const cutoff = nowMs - input.windowMs;
    const arr = (this.windows.get(fk) ?? []).filter((t) => t > cutoff);
    if (arr.length >= input.limit) {
      this.windows.set(fk, arr);
      const oldest = arr[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + input.windowMs - nowMs) / 1000));
      return { allowed: false, count: arr.length, retryAfterSec };
    }
    arr.push(nowMs);
    this.windows.set(fk, arr);
    return { allowed: true, count: arr.length, retryAfterSec: 0 };
  }

  async publish(channel: string, message: string): Promise<number> {
    const fk = this.fullKey(`pub:${channel}`);
    const subs = this.channels.get(fk);
    if (!subs || subs.size === 0) return 0;
    let delivered = 0;
    for (const listener of subs) {
      try {
        listener(message);
        delivered += 1;
      } catch {
        // Isolate subscriber callback errors
      }
    }
    return delivered;
  }

  async subscribe(channel: string, listener: (message: string) => void): Promise<() => Promise<void>> {
    const fk = this.fullKey(`pub:${channel}`);
    let subs = this.channels.get(fk);
    if (!subs) {
      subs = new Set();
      this.channels.set(fk, subs);
    }
    subs.add(listener);
    return async () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) this.channels.delete(fk);
    };
  }

  async close(): Promise<void> {
    this.channels.clear();
  }
}

type RespValue = string | number | null | RespValue[];

function encodeRespCommand(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, "utf8")];
  for (const arg of args) {
    const buf = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${buf.length}\r\n`, "utf8"), buf, Buffer.from("\r\n", "utf8"));
  }
  return Buffer.concat(parts);
}

interface ParseFrameResult {
  readonly complete: boolean;
  readonly value?: RespValue;
  readonly error?: Error;
  readonly nextOffset: number;
}

function parseRespFrame(buf: Buffer, offset: number): ParseFrameResult {
  if (offset >= buf.length) return { complete: false, nextOffset: offset };
  const prefix = buf[offset];
  const lineEnd = buf.indexOf("\r\n", offset + 1, "ascii");
  if (lineEnd === -1) return { complete: false, nextOffset: offset };

  // Simple String (+OK)
  if (prefix === 43) {
    return { complete: true, value: buf.subarray(offset + 1, lineEnd).toString("utf8"), nextOffset: lineEnd + 2 };
  }
  // Error (-ERR ...)
  if (prefix === 45) {
    return {
      complete: true,
      error: new Error(buf.subarray(offset + 1, lineEnd).toString("utf8")),
      nextOffset: lineEnd + 2,
    };
  }
  // Integer (:123)
  if (prefix === 58) {
    return {
      complete: true,
      value: Number(buf.subarray(offset + 1, lineEnd).toString("ascii")),
      nextOffset: lineEnd + 2,
    };
  }
  // Bulk String ($len\r\n...\r\n)
  if (prefix === 36) {
    const len = Number(buf.subarray(offset + 1, lineEnd).toString("ascii"));
    if (len < 0) return { complete: true, value: null, nextOffset: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + len;
    if (buf.length < end + 2) return { complete: false, nextOffset: offset };
    return { complete: true, value: buf.subarray(start, end).toString("utf8"), nextOffset: end + 2 };
  }
  // Array (*count\r\n...)
  if (prefix === 42) {
    const count = Number(buf.subarray(offset + 1, lineEnd).toString("ascii"));
    if (count < 0) return { complete: true, value: null, nextOffset: lineEnd + 2 };
    const items: RespValue[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i += 1) {
      const child = parseRespFrame(buf, cursor);
      if (!child.complete) return { complete: false, nextOffset: offset };
      if (child.error) return child;
      items.push(child.value ?? null);
      cursor = child.nextOffset;
    }
    return { complete: true, value: items, nextOffset: cursor };
  }
  return {
    complete: true,
    error: new Error(`Unexpected RESP2 prefix byte: ${String(prefix)}`),
    nextOffset: buf.length,
  };
}

interface PendingCommand {
  readonly resolve: (val: RespValue) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Minimal zero-dependency binary-safe RESP2 TCP client with serialized command queue,
 * password/DB handshake, bounded timeouts, and automatic reconnect.
 */
class Resp2Connection {
  private socket: net.Socket | null = null;
  private connectPromise: Promise<void> | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private readonly pending: PendingCommand[] = [];
  private closed = false;

  constructor(
    private readonly cfg: {
      readonly host: string;
      readonly port: number;
      readonly password?: string;
      readonly db?: number;
      readonly timeoutMs: number;
    },
  ) {}

  private failAllPending(err: Error): void {
    while (this.pending.length > 0) {
      const item = this.pending.shift()!;
      clearTimeout(item.timer);
      item.reject(err);
    }
  }

  private drainFrames(): void {
    let offset = 0;
    while (this.pending.length > 0) {
      const frame = parseRespFrame(this.rxBuf, offset);
      if (!frame.complete) break;
      offset = frame.nextOffset;
      const cmd = this.pending.shift()!;
      clearTimeout(cmd.timer);
      if (frame.error) cmd.reject(frame.error);
      else cmd.resolve(frame.value ?? null);
    }
    if (offset > 0) {
      this.rxBuf = offset >= this.rxBuf.length ? Buffer.alloc(0) : this.rxBuf.subarray(offset);
    }
  }

  private sendRaw(args: readonly string[]): Promise<RespValue> {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error("Redis socket is not connected"));
    }
    const sock = this.socket;
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pending.findIndex((p) => p.resolve === resolve);
        if (idx >= 0) this.pending.splice(idx, 1);
        reject(new Error(`Redis command '${args[0] ?? ""}' timed out after ${this.cfg.timeoutMs}ms`));
      }, this.cfg.timeoutMs);
      timer.unref();
      this.pending.push({ resolve, reject, timer });
      sock.write(encodeRespCommand(args));
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error("RedisSharedStateStore is closed");
    if (this.socket && !this.socket.destroyed) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: this.cfg.host, port: this.cfg.port });
      const connectTimer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Redis connect timeout (${this.cfg.host}:${this.cfg.port})`));
      }, this.cfg.timeoutMs);
      connectTimer.unref();

      const onInitialError = (err: Error): void => {
        clearTimeout(connectTimer);
        this.socket = null;
        reject(err);
      };

      sock.once("error", onInitialError);
      sock.once("connect", async () => {
        clearTimeout(connectTimer);
        sock.removeListener("error", onInitialError);
        sock.setNoDelay(true);
        this.socket = sock;
        this.rxBuf = Buffer.alloc(0);

        sock.on("data", (chunk: Buffer) => {
          this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
          this.drainFrames();
        });
        sock.on("error", (err: Error) => {
          this.socket = null;
          this.failAllPending(err);
        });
        sock.on("close", () => {
          this.socket = null;
          this.failAllPending(new Error("Redis connection closed"));
        });

        try {
          if (this.cfg.password) {
            await this.sendRaw(["AUTH", this.cfg.password]);
          }
          if (this.cfg.db && this.cfg.db > 0) {
            await this.sendRaw(["SELECT", String(this.cfg.db)]);
          }
          resolve();
        } catch (err) {
          sock.destroy();
          this.socket = null;
          reject(err as Error);
        }
      });
    }).finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  async command(args: readonly string[]): Promise<RespValue> {
    await this.ensureConnected();
    return this.sendRaw(args);
  }

  async close(): Promise<void> {
    this.closed = true;
    const sock = this.socket;
    this.socket = null;
    this.failAllPending(new Error("RedisSharedStateStore closed"));
    if (sock && !sock.destroyed) {
      sock.end();
      sock.destroy();
    }
  }
}

export interface RedisStateStoreConfig {
  readonly url: string;
  readonly keyPrefix?: string;
  readonly timeoutMs?: number;
}

function parseRedisUrl(rawUrl: string): { host: string; port: number; password?: string; db?: number } {
  const normalized = rawUrl.includes("://") ? rawUrl : `redis://${rawUrl}`;
  const u = new URL(normalized);
  const host = u.hostname || "127.0.0.1";
  const port = u.port ? Number(u.port) : 6379;
  const password = u.password ? decodeURIComponent(u.password) : undefined;
  const dbStr = u.pathname.replace(/^\//, "").trim();
  const db = dbStr ? Number(dbStr) : 0;
  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 6379,
    ...(password ? { password } : {}),
    ...(Number.isInteger(db) && db > 0 ? { db } : {}),
  };
}

/**
 * Production multi-replica Redis/FalkorDB SharedStateStore.
 * Uses standard RESP2 commands + atomic `SET NX PX` locks + sorted-set sliding windows
 * + dedicated RESP2 TCP Pub/Sub connections for cross-replica real-time event fan-out.
 */
export class RedisSharedStateStore implements SharedStateStore {
  readonly kind: SharedStateBackendKind = "redis";
  readonly keyPrefix: string;
  private readonly parsedCfg: { host: string; port: number; password?: string; db?: number; timeoutMs: number };
  private readonly conn: Resp2Connection;
  private readonly subClosers = new Set<() => Promise<void>>();

  constructor(cfg: RedisStateStoreConfig) {
    const parsed = parseRedisUrl(cfg.url);
    this.keyPrefix = (cfg.keyPrefix ?? "memforge").replace(/:+$/, "") || "memforge";
    this.parsedCfg = {
      ...parsed,
      timeoutMs: Math.max(500, cfg.timeoutMs ?? 5_000),
    };
    this.conn = new Resp2Connection(this.parsedCfg);
  }

  private fullKey(k: string): string {
    return `${this.keyPrefix}:${k}`;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.conn.command(["PING"]);
      return res === "PONG";
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<string | null> {
    const res = await this.conn.command(["GET", this.fullKey(key)]);
    return typeof res === "string" ? res : null;
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    const args = ["SET", this.fullKey(key), value];
    if (ttlMs && ttlMs > 0) args.push("PX", String(Math.round(ttlMs)));
    await this.conn.command(args);
  }

  async del(key: string): Promise<void> {
    await this.conn.command(["DEL", this.fullKey(key)]);
  }

  async hset(hashKey: string, field: string, value: string): Promise<void> {
    await this.conn.command(["HSET", this.fullKey(hashKey), field, value]);
  }

  async hget(hashKey: string, field: string): Promise<string | null> {
    const res = await this.conn.command(["HGET", this.fullKey(hashKey), field]);
    return typeof res === "string" ? res : null;
  }

  async hgetall(hashKey: string): Promise<Record<string, string>> {
    const res = await this.conn.command(["HGETALL", this.fullKey(hashKey)]);
    if (!Array.isArray(res)) return {};
    const out: Record<string, string> = {};
    for (let i = 0; i + 1 < res.length; i += 2) {
      const k = res[i];
      const v = res[i + 1];
      if (typeof k === "string" && typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  }

  async hdel(hashKey: string, field: string): Promise<void> {
    await this.conn.command(["HDEL", this.fullKey(hashKey), field]);
  }

  async acquireLock(lockKey: string, ttlMs: number): Promise<string | null> {
    const token = randomUUID();
    const res = await this.conn.command([
      "SET",
      this.fullKey(`lock:${lockKey}`),
      token,
      "NX",
      "PX",
      String(Math.max(100, Math.round(ttlMs))),
    ]);
    return res === "OK" ? token : null;
  }

  async releaseLock(lockKey: string, token: string): Promise<boolean> {
    const fk = this.fullKey(`lock:${lockKey}`);
    const script =
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
    try {
      const res = await this.conn.command(["EVAL", script, "1", fk, token]);
      return res === 1;
    } catch {
      const current = await this.conn.command(["GET", fk]);
      if (current === token) {
        await this.conn.command(["DEL", fk]);
        return true;
      }
      return false;
    }
  }

  async checkSlidingWindow(input: {
    readonly key: string;
    readonly windowMs: number;
    readonly limit: number;
    readonly nowMs?: number;
  }): Promise<SlidingWindowResult> {
    if (input.limit <= 0) return { allowed: true, count: 0, retryAfterSec: 0 };
    const fk = this.fullKey(`rl:${input.key}`);
    const nowMs = input.nowMs ?? Date.now();
    const cutoff = nowMs - input.windowMs;
    const member = `${nowMs}-${randomUUID().slice(0, 8)}`;

    // Atomic Lua sliding-window counter: zero race conditions across replicas
    const lua = [
      "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])",
      "local c = redis.call('ZCARD', KEYS[1])",
      "if c >= tonumber(ARGV[2]) then",
      "  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')",
      "  return {0, c, oldest[2] or ARGV[3]}",
      "end",
      "redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])",
      "redis.call('PEXPIRE', KEYS[1], ARGV[5])",
      "return {1, c + 1, ARGV[3]}",
    ].join("\n");

    const res = await this.conn.command([
      "EVAL",
      lua,
      "1",
      fk,
      String(cutoff),
      String(input.limit),
      String(nowMs),
      member,
      String(input.windowMs + 5_000),
    ]);

    if (Array.isArray(res) && res.length >= 3) {
      const allowed = Number(res[0]) === 1;
      const count = Number(res[1]) || 0;
      const oldestMs = Number(res[2]) || nowMs;
      const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((oldestMs + input.windowMs - nowMs) / 1000));
      return { allowed, count, retryAfterSec };
    }
    return { allowed: true, count: 1, retryAfterSec: 0 };
  }

  async publish(channel: string, message: string): Promise<number> {
    const res = await this.conn.command(["PUBLISH", this.fullKey(`pub:${channel}`), message]);
    return typeof res === "number" ? res : 0;
  }

  async subscribe(channel: string, listener: (message: string) => void): Promise<() => Promise<void>> {
    const fullChan = this.fullKey(`pub:${channel}`);
    const sock = net.createConnection({ host: this.parsedCfg.host, port: this.parsedCfg.port });
    let rxBuf: Buffer = Buffer.alloc(0);
    let closed = false;

    const cleanup = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      this.subClosers.delete(cleanup);
      if (!sock.destroyed) {
        try {
          sock.write(encodeRespCommand(["UNSUBSCRIBE", fullChan]));
        } catch {
          // ignore
        }
        sock.end();
        sock.destroy();
      }
    };
    this.subClosers.add(cleanup);

    await new Promise<void>((resolve, reject) => {
      let subscribed = false;
      const timer = setTimeout(() => {
        if (!subscribed) {
          void cleanup();
          reject(new Error(`Redis SUBSCRIBE timeout (${this.parsedCfg.host}:${this.parsedCfg.port})`));
        }
      }, this.parsedCfg.timeoutMs);
      timer.unref();

      const processFrames = (): void => {
        let offset = 0;
        while (offset < rxBuf.length) {
          const frame = parseRespFrame(rxBuf, offset);
          if (!frame.complete) break;
          offset = frame.nextOffset;
          if (frame.error) {
            if (!subscribed) {
              clearTimeout(timer);
              void cleanup();
              reject(frame.error);
              return;
            }
            continue;
          }
          const val = frame.value;
          if (Array.isArray(val) && val.length >= 3) {
            const kind = typeof val[0] === "string" ? val[0].toLowerCase() : "";
            if (kind === "subscribe" && !subscribed) {
              subscribed = true;
              clearTimeout(timer);
              resolve();
            } else if (kind === "message" && typeof val[2] === "string") {
              try {
                listener(val[2]);
              } catch {
                // Isolate listener failures
              }
            }
          }
        }
        if (offset > 0) {
          rxBuf = offset >= rxBuf.length ? Buffer.alloc(0) : rxBuf.subarray(offset);
        }
      };

      sock.on("data", (chunk: Buffer) => {
        rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
        processFrames();
      });
      sock.on("error", (err: Error) => {
        if (!subscribed) {
          clearTimeout(timer);
          void cleanup();
          reject(err);
        }
      });
      sock.on("close", () => {
        closed = true;
        this.subClosers.delete(cleanup);
      });
      sock.once("connect", () => {
        sock.setNoDelay(true);
        if (this.parsedCfg.password) {
          sock.write(encodeRespCommand(["AUTH", this.parsedCfg.password]));
        }
        if (this.parsedCfg.db && this.parsedCfg.db > 0) {
          sock.write(encodeRespCommand(["SELECT", String(this.parsedCfg.db)]));
        }
        sock.write(encodeRespCommand(["SUBSCRIBE", fullChan]));
      });
    });

    return cleanup;
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.subClosers].map((fn) => fn()));
    await this.conn.close();
  }
}

export function createSharedStateStoreFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SharedStateStore {
  const redisUrl = (env.MEMFORGE_REDIS_URL ?? "").trim();
  const keyPrefix = (env.MEMFORGE_REDIS_KEY_PREFIX ?? "memforge").trim() || "memforge";
  if (redisUrl) {
    const timeoutRaw = Number(env.MEMFORGE_REDIS_TIMEOUT_MS ?? "5000");
    return new RedisSharedStateStore({
      url: redisUrl,
      keyPrefix,
      timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 5_000,
    });
  }
  return new InMemorySharedStateStore(keyPrefix);
}
