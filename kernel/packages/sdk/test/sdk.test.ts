import { describe, expect, it, vi } from "vitest";
import { MemForgeApiError, MemForgeClient } from "../src/index.js";

describe("@memforge/sdk — Zero-Dependency TypeScript Business Client", () => {
  it("forwards domain headers, rewards, async job polling, hygiene, and OpenAI fetch wrapping", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
    let pollCount = 0;

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headersObj: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headersObj[k.toLowerCase()] = v;
        });
      } else if (init?.headers && typeof init.headers === "object") {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersObj[k.toLowerCase()] = v;
        }
      }
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method ?? "GET", headers: headersObj, body: parsedBody });

      if (url.endsWith("/chat/completions")) {
        return new Response(JSON.stringify({ id: "cmpl-sdk-1", choices: [] }), {
          status: 200,
          headers: { "x-memforge-trace-id": "tr-sdk-1", "x-memforge-route-mode": "lora_canary" },
        });
      }
      if (url.endsWith("/rewards")) {
        return new Response(JSON.stringify({ recorded: true }), { status: 200 });
      }
      if (url.endsWith("/refine")) {
        return new Response(JSON.stringify({ job_id: "job-sdk-1", status: "queued" }), { status: 202 });
      }
      if (url.endsWith("/v1/jobs/job-sdk-1")) {
        pollCount += 1;
        return new Response(
          JSON.stringify({ job_id: "job-sdk-1", status: pollCount >= 2 ? "succeeded" : "running" }),
          { status: 200 },
        );
      }
      if (url.endsWith("/hygiene")) {
        return new Response(JSON.stringify({ dry_run: true, stale_candidates: [], conflict_proposals: [] }), {
          status: 200,
        });
      }
      if (url.endsWith("/api/panel/domains/reload")) {
        return new Response(JSON.stringify({ status: "reloaded", generation: 3 }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    });

    const sdk = new MemForgeClient({
      proxyUrl: "http://127.0.0.1:8787",
      ontologyRsiUrl: "http://127.0.0.1:8790",
      apiKey: "mf_sdk_key",
      adminToken: "mf_adm_tok",
      defaultDomainId: "sre",
      defaultRoleId: "oncall_responder",
      defaultScenarioId: "incident_triage",
      fetcher: mockFetch,
    });

    // 1. Direct chatCompletions + trace/route metadata extraction
    const chat = await sdk.chatCompletions({ model: "qwen-plus", messages: [{ role: "user", content: "hi" }] });
    expect(chat.traceId).toBe("tr-sdk-1");
    expect(chat.routeMode).toBe("lora_canary");

    // 2. 1-line hard reward feedback
    const rew = await sdk.reportReward({ signalId: "mttr_recovery_verified", rewardScore: 1.0, traceId: chat.traceId });
    expect(rew.recorded).toBe(true);

    // 3. Async refine + waitForJob polling until terminal status
    const enq = await sdk.triggerRefine({ evidenceSummary: "verified runbook step" });
    const done = await sdk.waitForJob(String(enq.job_id), { pollIntervalMs: 20 });
    expect(done.status).toBe("succeeded");
    expect(pollCount).toBe(2);

    // 4. Ontology hygiene dry-run + admin hot-reload
    const hyg = await sdk.runHygiene({ dryRun: true, staleDays: 60 });
    expect(hyg.dry_run).toBe(true);
    const rel = await sdk.reloadDomains();
    expect(rel.generation).toBe(3);

    // 5. OpenAI SDK drop-in fetch wrapper rewrites /v1/chat/completions -> /v1/domains/sre/chat/completions
    const wrappedFetch = sdk.createOpenAIFetchWrapper({ sessionId: "sess-wrap-1" });
    const wr = await wrappedFetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "check" }] }),
    });
    expect(wr.status).toBe(200);
    const wrappedCall = calls.at(-1)!;
    expect(wrappedCall.url).toBe("http://127.0.0.1:8787/v1/domains/sre/chat/completions");
    expect(wrappedCall.headers["x-memforge-api-key"]).toBe("mf_sdk_key");
    expect(wrappedCall.headers["x-memforge-session-id"]).toBe("sess-wrap-1");

    // 6. Error propagation throws typed MemForgeApiError
    await expect(sdk.listDomains()).rejects.toBeInstanceOf(MemForgeApiError);
  });
});
