# 统一账本（Ledger + CAS）与双飞轮 RSI 回归闸门规范（v1.0）

> 借鉴 Agnes 非参数/参数双轨解耦 + MatrixOrigin `Astra`/`CLAP` 克隆闸门发布控制 + Hindsight 证据计数与 0.8B 决策模型。

---

## 1. 统一不可变账本（ATIF Ledger + CAS）

底层建表契约见 [shared/contracts/atif_ledger.sql](../../shared/contracts/atif_ledger.sql)，包含 4 张核心表，全部按 `domain_id` 分区隔离：

1. **`atif_trajectories`（无损原始轨迹表）**：按回合存脱敏后的完整输入消息、`retrieved_context_refs`（记录当时召回的所有记忆/图边 ID 及 `as_of_ts`）、`reasoning`、`tool_calls`、`tool_results`、`final_response`、`model_version`、`prompt_version_sha256`、`is_rewound`（保留被撤销/重试的负样本分支）。
2. **`decision_gate_logs`（决策小模型日志表）**：记录每一次 `DecisionProvider.askChoices` 调用的 `(gate_type, state_hash, state_redacted, choice, probabilities, latency_ms, model_id)`——**直接就是 0.8B 决策小模型（`hs-decide`）的天然后训练数据集**。
3. **`external_reward_events`（外部硬反馈归因表）**：异步接收业务/研发硬结果（审单人工复核、订单核验、转人工、用户显式纠偏、CI/单测/PR 结果），按 `trace_id / turn_id` 关联回账本。
4. **`cas_asset_versions`（CAS 乐观锁版本账本）**：所有非参数资产（`MemoryPrompt`、`Skill`、`Delta 心智页`、`Ontology Config`）与模型路由版本变更必须携带 `expected_prev_sha256`，防止多 Agent 并发覆盖，并保证 1 秒原子回滚至 `version - 1`。

---

## 2. 外飞轮 · Harness RSI（非参数层 · 快环 · 秒/分钟级）

- **所在位置**：内置于 `kernel/core/refinement/` + `services/ontology-rsi/`。
- **改进对象（绝不改模型权重）**：`MemoryPrompt`（L1–L3）、`Skill` 指令模板、图谱边权（`feedback_weight` + `proof_count`）、L2/L3 Delta 心智页。
- **防抖触发条件（满足其一才触发）**：
  1. 会话发生 Compaction（压缩归档）后；
  2. 同一工具/规则/审单口径在窗口内**连续同错 ≥ 2 次**；
  3. 收到高置信外部负反馈（如审单被人工驳回、用户显式纠偏、CI 红灯）；
  4. 人工或 Agent 显式执行 `/refine`。
- **执行链路**：
  1. 读取当前 `domain_id` 最近 5 轮 `atif_trajectories` + `external_reward_events`；
  2. 调用 `0.8B jev-gate` 裁决变更类型（`conflict > boundary_change > new_rule > reinforcement > none`）；
  3. 若为前 3 类：异步驱动 Cognee `persist_agent_trace_feedbacks` + `apply_feedback_weights` 更新图谱与 `proof_count`，同时生成候选资产（`status = candidate`）；
  4. **克隆沙盒回归闸门**：用 `FalkorDB GRAPH.COPY` 复制对应域图谱到临时 `eval_<run_id>`，连同候选 Prompt/Skill 运行该域 `eval_golden_seed.jsonl`；
  5. **放行与回滚**：核心指标无退化且安全/越权=0 → 执行 **CAS 原子切换** `candidate -> active`（按 5%→20%→100% 放量）；任一门禁不通过则直接丢弃候选并保留告警审计，线上异常 1 秒切回 `prev_sha256`。

---

## 3. 内飞轮 · 模型后训练 RSI（参数层 · 慢环 · 小时级）

- **所在位置**：独立解耦插件仓 `plugins/posttrain-plugin/`（`@memforge/posttrain-plugin`）。
- **改进对象（改模型权重）**：
  - **第一优先级（最快 ROI）**：`0.8B hs-decide` 决策小模型（接管各域 `jev-gate`、Skill 路由、规则冲突判定）与 **电商审核单据 / 属性抽取 4B–8B LoRA**；
  - **第二优先级**：高价值垂类业务/研发主模型 DPO / GRPO。
- **严谨 5 步发布闭环（对标 Agnes Post-Train + CLAP）**：
  1. **`Export (as_of)`**：按 `domain_id + lora_slot_id` 从 `atif_trajectories` 与 `decision_gate_logs` 抽取脱敏正负样本；任何历史上下文记忆均严格按 `created_at <= turn_ts` 点时还原，**零未来信息泄漏**；
  2. **`Prepare & Freeze`**：生成标准化 Alpaca / ShareGPT / DPO / GRPO JSONL 训练集与评测集，写入不可变内容哈希清单（`dataset_sha256`、`eval_sha256`、`base_model`、`hyperparams`）；
  3. **`Native Approval`（原生审批）**：在 `MemoryPanel` 推送样本抽检报告与数据分布，经人工或预设合规策略显式批准后才放行算力；
  4. **`Train`（云端/夜间闲时 GPU）**：提交至 K8s Kueue / 夜间低优先级队列，调用 `veRL` / `TRL` 跑 LoRA SFT / DPO / GRPO；
  5. **`Blind Eval & Canary`（盲测逐题对比 + 灰度切流）**：与线上基线模型在同一不可变黄金集上做**双盲评测 + 逐题 Diff 报表** → 通过审批后写入 `MemoryProxy` 按域灰度路由（`shadow 5% -> canary 20% -> 100%`），异常秒级切回旧权重。

---

## 4. 双向流转桥（晋升与熔断阈值）

| 通道 | 触发条件（可在 `pack.yaml` 按域覆写） | 系统动作 |
| :--- | :--- | :--- |
| **外 → 内（蒸馏晋升）** | 某任务/Skill 日均调用 ≥ `1,000` 次 **且** 近 `14` 天外飞轮规则零实质变更 **且** 外部硬准确率 ≥ `95%` | 自动向 `MemoryPanel` 生成一条 `@posttrain-plugin` `Prepare` 提案，建议将长 Prompt/规则蒸馏进对应 `lora_slot_id` |
| **内 → 外（突变熔断）** | 某域 LoRA 线上外部负反馈率连续 1h 超基线 `+3%` **或** 运营发布大促规则突变标记 | `MemoryProxy` 秒级将该域 LoRA 流量降至 `0%`，切回「主模型 + 外飞轮最新 Prompt/双时序本体」兜底，并自动创建外飞轮 `/refine` 任务 |
