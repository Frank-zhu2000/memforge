import type { PiiRuleAction } from "@memforge/contracts";
import { compilePortableRegex } from "./regex-compat.js";

/**
 * ASCII token boundaries — CJK-safe replacement for Unicode `\b` / `\w`.
 * Ensures secrets adjacent to Chinese/Japanese/Korean prose (e.g. `凭证为sk_test_...`)
 * are still detected reliably.
 */
export const ASCII_TOKEN_START = "(?<![A-Za-z0-9_])";
export const ASCII_TOKEN_END = "(?![A-Za-z0-9_])";

export function asciiTokenPattern(body: string): string {
  return `${ASCII_TOKEN_START}${body}${ASCII_TOKEN_END}`;
}

export interface BaseRuleSpec {
  readonly id: string;
  readonly pattern: string;
  readonly action: PiiRuleAction;
  readonly replacement: string;
  readonly requiresLuhnCheck?: boolean;
}

/**
 * Complete 46 built-in secret/PII patterns ported from Hindsight (MIT)
 * `hindsight_api/extensions/memory_defense.py`.
 *
 * Order matters: more-specific prefixes (`sk-ant-`, `sk-proj-`, `sk-admin-`)
 * MUST run before generic `sk-`.
 */
export const HINDSIGHT_BASE_RULES: readonly BaseRuleSpec[] = [
  // --- AI / LLM providers (13) ---
  { id: "anthropic_key", pattern: asciiTokenPattern("sk-ant-[A-Za-z0-9_-]{20,}"), action: "redact", replacement: "[REDACTED:anthropic_key]" },
  { id: "openai_project_key", pattern: asciiTokenPattern("sk-proj-[A-Za-z0-9_-]{48,}"), action: "redact", replacement: "[REDACTED:openai_project_key]" },
  { id: "openai_admin_key", pattern: asciiTokenPattern("sk-admin-[A-Za-z0-9_-]{40,}"), action: "redact", replacement: "[REDACTED:openai_admin_key]" },
  { id: "openai_key", pattern: asciiTokenPattern("sk-[A-Za-z0-9_-]{20,}"), action: "redact", replacement: "[REDACTED:openai_key]" },
  { id: "google_api_key", pattern: asciiTokenPattern("AIza[0-9A-Za-z_-]{35}"), action: "redact", replacement: "[REDACTED:google_api_key]" },
  { id: "google_oauth_token", pattern: asciiTokenPattern("ya29\\.[0-9A-Za-z_-]{20,}"), action: "redact", replacement: "[REDACTED:google_oauth_token]" },
  { id: "xai_key", pattern: asciiTokenPattern("xai-[A-Za-z0-9]{40,}"), action: "redact", replacement: "[REDACTED:xai_key]" },
  { id: "groq_key", pattern: asciiTokenPattern("gsk_[A-Za-z0-9]{20,}"), action: "redact", replacement: "[REDACTED:groq_key]" },
  { id: "hindsight_key", pattern: asciiTokenPattern("hsk_(?:sys_)?[0-9a-f]{32}(?:_[0-9a-f]{8,})?"), action: "redact", replacement: "[REDACTED:hindsight_key]" },
  { id: "huggingface_token", pattern: asciiTokenPattern("hf_[A-Za-z0-9]{30,}"), action: "redact", replacement: "[REDACTED:huggingface_token]" },
  { id: "replicate_token", pattern: asciiTokenPattern("r8_[A-Za-z0-9]{30,}"), action: "redact", replacement: "[REDACTED:replicate_token]" },
  { id: "perplexity_key", pattern: asciiTokenPattern("pplx-[A-Za-z0-9]{40,}"), action: "redact", replacement: "[REDACTED:perplexity_key]" },
  { id: "databricks_token", pattern: asciiTokenPattern("dapi[A-Za-z0-9]{32}"), action: "redact", replacement: "[REDACTED:databricks_token]" },

  // --- Cloud providers (4) ---
  { id: "aws_access_key", pattern: asciiTokenPattern("AKIA[0-9A-Z]{16}"), action: "redact", replacement: "[REDACTED:aws_access_key]" },
  { id: "aws_session_token", pattern: asciiTokenPattern("ASIA[0-9A-Z]{16}"), action: "redact", replacement: "[REDACTED:aws_session_token]" },
  {
    id: "aws_secret_key",
    pattern: "(?i)aws(.{0,20})?(secret|private)?[\\s_-]?access[\\s_-]?key[\\s_-]?[:=][\\s\"']*([A-Za-z0-9/+=]{40})",
    action: "redact",
    replacement: "[REDACTED:aws_secret_key]",
  },
  { id: "digitalocean_token", pattern: asciiTokenPattern("dop_v1_[a-f0-9]{64}"), action: "redact", replacement: "[REDACTED:digitalocean_token]" },

  // --- Source control & CI (9) ---
  { id: "github_fg_pat", pattern: asciiTokenPattern("github_pat_[A-Za-z0-9_]{60,}"), action: "redact", replacement: "[REDACTED:github_fg_pat]" },
  { id: "github_token", pattern: asciiTokenPattern("ghp_[A-Za-z0-9]{36}"), action: "redact", replacement: "[REDACTED:github_token]" },
  { id: "github_app_token", pattern: asciiTokenPattern("ghs_[A-Za-z0-9]{36}"), action: "redact", replacement: "[REDACTED:github_app_token]" },
  { id: "github_user_token", pattern: asciiTokenPattern("ghu_[A-Za-z0-9]{36}"), action: "redact", replacement: "[REDACTED:github_user_token]" },
  { id: "github_refresh", pattern: asciiTokenPattern("ghr_[A-Za-z0-9]{36}"), action: "redact", replacement: "[REDACTED:github_refresh]" },
  { id: "github_oauth", pattern: asciiTokenPattern("gho_[A-Za-z0-9]{36}"), action: "redact", replacement: "[REDACTED:github_oauth]" },
  { id: "gitlab_pat", pattern: asciiTokenPattern("glpat-[A-Za-z0-9_-]{20,}"), action: "redact", replacement: "[REDACTED:gitlab_pat]" },
  { id: "npm_token", pattern: asciiTokenPattern("npm_[A-Za-z0-9]{30,}"), action: "redact", replacement: "[REDACTED:npm_token]" },
  { id: "pypi_token", pattern: asciiTokenPattern("pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}"), action: "redact", replacement: "[REDACTED:pypi_token]" },

  // --- Payment processors (4) ---
  { id: "stripe_secret", pattern: asciiTokenPattern("sk_(?:live|test)_[A-Za-z0-9]{20,}"), action: "redact", replacement: "[REDACTED:stripe_secret]" },
  { id: "stripe_restricted", pattern: asciiTokenPattern("rk_(?:live|test)_[A-Za-z0-9]{20,}"), action: "redact", replacement: "[REDACTED:stripe_restricted]" },
  { id: "square_token", pattern: asciiTokenPattern("sq0[a-z]{3}-[A-Za-z0-9_-]{22,}"), action: "redact", replacement: "[REDACTED:square_token]" },
  { id: "braintree_token", pattern: asciiTokenPattern("access_token\\$production\\$[a-z0-9]{16}\\$[a-f0-9]{32}"), action: "redact", replacement: "[REDACTED:braintree_token]" },

  // --- Communication / email (8) ---
  { id: "slack_token", pattern: asciiTokenPattern("xox[abpr]-[0-9A-Za-z-]{10,}"), action: "redact", replacement: "[REDACTED:slack_token]" },
  { id: "slack_webhook", pattern: "https://hooks\\.slack\\.com/services/T[A-Za-z0-9_]{8,}/B[A-Za-z0-9_]{8,}/[A-Za-z0-9_]{20,}", action: "redact", replacement: "[REDACTED:slack_webhook]" },
  { id: "twilio_api_key", pattern: asciiTokenPattern("SK[0-9a-fA-F]{32}"), action: "redact", replacement: "[REDACTED:twilio_api_key]" },
  { id: "twilio_account_sid", pattern: asciiTokenPattern("AC[0-9a-fA-F]{32}"), action: "redact", replacement: "[REDACTED:twilio_account_sid]" },
  { id: "sendgrid_key", pattern: asciiTokenPattern("SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}"), action: "redact", replacement: "[REDACTED:sendgrid_key]" },
  { id: "mailgun_key", pattern: asciiTokenPattern("key-[A-Za-z0-9]{32}"), action: "redact", replacement: "[REDACTED:mailgun_key]" },
  { id: "discord_bot", pattern: asciiTokenPattern("[MNO][A-Za-z0-9]{23}\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27}"), action: "redact", replacement: "[REDACTED:discord_bot]" },
  { id: "telegram_bot", pattern: asciiTokenPattern("[0-9]{8,10}:[A-Za-z0-9_-]{35}"), action: "redact", replacement: "[REDACTED:telegram_bot]" },

  // --- Commerce (1) ---
  { id: "shopify_token", pattern: asciiTokenPattern("shpat_[a-fA-F0-9]{32}"), action: "redact", replacement: "[REDACTED:shopify_token]" },

  // --- Database connection strings with embedded credentials (3) ---
  { id: "db_url_postgres", pattern: "postgres(?:ql)?://[^\\s:/@]+:[^\\s/@]+@[^\\s]+", action: "redact", replacement: "[REDACTED:db_url_postgres]" },
  { id: "db_url_mysql", pattern: "mysql://[^\\s:/@]+:[^\\s/@]+@[^\\s]+", action: "redact", replacement: "[REDACTED:db_url_mysql]" },
  { id: "db_url_mongodb", pattern: "mongodb(?:\\+srv)?://[^\\s:/@]+:[^\\s/@]+@[^\\s]+", action: "redact", replacement: "[REDACTED:db_url_mongodb]" },

  // --- Private keys & JWT (2) ---
  { id: "private_key_pem", pattern: "-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY( BLOCK)?-----", action: "redact", replacement: "[REDACTED:private_key_pem]" },
  { id: "jwt", pattern: asciiTokenPattern("eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}"), action: "redact", replacement: "[REDACTED:jwt]" },

  // --- Generic PII (2) ---
  {
    id: "credit_card",
    pattern: asciiTokenPattern("(?<!\\d)(?<!\\d\\.)(?:\\d{4}[ -]?){3}\\d{1,4}(?!\\d)(?!\\.\\d)"),
    action: "redact",
    replacement: "[REDACTED:credit_card]",
    requiresLuhnCheck: true,
  },
  { id: "ssn_us", pattern: asciiTokenPattern("\\d{3}-\\d{2}-\\d{4}"), action: "redact", replacement: "[REDACTED:ssn_us]" },
];

export const UUID_PATTERN = compilePortableRegex(
  asciiTokenPattern("[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}"),
  "g",
);

export function isLuhnValidCard(value: string): boolean {
  const digits: number[] = [];
  for (const ch of value) {
    if (ch === " " || ch === "-") continue;
    const d = Number(ch);
    if (!Number.isInteger(d) || d < 0 || d > 9) return false;
    digits.push(d);
  }
  if (digits.length < 13 || digits.length > 19) return false;
  // Reject repeated-digit placeholders such as all zeroes.
  if (new Set(digits).size <= 1) return false;

  let checksum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = digits[digits.length - 1 - i]!;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    checksum += d;
  }
  return checksum % 10 === 0;
}
