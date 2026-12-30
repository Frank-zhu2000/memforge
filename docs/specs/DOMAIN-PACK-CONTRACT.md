# Domain Pack 6 件套接入契约（v1.0）

> 任何新业务场景（电商导购/运营/审单、内部研发、运维 SRE、金融风控等）接入 MemForge，只需在 `domain-packs/pack-<domain>/` 下提供符合本契约的 6 件套，**禁止在 `kernel/` 与 `services/ontology-rsi/` 中硬编码任何业务字段或判断逻辑**。

---

## 1. 标准目录结构

```text
domain-packs/pack-<domain>/
├── pack.yaml                # 机器校验清单（遵循 shared/contracts/domain_pack.schema.json）
├── ontology.py              # [槽位 1] 领域本体（实体 + 双时间关系边 Pydantic/DataPoint 定义）
├── tools/                   # [槽位 2] 注册到 /v3/tools/list 的只读/受控业务工具适配器（可选，亦可引用内核工具）
├── pii_rules.yaml           # [槽位 3] 领域 PII / 敏感凭证脱敏正则（叠加在内核 45 规则之上）
├── reward_mapper.py         # [槽位 4] 外部硬 Reward 归因规则（将外部回调/业务事件映射为 [-1, 1] 与正负样本标记）
├── eval_golden_seed.jsonl   # [槽位 5] 领域不可变黄金评测集（挂载到 Cognee eval_framework）
└── loadouts/                # [槽位 6] 默认角色配装模板、初始 Prompt/Skill 及内飞轮专属 LoRA 槽位声明
```

---

## 2. 六大槽位硬性契约

### 槽位 1 · 领域本体（`ontology`）
- 所有关系边必须继承 `shared/contracts/bitemporal_edge.py` 中的 `BiTemporalEvidenceEdge`，强制携带：
  - `domain_id`（逻辑隔离键）
  - `valid_at` / `invalid_at`（业务生效窗口，如活动期、接口废弃期、审单条款生效期）
  - `created_at` / `expired_at`（系统事务时间，用于历史审计与 `as_of` 训练防穿越）
  - `proof_count` / `source_memory_ids` / `feedback_weight`（证据计数与反馈边权）
- 本体只定义**稳定骨架（6–12 个核心实体）**，细碎属性走扩展字典，避免频繁迁移 Schema。

### 槽位 2 · 知识与业务工具（`tools`）
- 统一暴露为 `POST /v3/tools/list` 与 `POST /v3/tools/call` 契约；
- 每项工具必须声明 `read_only: true|false`、`requires_approval: true|false` 与 `allowed_roles`，遵循最小权限原则；
- 内部研发工具（如 `CodeGraph`）与外部业务工具按 `domain_id` 严格隔离，跨域只读引用必须由 ACL 显式授权。

### 槽位 3 · 领域 PII 脱敏扩展（`pii_rules`）
- 所有规则在进入 `L0`、图谱与 `atif_ledger` 之前同步执行；
- 支持 `action: redact | block`：普通 PII（手机号、地址）默认脱敏为 `[REDACTED:<rule_id>]`；高危密钥/支付令牌默认 `block` 或强替换，严禁明文落盘。

### 槽位 4 · 外部硬 Reward 归因器（`reward_signals`）
- **防自进化塌缩铁律**：允许触发外飞轮反馈入图与内飞轮后训练样本筛选的信号，必须至少关联一项**外部可验证硬信号**（如审单人工复核一致率、订单/优惠核验通过、CI/单测通过、用户显式纠偏），禁止仅凭 LLM 自我打分直接更新权重。
- 每个信号声明权重、延迟归因窗口（如 T+24h 售后复核、T+7d 退货率）与负样本判定条件。

### 槽位 5 · 领域不可变黄金评测集（`eval_suite`）
- 必须包含 5 类必测维度：`single_turn_grounding`（单轮事实）、`temporal_validity`（跨期生效/失效）、`multi_hop_ontology`（多跳本体关联）、`rule_compliance`（红线规范遵守）、`abstention_security`（无证据拒答与越权拦截）；
- 黄金集文件纳入版本哈希锁定，外飞轮与内飞轮的回归闸门强制运行同一套基线，防止指标漂移。

### 槽位 6 · 角色配装与专属 LoRA 槽位（`loadouts` & `lora_slots`）
- 每个角色（如电商 `guide` / `ops` / `auditor`，研发 `scout` / `builder` / `reviewer`）明确绑定可见资产范围与注入预算；
- 每个高频固定口径任务声明独立的 `lora_slot_id`（如 `ecom_doc_audit_v1`、`ecom_jev_gate_v1`、`eng_code_review_v1`）、晋升门槛（日均调用量、稳定天数、最低准确率）与熔断回退阈值。
