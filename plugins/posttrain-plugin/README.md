# `plugins/posttrain-plugin/` — 独立内飞轮模型后训练插件（`@memforge/posttrain-plugin`）

## 职责边界

与 `kernel/` 物理隔离的可插拔后训练服务（借鉴 Agnes Post-Train + MatrixOrigin CLAP 发布控制，**零业务硬编码**）：
- **零侵入主中台**：仅通过标准接口消费 `atif_ledger`（本地 JSONL WAL / 远端 ClickHouse SQL 双模）、`services/ontology-rsi` `/v1/eval/gate` 与 `kernel/proxy` `/v1/domains/{domain_id}/routes/lora`；不装此插件时主平台仍 100% 独立运行。
- **防穿越 & 防塌缩 & 防篡改**：
  - 仅采纳 `hard_verified=1` 且在 `pack.yaml` 声明的外部硬 Reward；
  - 严格按 `created_at <= turn.as_of_ts` 剔除未来上下文引用；
  - 冻结前执行终检 PII 红线扫描，检出明文密钥/敏感信息立刻中止冻结；
  - `train.jsonl` 与 `eval.jsonl` 锁定 SHA-256，审批与训练前逐字节验签防篡改。

## 标准 5 阶段流水线（`memforge-pt` CLI）

```powershell
$env:UV_CACHE_DIR="F:\cache\uv"
$env:UV_NO_EDITABLE="1"   # Windows 中文路径下规避 Python 3.11 .pth GBK 编码限制
cd plugins\posttrain-plugin
uv sync --extra dev
uv run pytest -v

# 1. Prepare & Freeze（按 as_of(turn_ts) 防穿越导出 + SHA-256 冻结 + 审批报告）
uv run memforge-pt prepare --domain ecommerce --slot ecom_doc_audit_v1 --since 2026-11-01T00:00:00Z --mode dpo

# 2. Native Approval（校验冻结哈希，记录审批单号）
uv run memforge-pt approve --run-id <run_id> --approver ops-lead --approval-ref APPR-2026-1129-01

# 3. Train（校验审批通过 → 生成 K8s Kueue 闲时作业与 TRL/veRL 配置并派发）
uv run memforge-pt train --run-id <run_id> --queue idle-gpu

# 4. Blind-Eval（调用 services/ontology-rsi /v1/eval/gate 输出逐题 Diff 报告）
uv run memforge-pt blind-eval --run-id <run_id> --ontology-rsi-url http://127.0.0.1:8790

# 5. Rollout / Rollback（调用 kernel/proxy 按域灰度切流或秒级降 0%）
uv run memforge-pt rollout --run-id <run_id> --stage canary --canary-percent 20 --proxy-url http://127.0.0.1:8787
uv run memforge-pt rollout --run-id <run_id> --stage rollback --reason "negative spike"

# 双向飞轮阈值评估（读 pack.yaml promotion_gate / fallback_trigger）
uv run memforge-pt check-promotion --domain ecommerce --slot ecom_doc_audit_v1 --daily-calls 1500 --stable-days 16 --hard-accuracy 0.97
uv run memforge-pt check-fallback  --domain ecommerce --slot ecom_doc_audit_v1 --negative-rate-delta 0.03
```
