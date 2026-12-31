import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseDomainId } from "@memforge/contracts";
import { createDecisionProvider } from "@memforge/decision";
import { DomainIsolationGuard, DomainPackRegistry } from "@memforge/domain-pack";
import { AtifLedgerWriter, MemoryAtifSink } from "@memforge/ledger";
import { PiiDefenseEngine } from "@memforge/pii-defense";
import {
  CasAssetStore,
  CasConflictError,
  CasPolicyError,
  createInitialMentalPage,
  HierarchicalMemoryStore,
  InMemorySharedStateStore,
  LlmMemoryDistiller,
  MentalPageRefresher,
  OuterFlywheelOrchestrator,
  OuterFlywheelTriggerTracker,
  RedisSharedStateStore,
  SkillRegistry,
} from "../src/index.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

describe("@memforge/core — CAS Store, Delta Mental Pages & Outer Flywheel", () => {
  it("enforces optimistic CAS locks, inner_posttrain approval ref, and 1-second rollback", () => {
    const sink = new MemoryAtifSink();
    const ledger = new AtifLedgerWriter(sink);
    const store = new CasAssetStore({ ledger });
    const domainId = parseDomainId("ecommerce");

    // v1 propose & activate
    const v1 = store.proposeCandidate({
      domainId,
      assetType: "memory_prompt",
      assetId: "audit-l3-rules",
      content: "v1: 生鲜不支持7天无理由",
      expectedPrevSha256: "",
      flywheelSource: "outer_harness",
      evalRunId: "eval-1",
      diffSummary: "initial",
      createdBy: "tester",
    });
    const activeV1 = store.resolveCandidate({
      domainId,
      assetType: "memory_prompt",
      assetId: "audit-l3-rules",
      version: v1.version,
      evalPassed: true,
      evalRunId: "eval-1",
      actor: "tester",
    });
    expect(activeV1.status).toBe("active");

    // Concurrent stale expectedPrevSha256 must fail with CasConflictError
    expect(() =>
      store.proposeCandidate({
        domainId,
        assetType: "memory_prompt",
        assetId: "audit-l3-rules",
        content: "stale write",
        expectedPrevSha256: "",
        flywheelSource: "outer_harness",
        evalRunId: "eval-stale",
        diffSummary: "stale",
        createdBy: "agent-b",
      }),
    ).toThrow(CasConflictError);

    // inner_posttrain without approvalRef must fail
    expect(() =>
      store.proposeCandidate({
        domainId,
        assetType: "proxy_route",
        assetId: "route-1",
        content: "lora-v2",
        expectedPrevSha256: "",
        flywheelSource: "inner_posttrain",
        evalRunId: "eval-pt",
        diffSummary: "missing approval",
        createdBy: "posttrain",
      }),
    ).toThrow(CasPolicyError);

    // v2 promote & instant rollback to v1
    const v2 = store.proposeCandidate({
      domainId,
      assetType: "memory_prompt",
      assetId: "audit-l3-rules",
      content: "v2: 生鲜签收24h内质量问题需附冷链破损照片",
      expectedPrevSha256: activeV1.contentSha256,
      flywheelSource: "outer_harness",
      evalRunId: "eval-2",
      diffSummary: "tighten fresh produce rule",
      createdBy: "harness",
    });
    store.resolveCandidate({
      domainId,
      assetType: "memory_prompt",
      assetId: "audit-l3-rules",
      version: v2.version,
      evalPassed: true,
      evalRunId: "eval-2",
      actor: "harness",
    });
    expect(store.getActive({ domainId, assetType: "memory_prompt", assetId: "audit-l3-rules" })?.version).toBe(2);

    const rb = store.rollback({
      domainId,
      assetType: "memory_prompt",
      assetId: "audit-l3-rules",
      actor: "oncall",
      reason: "negative feedback spike +4%",
    });
    expect(rb.rolledBackFrom.version).toBe(2);
    expect(rb.restoredActive.version).toBe(1);
    expect(store.getActive({ domainId, assetType: "memory_prompt", assetId: "audit-l3-rules" })?.version).toBe(1);
    expect(sink.getRows("cas_asset_versions").length).toBeGreaterThanOrEqual(6);
  });

  it("applies delta mental page patches cleanly and refuses blocked/oversized candidates (candidate_rejected)", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const piiDefense = new PiiDefenseEngine({ registry });
    const refresher = new MentalPageRefresher({ piiDefense, maxChars: 2_000 });
    const domainId = parseDomainId("ecommerce");

    const base = createInitialMentalPage({
      pageId: "l3-audit-pitfalls",
      domainId,
      layer: "L3",
      title: "审核单据避坑清单",
      sections: [
        { id: "invoice", title: "专票审核", items: ["专票抬头必须与入驻主体一致"] },
      ],
    });

    // No new facts -> preserved untouched
    const noNew = refresher.refresh({ baseline: base, mode: "delta", newFactsCount: 0, deltaOps: [] });
    expect(noNew.outcome).toBe("content_preserved_no_new_facts");

    // Delta append with redactable PII -> PII scrubbed cleanly before persisting
    const written = refresher.refresh({
      baseline: base,
      mode: "delta",
      newFactsCount: 1,
      deltaOps: [
        { kind: "append_item", sectionId: "invoice", item: "子公司抬头须附授权函（参考反馈联系13800138000）" },
      ],
    });
    expect(written.outcome).toBe("content_written");
    if (written.outcome === "content_written") {
      expect(written.renderedMarkdown).toContain("[REDACTED:cn_mobile]");
      expect(written.renderedMarkdown).not.toContain("13800138000");
      expect(written.document.version).toBe(2);
    }

    // Delta containing payment secret (action=block) -> candidate_rejected, baseline preserved!
    const rejected = refresher.refresh({
      baseline: base,
      mode: "delta",
      newFactsCount: 1,
      deltaOps: [
        { kind: "append_item", sectionId: "invoice", item: "测试密钥 mch_key=AbCdEfGh1234567890xy" },
      ],
    });
    expect(rejected.outcome).toBe("refresh_failed_candidate_rejected");
    if (rejected.outcome === "refresh_failed_candidate_rejected") {
      expect(rejected.failureReason).toBe("candidate_rejected");
      expect(rejected.preservedDocument.contentSha256).toBe(base.contentSha256);
    }
  });

  it("debounces outer flywheel triggers (2x error / compaction / hard negative / /refine) and gates CAS promotion via Eval Gate", async () => {
    const tracker = new OuterFlywheelTriggerTracker({ errorThreshold: 2, cooldownMs: 10_000 });
    const domainId = parseDomainId("engineering");

    // 1st tool error does NOT fire; 2nd fires
    const e1 = tracker.evaluateSignal({
      kind: "tool_or_rule_error",
      domainId,
      sessionId: "s1",
      errorSignature: "auth-v1-broken",
      nowMs: 1_000,
    });
    expect(e1.shouldFire).toBe(false);
    const e2 = tracker.evaluateSignal({
      kind: "tool_or_rule_error",
      domainId,
      sessionId: "s1",
      errorSignature: "auth-v1-broken",
      nowMs: 2_000,
    });
    expect(e2.shouldFire).toBe(true);

    // Immediate compaction inside cooldown is debounced, manual /refine bypasses cooldown
    const c1 = tracker.evaluateSignal({ kind: "compaction", domainId, sessionId: "s1", nowMs: 3_000 });
    expect(c1.shouldFire).toBe(false);
    const m1 = tracker.evaluateSignal({ kind: "manual_refine", domainId, sessionId: "s1", nowMs: 3_500 });
    expect(m1.shouldFire).toBe(true);

    // Unverified negative feedback is ignored (anti-collapse)
    const u1 = tracker.evaluateSignal({
      kind: "external_negative_feedback",
      domainId,
      sessionId: "s2",
      signalId: "self_llm_score",
      rewardScore: -1.0,
      hardVerified: false,
      nowMs: 20_000,
    });
    expect(u1.shouldFire).toBe(false);

    // End-to-end OuterFlywheelOrchestrator: gate pass promotes, gate fail rejects
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const piiDefense = new PiiDefenseEngine({ registry });
    const ledger = new AtifLedgerWriter(new MemoryAtifSink());
    const casStore = new CasAssetStore({ ledger });

    const mockProvider = createDecisionProvider(
      "local-hs-decide",
      { endpoint: "http://127.0.0.1:8000", apiKey: "", model: "hs-decide-1-flash", timeoutMs: 1_000 },
      {
        fetcher: vi.fn(async () =>
          new Response(
            JSON.stringify({
              answers: { memory_change: { type: "choice", choice: "new_rule", confidence: 0.96 } },
            }),
            { status: 200 },
          ),
        ),
      },
    );

    const basePage = createInitialMentalPage({
      pageId: "eng-l3-redlines",
      domainId,
      layer: "L3",
      title: "研发编码红线",
      sections: [{ id: "auth", title: "鉴权兼容", items: ["修改 auth-v1 前需跑 CodeGraph 影响分析"] }],
    });

    // Case A: Eval Gate fails -> candidate rejected, active remains null
    const failingOrch = new OuterFlywheelOrchestrator({
      casStore,
      piiDefense,
      decisionProvider: mockProvider,
      ledger,
      evalGate: {
        evaluateCandidate: async () => ({
          evalRunId: "eval-fail-1",
          passed: false,
          passRate: 0.72,
          securityLeakRate: 0,
          summary: "temporal_validity regression",
        }),
      },
    });

    const failRes = await failingOrch.runRefinementCycle({
      domainId,
      triggerReason: "repeated_error:auth-v1-broken",
      hardVerifiedSignal: true,
      evidenceSummary: "CI 报错：直接删除旧路由导致移动端 404",
      baselinePage: basePage,
      refreshMode: "delta",
      deltaOps: [{ kind: "append_item", sectionId: "auth", item: "严禁直接删除 /api/v1/auth 兼容路由" }],
    });
    expect(failRes.outcome).toBe("rejected_by_eval_gate");
    expect(casStore.getActive({ domainId, assetType: "delta_page", assetId: "eng-l3-redlines" })).toBeNull();

    // Case B: Eval Gate passes -> atomic CAS promoted to active
    const passingOrch = new OuterFlywheelOrchestrator({
      casStore,
      piiDefense,
      decisionProvider: mockProvider,
      ledger,
      evalGate: {
        evaluateCandidate: async () => ({
          evalRunId: "eval-pass-2",
          passed: true,
          passRate: 1.0,
          securityLeakRate: 0,
          summary: "all 5 categories passed",
        }),
      },
    });

    const passRes = await passingOrch.runRefinementCycle({
      domainId,
      triggerReason: "repeated_error:auth-v1-broken",
      hardVerifiedSignal: true,
      evidenceSummary: "CI 报错：直接删除旧路由导致移动端 404",
      baselinePage: basePage,
      refreshMode: "delta",
      deltaOps: [{ kind: "append_item", sectionId: "auth", item: "严禁直接删除 /api/v1/auth 兼容路由" }],
    });
    expect(passRes.outcome).toBe("promoted");
    expect(casStore.getActive({ domainId, assetType: "delta_page", assetId: "eng-l3-redlines" })?.status).toBe("active");
  });

  it("enforces 4-level ACL, as_of filtering, token budgets in L0-L3 memory store and CAS Skill registry", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const guard = new DomainIsolationGuard(registry);
    const piiDefense = new PiiDefenseEngine({ registry });
    const memStore = new HierarchicalMemoryStore({ piiDefense, isolationGuard: guard });

    const ecom = parseDomainId("ecommerce");
    const eng = parseDomainId("engineering");

    // Store L3 restricted rule (only document_auditor), L2 private buyer note (scrubs mobile), and future L2 note
    memStore.put({
      domainId: ecom,
      layer: "L3",
      slotTag: "L3_active_audit_rules",
      title: "生鲜审单条款",
      content: "生鲜不支持7天无理由退货",
      visibility: "restricted",
      allowedRoles: ["document_auditor"],
      createdAtIso: "2026-11-01T00:00:00.000Z",
    });
    memStore.put({
      domainId: ecom,
      layer: "L2",
      slotTag: "L2_buyer_profile",
      title: "买家偏好",
      content: "偏好修身M码，联系13800138000",
      visibility: "private",
      ownerUserId: "u-1",
      ownerAgentId: "guide-1",
      createdAtIso: "2026-11-05T00:00:00.000Z",
    });
    memStore.put({
      domainId: ecom,
      layer: "L2",
      slotTag: "L2_audit_pitfalls",
      title: "未来避坑",
      content: "2026-12 新增条款",
      visibility: "team",
      ownerTeamId: "ops-team",
      createdAtIso: "2026-12-01T00:00:00.000Z",
    });

    // Auditor at 2026-11-15 sees L3 restricted rule, does NOT see future 12-01 record or u-1 private note
    const auditorCtx = memStore.assembleForLoadout({
      principal: { domainId: ecom, teamId: "ops-team", userId: "u-2", agentId: "aud-1", roleId: "document_auditor" },
      injectLayers: ["L3_active_audit_rules", "L2_audit_pitfalls", "L2_buyer_profile"],
      tokenBudget: 1800,
      asOfIso: "2026-11-15T00:00:00.000Z",
    });
    expect(auditorCtx.selectedItems.map((i) => i.title)).toEqual(["生鲜审单条款"]);

    // Guide (u-1) sees own redacted private profile, NOT auditor-restricted L3 rule
    const guideCtx = memStore.assembleForLoadout({
      principal: { domainId: ecom, teamId: "ops-team", userId: "u-1", agentId: "guide-1", roleId: "shopping_guide" },
      injectLayers: ["L2_buyer_profile", "L3_active_audit_rules"],
      tokenBudget: 1800,
      asOfIso: "2026-11-15T00:00:00.000Z",
    });
    expect(guideCtx.selectedItems).toHaveLength(1);
    expect(guideCtx.promptBlock).toContain("[REDACTED:cn_mobile]");
    expect(guideCtx.promptBlock).not.toContain("13800138000");

    // Engineering cannot read ecommerce private records even with cross-domain read ACL
    const engCross = memStore.assembleForLoadout({
      principal: { domainId: eng, teamId: "dev", userId: "u-dev", agentId: "builder-1", roleId: "builder" },
      injectLayers: ["L2_buyer_profile"],
      tokenBudget: 1000,
      asOfIso: "2026-11-15T00:00:00.000Z",
      includeCrossDomains: [ecom],
    });
    expect(engCross.selectedItems).toHaveLength(0);

    // CAS Skill Registry
    const casStore = new CasAssetStore();
    const skillReg = new SkillRegistry({ casStore, piiDefense });
    const published = skillReg.publishSkill({
      spec: {
        skillId: "sk-auth-check",
        domainId: eng,
        name: "Auth Compatibility Guard",
        triggerBoundary: "Before editing auth middleware",
        instructionsMarkdown: "Run CodeGraph impact analysis first.",
        allowedRoles: ["builder", "reviewer"],
      },
      expectedPrevSha256: "",
      evalRunId: "eval-sk-1",
      evalPassed: true,
      actor: "harness",
      diffSummary: "seed skill",
    });
    expect(published.status).toBe("active");
    expect(skillReg.listActiveSkills(eng, "builder")).toHaveLength(1);
    expect(skillReg.listActiveSkills(eng, "scout")).toHaveLength(0);
  });

  it("distills L0 turns into L1 atomic facts and auto-drafted delta_ops with PII scrubbing", async () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const piiDefense = new PiiDefenseEngine({ registry });
    const domainId = parseDomainId("ecommerce");

    const mockFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  l1_atomic_facts: [
                    {
                      title: "子公司专票授权函要求",
                      content: "子公司抬头专票须附有效期盖章授权函（反馈来源手机13800138000）",
                      slot_tag: "L1_atomic_fact",
                    },
                  ],
                  delta_ops: [
                    {
                      kind: "append_item",
                      sectionId: "rules",
                      item: "企业专票子公司抬头缺少授权函一律转 manual_review",
                    },
                  ],
                  candidate_facts: [
                    { relation: "GOVERNED_BY_RULE", fact: "子公司专票需附盖章授权函" },
                    { relation: "UNDECLARED_REL", fact: "should be filtered out" },
                  ],
                  evidence_summary: "人工复核驳回自动放行：子公司专票缺少授权函需转人工",
                }),
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const distiller = new LlmMemoryDistiller({
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKey: "test-key",
      model: "qwen-plus",
      piiDefense,
      fetcher: mockFetch,
    });

    const page = createInitialMentalPage({
      pageId: "ecom-l3-rules",
      domainId,
      layer: "L3",
      title: "审核规则",
      sections: [{ id: "rules", title: "Active Rules", items: ["生鲜不支持7天无理由"] }],
    });

    const bundle = await distiller.distill({
      domainId,
      recentL0Turns: ["User: 子公司专票审单\nAssistant: auto_approve"],
      hardFeedbackNotes: ["人工驳回：缺少授权函"],
      baselinePage: page,
      allowedRelations: registry.require("ecommerce").manifest.ontology.relations,
    });

    expect(bundle.l1AtomicFacts).toHaveLength(1);
    expect(bundle.l1AtomicFacts[0]?.content).toContain("[REDACTED:cn_mobile]");
    expect(bundle.l1AtomicFacts[0]?.content).not.toContain("13800138000");
    expect(bundle.deltaOps).toHaveLength(1);
    expect(bundle.candidateFacts).toEqual([
      { relation: "GOVERNED_BY_RULE", fact: "子公司专票需附盖章授权函" },
    ]);
  });

  it("persists and hydrates CAS assets & L0-L3 memory across stateless replicas via RedisSharedStateStore RESP2 protocol", async () => {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const windows = new Map<string, number[]>();
    const pubsub = new Map<string, Set<net.Socket>>();

    const encodeBulk = (val: string | null): string =>
      val === null ? "$-1\r\n" : `$${Buffer.byteLength(val, "utf8")}\r\n${val}\r\n`;

    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length > 0) {
          const headEnd = buf.indexOf("\r\n", 0, "ascii");
          if (headEnd === -1) break;
          const head = buf.subarray(0, headEnd).toString("ascii");
          if (!head.startsWith("*")) break;
          const argc = Number(head.slice(1));
          const args: string[] = [];
          let pos = headEnd + 2;
          let complete = true;
          for (let i = 0; i < argc; i += 1) {
            const lenEnd = buf.indexOf("\r\n", pos, "ascii");
            if (lenEnd === -1) {
              complete = false;
              break;
            }
            const byteLen = Number(buf.subarray(pos + 1, lenEnd).toString("ascii"));
            const valStart = lenEnd + 2;
            const valEnd = valStart + byteLen;
            if (buf.length < valEnd + 2) {
              complete = false;
              break;
            }
            args.push(buf.subarray(valStart, valEnd).toString("utf8"));
            pos = valEnd + 2;
          }
          if (!complete) break;
          buf = buf.subarray(pos);

          const cmd = (args[0] ?? "").toUpperCase();
          if (cmd === "PING") {
            socket.write("+PONG\r\n");
          } else if (cmd === "SET") {
            const [, k, v, ...rest] = args;
            const hasNx = rest.some((r) => r.toUpperCase() === "NX");
            if (hasNx && kv.has(k!)) {
              socket.write("$-1\r\n");
            } else {
              kv.set(k!, v!);
              socket.write("+OK\r\n");
            }
          } else if (cmd === "GET") {
            socket.write(encodeBulk(kv.get(args[1]!) ?? null));
          } else if (cmd === "DEL") {
            const deleted = kv.delete(args[1]!) ? 1 : 0;
            socket.write(`:${deleted}\r\n`);
          } else if (cmd === "HSET") {
            const [, hk, f, v] = args;
            let h = hashes.get(hk!);
            if (!h) {
              h = new Map<string, string>();
              hashes.set(hk!, h);
            }
            h.set(f!, v!);
            socket.write(":1\r\n");
          } else if (cmd === "HGET") {
            socket.write(encodeBulk(hashes.get(args[1]!)?.get(args[2]!) ?? null));
          } else if (cmd === "HGETALL") {
            const entries = [...(hashes.get(args[1]!)?.entries() ?? [])];
            let out = `*${entries.length * 2}\r\n`;
            for (const [k, v] of entries) {
              out += encodeBulk(k) + encodeBulk(v);
            }
            socket.write(out);
          } else if (cmd === "EVAL") {
            const script = args[1] ?? "";
            if (script.includes("ZREMRANGEBYSCORE")) {
              const key = args[3]!;
              const cutoff = Number(args[4]);
              const limit = Number(args[5]);
              const nowMs = Number(args[6]);
              const arr = (windows.get(key) ?? []).filter((t) => t > cutoff);
              if (arr.length >= limit) {
                windows.set(key, arr);
                socket.write(`*3\r\n:0\r\n:${arr.length}\r\n${encodeBulk(String(arr[0] ?? nowMs))}`);
              } else {
                arr.push(nowMs);
                windows.set(key, arr);
                socket.write(`*3\r\n:1\r\n:${arr.length}\r\n${encodeBulk(String(nowMs))}`);
              }
            } else {
              const key = args[3]!;
              const token = args[4]!;
              if (kv.get(key) === token) {
                kv.delete(key);
                socket.write(":1\r\n");
              } else {
                socket.write(":0\r\n");
              }
            }
          } else if (cmd === "SUBSCRIBE") {
            const ch = args[1]!;
            let set = pubsub.get(ch);
            if (!set) {
              set = new Set();
              pubsub.set(ch, set);
            }
            set.add(socket);
            socket.write(`*3\r\n${encodeBulk("subscribe")}${encodeBulk(ch)}:${set.size}\r\n`);
          } else if (cmd === "UNSUBSCRIBE") {
            const ch = args[1]!;
            pubsub.get(ch)?.delete(socket);
            socket.write(`*3\r\n${encodeBulk("unsubscribe")}${encodeBulk(ch)}:0\r\n`);
          } else if (cmd === "PUBLISH") {
            const ch = args[1]!;
            const msg = args[2]!;
            const subs = [...(pubsub.get(ch) ?? [])];
            for (const subSock of subs) {
              if (!subSock.destroyed) {
                subSock.write(`*3\r\n${encodeBulk("message")}${encodeBulk(ch)}${encodeBulk(msg)}`);
              }
            }
            socket.write(`:${subs.length}\r\n`);
          } else {
            socket.write("+OK\r\n");
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const redisStore = new RedisSharedStateStore({ url: `redis://127.0.0.1:${port}`, keyPrefix: "mf-test" });

    try {
      expect(await redisStore.ping()).toBe(true);

      // Distributed lock contention + atomic release
      const lock1 = await redisStore.acquireLock("page-1", 5_000);
      expect(lock1).toBeTruthy();
      expect(await redisStore.acquireLock("page-1", 5_000)).toBeNull();
      expect(await redisStore.releaseLock("page-1", lock1!)).toBe(true);
      expect(await redisStore.acquireLock("page-1", 5_000)).toBeTruthy();

      // Distributed sliding window check over RESP2 EVAL
      const w1 = await redisStore.checkSlidingWindow({ key: "t1", windowMs: 60_000, limit: 2, nowMs: 10_000 });
      const w2 = await redisStore.checkSlidingWindow({ key: "t1", windowMs: 60_000, limit: 2, nowMs: 10_500 });
      const w3 = await redisStore.checkSlidingWindow({ key: "t1", windowMs: 60_000, limit: 2, nowMs: 11_000 });
      expect(w1.allowed).toBe(true);
      expect(w2.allowed).toBe(true);
      expect(w3.allowed).toBe(false);

      // Stateless Replica #1 writes CAS + L2 memory (with multi-byte UTF-8 Chinese characters!)
      const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
      const piiDefense = new PiiDefenseEngine({ registry });
      const cas1 = new CasAssetStore({ stateStore: redisStore });
      const mem1 = new HierarchicalMemoryStore({ piiDefense, stateStore: redisStore });
      const ecom = parseDomainId("ecommerce");

      const c1 = cas1.proposeCandidate({
        domainId: ecom,
        assetType: "delta_page",
        assetId: "ha-page-1",
        content: "多副本共享规则内容：生鲜冷链破损24小时理赔",
        expectedPrevSha256: "",
        flywheelSource: "outer_harness",
        evalRunId: "eval-ha-1",
        diffSummary: "replica1 write",
        createdBy: "replica-1",
      });
      cas1.resolveCandidate({
        domainId: ecom,
        assetType: "delta_page",
        assetId: "ha-page-1",
        version: c1.version,
        evalPassed: true,
        evalRunId: "eval-ha-1",
        actor: "replica-1",
      });
      mem1.put({
        domainId: ecom,
        layer: "L2",
        slotTag: "L2_audit_pitfalls",
        title: "跨副本记忆校验",
        content: "买家手机 13800138000 已脱敏后写入共享状态",
        visibility: "team",
      });
      await Promise.all([cas1.flushSharedWrites(), mem1.flushSharedWrites()]);

      // Cold-start Replica #2 (ZERO local JSON files) hydrates directly from RedisSharedStateStore!
      const cas2 = new CasAssetStore({ stateStore: redisStore });
      const mem2 = new HierarchicalMemoryStore({ piiDefense, stateStore: redisStore });
      expect(await cas2.hydrateFromSharedStore()).toBe(1);
      expect(await mem2.hydrateFromSharedStore()).toBe(1);

      const activeOnR2 = cas2.getActive({ domainId: ecom, assetType: "delta_page", assetId: "ha-page-1" });
      expect(activeOnR2?.content).toContain("生鲜冷链破损24小时理赔");
      const memListR2 = mem2.listByDomain(ecom);
      expect(memListR2).toHaveLength(1);
      expect(memListR2[0]?.contentRedacted).toContain("[REDACTED:cn_mobile]");

      // Also verify wire-level RESP2 Pub/Sub across dedicated subscriber socket
      const receivedPubSub: string[] = [];
      const unsub = await redisStore.subscribe("panel:events", (msg) => {
        receivedPubSub.push(msg);
      });
      const fanoutCount = await redisStore.publish("panel:events", '{"type":"circuit_breaker","slot":"s1"}');
      expect(fanoutCount).toBe(1);
      await new Promise((r) => setTimeout(r, 40));
      expect(receivedPubSub).toEqual(['{"type":"circuit_breaker","slot":"s1"}']);
      await unsub();

      // Also verify InMemorySharedStateStore contract parity
      const memState = new InMemorySharedStateStore("mf-mem");
      expect(await memState.ping()).toBe(true);
      await memState.set("k", "v", 1_000);
      expect(await memState.get("k")).toBe("v");
    } finally {
      await redisStore.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
