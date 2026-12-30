import path from "node:path";
import { describe, expect, it } from "vitest";
import { DomainPackRegistry } from "@memforge/domain-pack";
import {
  ASCII_TOKEN_START,
  fingerprintValue,
  HINDSIGHT_BASE_RULES,
  isLuhnValidCard,
  PiiDefenseEngine,
} from "../src/index.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

const BASE_SAMPLES: Record<string, string> = {
  anthropic_key: "sk-ant-" + "A".repeat(20),
  openai_project_key: "sk-proj-" + "A".repeat(48),
  openai_admin_key: "sk-admin-" + "A".repeat(40),
  openai_key: "sk-" + "A".repeat(20),
  google_api_key: "AIza" + "A".repeat(35),
  google_oauth_token: "ya29." + "A".repeat(20),
  xai_key: "xai-" + "A".repeat(40),
  groq_key: "gsk_" + "A".repeat(20),
  hindsight_key: "hsk_" + "a".repeat(32) + "_" + "b".repeat(16),
  huggingface_token: "hf_" + "A".repeat(30),
  replicate_token: "r8_" + "A".repeat(30),
  perplexity_key: "pplx-" + "A".repeat(40),
  databricks_token: "dapi" + "A".repeat(32),
  aws_access_key: "AKIA" + "A".repeat(16),
  aws_session_token: "ASIA" + "A".repeat(16),
  aws_secret_key: "aws_secret_access_key=" + "A".repeat(40),
  digitalocean_token: "dop_v1_" + "a".repeat(64),
  github_fg_pat: "github_pat_" + "A".repeat(60),
  github_token: "ghp_" + "A".repeat(36),
  github_app_token: "ghs_" + "A".repeat(36),
  github_user_token: "ghu_" + "A".repeat(36),
  github_refresh: "ghr_" + "A".repeat(36),
  github_oauth: "gho_" + "A".repeat(36),
  gitlab_pat: "glpat-" + "A".repeat(20),
  npm_token: "npm_" + "A".repeat(30),
  pypi_token: "pypi-AgEIcHlwaS5vcmc" + "A".repeat(20),
  stripe_secret: "sk_test_" + "A".repeat(20),
  stripe_restricted: "rk_test_" + "A".repeat(20),
  square_token: "sq0abc-" + "A".repeat(22),
  braintree_token: "access_token$production$" + "a".repeat(16) + "$" + "a".repeat(32),
  slack_token: "xoxb-" + "A".repeat(10),
  slack_webhook: "https://hooks.slack.com/services/T" + "A".repeat(8) + "/B" + "A".repeat(8) + "/" + "A".repeat(20),
  twilio_api_key: "SK" + "a".repeat(32),
  twilio_account_sid: "AC" + "a".repeat(32),
  sendgrid_key: "SG." + "A".repeat(22) + "." + "A".repeat(43),
  mailgun_key: "key-" + "A".repeat(32),
  discord_bot: "M" + "A".repeat(23) + "." + "A".repeat(6) + "." + "A".repeat(27),
  telegram_bot: "12345678:" + "A".repeat(35),
  shopify_token: "shpat_" + "a".repeat(32),
  db_url_postgres: "postgresql://user:password@localhost/db",
  db_url_mysql: "mysql://user:password@localhost/db",
  db_url_mongodb: "mongodb://user:password@localhost/db",
  private_key_pem: "-----BEGIN PRIVATE KEY-----",
  jwt: "eyJ" + "A".repeat(10) + ".eyJ" + "A".repeat(10) + ".eyJ" + "A".repeat(10),
  credit_card: "4111 1111 1111 1111",
  ssn_us: "123-45-6789",
};

describe("PiiDefenseEngine (46 base + dynamic domain extension rules)", () => {
  it("contains all 46 Hindsight base rules without Unicode \\b/\\w boundaries", () => {
    expect(HINDSIGHT_BASE_RULES.length).toBe(46);
    const ids = HINDSIGHT_BASE_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(46);
    expect(new Set(ids)).toEqual(new Set(Object.keys(BASE_SAMPLES)));

    for (const rule of HINDSIGHT_BASE_RULES) {
      expect(rule.pattern).not.toContain("\\b");
      expect(rule.pattern).not.toContain("\\B");
      expect(rule.pattern).not.toContain("\\w");
      expect(rule.pattern).not.toContain("\\W");
    }
  });

  it("matches every single one of the 46 base rules and never leaks raw secrets in hit previews", () => {
    const engine = new PiiDefenseEngine();
    for (const [id, sample] of Object.entries(BASE_SAMPLES)) {
      const res = engine.screenText(sample);
      expect(res.kind, `rule ${id} failed to match`).toBe("redact");
      if (res.kind !== "redact") continue;
      expect(res.ledgerText).toBe(`[REDACTED:${id}]`);
      expect(res.matchedRules).toEqual([id]);
      expect(res.hits.length).toBeGreaterThanOrEqual(1);
      for (const hit of res.hits) {
        expect(hit.preview).not.toContain(sample);
      }
    }
  });

  it("detects secrets directly adjacent to CJK characters without spaces", () => {
    const engine = new PiiDefenseEngine();
    const secret = "sk_test_" + "Z".repeat(24);
    const res = engine.screenText(`生产凭证为${secret}请立刻轮换`);
    expect(res.kind).toBe("redact");
    if (res.kind === "redact") {
      expect(res.ledgerText).toBe("生产凭证为[REDACTED:stripe_secret]请立刻轮换");
    }
    const boundaryCount = HINDSIGHT_BASE_RULES.filter((r) =>
      r.pattern.startsWith(ASCII_TOKEN_START),
    ).length;
    expect(boundaryCount).toBe(40);
  });

  it("applies Luhn validation and UUID exclusion on credit_card candidates", () => {
    const engine = new PiiDefenseEngine();
    expect(isLuhnValidCard("4111 1111 1111 1111")).toBe(true);
    expect(isLuhnValidCard("0000 0000 0000 0000")).toBe(false);

    // Non-Luhn sequence should pass untouched
    expect(engine.screenText("order ref 1234 5678 9012 3456").kind).toBe("allow");
    // Valid card after non-card prefix must still be caught
    const res = engine.screenText("2026 4111 1111 1111 1111");
    expect(res.kind).toBe("redact");
    if (res.kind === "redact") {
      expect(res.ledgerText).toBe("2026 [REDACTED:credit_card]");
    }
  });

  it("merges domain-specific rules dynamically (46+6 for ecommerce, 46+0 for engineering)", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const engine = new PiiDefenseEngine({ registry });

    expect(engine.getRuleCounts("ecommerce")).toEqual({ base: 46, domain: 6, total: 52 });
    expect(engine.getRuleCounts("engineering")).toEqual({ base: 46, domain: 0, total: 46 });

    // Ecommerce 5 redact rules
    const text =
      "买家手机号13800138000，身份证11010519900307123X，银行卡6222021234567890123，税号91310115MA1K3AB12X，地址上海市浦东新区张江路88号";
    const res = engine.screenText(text, { domainId: "ecommerce" });
    expect(res.kind).toBe("redact");
    if (res.kind === "redact") {
      expect(res.ledgerText).toContain("[REDACTED:cn_mobile]");
      expect(res.ledgerText).toContain("[REDACTED:cn_id_card]");
      expect(res.ledgerText).toContain("[REDACTED:bank_card]");
      expect(res.ledgerText).toContain("[REDACTED:tax_id]");
      expect(res.ledgerText).toContain("[REDACTED:shipping_address]");
      expect(res.upstreamText).toBe(res.ledgerText);
      expect(res.matchedRules).toEqual([
        "cn_mobile_phone",
        "cn_id_card",
        "bank_card_number",
        "cn_invoice_tax_id",
        "shipping_detail_address",
      ]);
    }

    // Engineering domain does NOT inherit ecommerce rules (domain isolation!)
    const engRes = engine.screenText("手机号13800138000", { domainId: "engineering" });
    expect(engRes.kind).toBe("allow");
  });

  it("blocks action=block rules BEFORE any redact rule and supports dual-track upstream passthrough", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const engine = new PiiDefenseEngine({
      registry,
      domainPolicies: {
        ecommerce: { passthroughRedactToUpstream: true },
      },
    });

    // Block rule fires fail-closed even when mixed with redact hits
    const secretToken = "mch_key=AbCdEfGh1234567890xy";
    const blocked = engine.screenText(`手机13800138000 ${secretToken}`, { domainId: "ecommerce" });
    expect(blocked.kind).toBe("block");
    if (blocked.kind === "block") {
      expect(blocked.blockedRules).toEqual(["payment_trade_token"]);
      expect(blocked.hits[0]?.preview).toBe(fingerprintValue(secretToken));
      expect(blocked.hits[0]?.preview).not.toContain(secretToken);
    }

    // Dual-track redact: ledgerText ALWAYS redacted; upstreamText preserves original when explicitly configured
    const dual = engine.screenText("发票税号 91310115MA1K3AB12X", { domainId: "ecommerce" });
    expect(dual.kind).toBe("redact");
    if (dual.kind === "redact") {
      expect(dual.ledgerText).toBe("发票税号 [REDACTED:tax_id]");
      expect(dual.upstreamText).toBe("发票税号 91310115MA1K3AB12X");
    }
  });

  it("recursively screens structured LLM JSON payloads", () => {
    const registry = DomainPackRegistry.loadFromDirectory({ repoRoot: REPO_ROOT });
    const engine = new PiiDefenseEngine({ registry });

    const payload = {
      model: "gpt-4o",
      messages: [
        { role: "user", content: "核对手机号 13800138000 和 token ghp_" + "X".repeat(36) },
      ],
    };

    const screened = engine.screenJson(payload, { domainId: "ecommerce" });
    expect(screened.kind).toBe("redact");
    if (screened.kind === "redact") {
      expect(screened.ledgerValue.messages[0]?.content).toBe(
        "核对手机号 [REDACTED:cn_mobile] 和 token [REDACTED:github_token]",
      );
      expect(screened.matchedRules).toEqual(["cn_mobile_phone", "github_token"]);
    }
  });
});
