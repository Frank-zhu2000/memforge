-- MemForge Unified Immutable Evidence Ledger (ClickHouse DDL v1.0)
-- Shared substrate for BOTH Outer Flywheel (Harness RSI) and Inner Flywheel (Post-Training RSI).
-- All text fields MUST pass PII Defense redaction BEFORE insert.

CREATE TABLE IF NOT EXISTS atif_trajectories (
    trace_id               String,
    turn_id                String,
    turn_seq               UInt32,
    domain_id              LowCardinality(String),
    scenario_id            LowCardinality(String),  -- e.g. shopping_guide | operations | document_audit | coding
    team_id                LowCardinality(String),
    agent_id               LowCardinality(String),
    role_id                LowCardinality(String),
    session_id             String,
    as_of_ts               DateTime64(3, 'UTC'),    -- Strict point-in-time anchor for non-leaking offline replay
    created_at             DateTime64(3, 'UTC') DEFAULT now64(3),
    model_id               LowCardinality(String),
    lora_slot_id           LowCardinality(String) DEFAULT '',
    lora_version           LowCardinality(String) DEFAULT '',
    prompt_version_sha256  FixedString(64),
    skill_versions_json    String DEFAULT '[]',
    retrieved_refs_json    String DEFAULT '[]',     -- Exact memory_ids / edge_ids / page_ids injected at as_of_ts
    user_input_redacted    String,
    reasoning_redacted     String DEFAULT '',
    tool_calls_json        String DEFAULT '[]',     -- Redacted structured tool calls
    tool_results_json      String DEFAULT '[]',     -- Redacted structured tool outputs + is_error flags
    assistant_output       String,
    is_rewound             UInt8 DEFAULT 0,         -- 1 = superseded/aborted branch (golden negative pair for DPO/RL)
    has_tool_error         UInt8 DEFAULT 0,
    input_tokens           UInt32 DEFAULT 0,
    output_tokens          UInt32 DEFAULT 0,
    latency_ms             UInt32 DEFAULT 0
) ENGINE = MergeTree()
PARTITION BY (domain_id, toYYYYMM(as_of_ts))
ORDER BY (domain_id, scenario_id, session_id, turn_seq, turn_id);


CREATE TABLE IF NOT EXISTS decision_gate_logs (
    gate_id                String,
    trace_id               String,
    turn_id                String,
    domain_id              LowCardinality(String),
    gate_type              LowCardinality(String),  -- jev_l3_change | skill_route | ontology_conflict | doc_audit_triage
    provider_name          LowCardinality(String),
    model_id               LowCardinality(String),
    lora_version           LowCardinality(String) DEFAULT '',
    state_sha256           FixedString(64),
    state_redacted         String,
    criteria_json          String,
    chosen_label           LowCardinality(String),
    probabilities_json     String DEFAULT '{}',
    confidence             Float32 DEFAULT 0.0,
    latency_ms             UInt32 DEFAULT 0,
    created_at             DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree()
PARTITION BY (domain_id, toYYYYMM(created_at))
ORDER BY (domain_id, gate_type, created_at, gate_id);


CREATE TABLE IF NOT EXISTS external_reward_events (
    reward_id              String,
    trace_id               String,
    turn_id                String,
    domain_id              LowCardinality(String),
    signal_id              LowCardinality(String),  -- Must match pack.yaml reward_signals[].signal_id
    source                 LowCardinality(String),  -- e.g. human_audit_review | order_verifier | ci_pipeline | user_correction
    hard_verified          UInt8 DEFAULT 1,
    reward_score           Float32,                 -- Normalized to [-1.0, 1.0]
    correction_text        String DEFAULT '',       -- Redacted ground-truth correction when negative
    metadata_json          String DEFAULT '{}',
    event_ts               DateTime64(3, 'UTC'),
    ingested_at            DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree()
PARTITION BY (domain_id, toYYYYMM(event_ts))
ORDER BY (domain_id, signal_id, trace_id, turn_id, event_ts);


CREATE TABLE IF NOT EXISTS cas_asset_versions (
    asset_id               String,
    domain_id              LowCardinality(String),
    asset_type             LowCardinality(String),  -- memory_prompt | skill | delta_page | ontology_config | proxy_route
    version                UInt32,
    content_sha256         FixedString(64),
    expected_prev_sha256   String,                  -- Optimistic CAS concurrency guard (empty on v1)
    status                 LowCardinality(String),  -- candidate | shadow | canary | active | rolled_back | rejected
    flywheel_source        LowCardinality(String),  -- outer_harness | inner_posttrain | manual
    eval_run_id            String,                  -- Mandatory link to Cognee eval_framework gate run
    approval_ref           String DEFAULT '',       -- Mandatory non-empty ref for inner_posttrain releases
    diff_summary           String,
    created_by             LowCardinality(String),
    created_at             DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree()
PARTITION BY (domain_id, asset_type)
ORDER BY (domain_id, asset_type, asset_id, version);


CREATE TABLE IF NOT EXISTS admin_audit_logs (
    audit_id               String,
    domain_id              LowCardinality(String),  -- target domain_id or 'global' for cross-domain ops
    action                 LowCardinality(String),  -- posttrain_approve | golden_approve | lora_route_update | cas_rollback | domain_pack_reload | circuit_breaker_trip
    actor                  LowCardinality(String),
    target_id              String,
    approval_ref           String DEFAULT '',
    outcome                LowCardinality(String),  -- succeeded | failed
    detail_json            String DEFAULT '{}',     -- Redacted structured metadata (zero raw secrets)
    created_at             DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree()
PARTITION BY (domain_id, toYYYYMM(created_at))
ORDER BY (domain_id, action, created_at, audit_id);
