import { describe, expect, it, vi } from "vitest";
import { parseDomainId } from "@memforge/contracts";
import { AtifLedgerWriter, MemoryAtifSink } from "@memforge/ledger";
import {
  createDecisionProvider,
  DecisionProviderError,
  evaluateJevGate,
  listDecisionProviders,
  normalizeSystemOneEndpoint,
} from "../src/index.js";

describe("DecisionProvider & LocalHsDecideProvider (hs-decide-1-flash 0.8B)", () => {
  it("registers jev and local-hs-decide providers out of the box", () => {
    expect(listDecisionProviders()).toEqual(["jev", "local-hs-decide"]);
    expect(normalizeSystemOneEndpoint("http://127.0.0.1:8000/")).toBe(
      "http://127.0.0.1:8000/v1/systemone",
    );
    expect(normalizeSystemOneEndpoint("http://127.0.0.1:8000/v1/systemone")).toBe(
      "http://127.0.0.1:8000/v1/systemone",
    );
  });

  it("calls /v1/systemone, supports multimodal assets, and logs to decision_gate_logs", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = vi.fn(async (url, init) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: "hs-decide-1-flash",
          answers: {
            memory_change: {
              type: "choice",
              choice: "conflict",
              probabilities: { conflict: 0.94, reinforcement: 0.04, none: 0.02 },
              confidence: 0.94,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const provider = createDecisionProvider(
      "local-hs-decide",
      {
        endpoint: "http://127.0.0.1:8000",
        apiKey: "",
        model: "hs-decide-1-flash",
        timeoutMs: 2_000,
        options: { loraVersion: "ecom_jev_gate_v1@2026-11" },
      },
      { fetcher: mockFetch },
    );

    const sink = new MemoryAtifSink();
    const ledger = new AtifLedgerWriter(sink);

    const result = await evaluateJevGate({
      domainId: parseDomainId("ecommerce"),
      traceId: "tr-101",
      turnId: "turn-3",
      gateType: "jev_l3_change",
      stateRedacted: "新条款：生鲜类目签收超过24小时不支持无理由退货（原条款为48小时）",
      provider,
      ledger,
      assets: {
        "img-1": { type: "image", format: "png", data_base64: "iVBORw0KGgo=" },
      },
    });

    expect(capturedUrl).toBe("http://127.0.0.1:8000/v1/systemone");
    expect(capturedBody.model).toBe("hs-decide-1-flash");
    expect(capturedBody.assets).toBeDefined();

    expect(result.kind).toBe("immediate");
    if (result.kind === "immediate") {
      expect(result.shouldTriggerOuterFlywheel).toBe(true);
      expect(result.label).toBe("conflict");
      expect(result.confidence).toBeCloseTo(0.94);
    }

    const rows = sink.getRows("decision_gate_logs");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.provider_name).toBe("local-hs-decide");
    expect(rows[0]?.lora_version).toBe("ecom_jev_gate_v1@2026-11");
    expect(rows[0]?.chosen_label).toBe("conflict");
  });

  it("rejects untrusted non-HTTPS non-allowlisted hosts (SSRF guard) and degrades cleanly on hallucinated choices", async () => {
    const blockedProvider = createDecisionProvider("local-hs-decide", {
      endpoint: "http://169.254.169.254",
      apiKey: "",
      model: "hs-decide-1-flash",
      timeoutMs: 1_000,
    });

    await expect(
      blockedProvider.askChoices("state", [
        { id: "q1", instructions: "pick", criteria: { a: null, b: null } },
      ]),
    ).rejects.toThrow(DecisionProviderError);

    // Explicit allowlist permits internal GPU hostname
    const lanProvider = createDecisionProvider(
      "local-hs-decide",
      {
        endpoint: "http://hs-decide.gpu.internal:8000",
        apiKey: "internal-token",
        model: "hs-decide-1-flash",
        timeoutMs: 1_000,
        options: { allowedHosts: ["hs-decide.gpu.internal"] },
      },
      {
        fetcher: vi.fn(async () =>
          new Response(
            JSON.stringify({
              answers: { memory_change: { type: "choice", choice: "hallucinated_label" } },
            }),
            { status: 200 },
          ),
        ),
      },
    );

    const res = await evaluateJevGate({
      domainId: parseDomainId("engineering"),
      traceId: "tr-202",
      turnId: "turn-1",
      gateType: "jev_l3_change",
      stateRedacted: "diff",
      provider: lanProvider,
    });

    expect(res.kind).toBe("unavailable");
    expect(res.shouldTriggerOuterFlywheel).toBe(false);
  });
});
