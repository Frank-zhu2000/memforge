# `services/ontology-rsi/` — 通用双时序本体、反馈入图与克隆 Eval 回归闸门

## 职责边界

独立 Python FastAPI 侧车服务（**严禁硬编码任何电商或研发业务逻辑**），按 `domain_id` 动态加载 `domain-packs/pack-<domain>/ontology.py` 与不可变 `eval_golden_seed.jsonl`：

1. **双时序本体入图与多跳检索**（[graph_store.py](./src/ontology_rsi/graph_store.py)）：
   - 节点按 `(domain_id, entity_type, canonical_key)` 确定性去重；
   - 关系边强制校验 `BiTemporalEvidenceEdge`（`valid_at/invalid_at` + `created_at/expired_at` + `proof_count` + `feedback_weight`）；
   - 多跳检索严格按 `as_of(turn_ts)` 过滤，支持非对称跨域只读 ACL（`allow_cross_domain_read_from`）与跨写硬拒绝。
2. **Trace 反馈入图与防塌缩护栏**（[feedback.py](./src/ontology_rsi/feedback.py)）：
   - 复用 Cognee 流式权值更新 `w + alpha * (r - w)`（隐式信号 `0.5×` 衰减、按 `(domain_id, trace_id)` 幂等防重复计权）、Hindsight `proof_count` 强化与 Graphiti 非破坏性冲突置失效；
   - 仅接受 `hard_verified=true` 外部硬信号。
3. **克隆沙盒统一回归闸门**（[eval_gate.py](./src/ontology_rsi/eval_gate.py)）：
   - 支持 **FalkorDB 原生 `GRAPH.COPY` / `GRAPH.DELETE` 毫秒克隆**（[FalkorDBCloneBridge](./src/ontology_rsi/graph_store.py)）与零 Docker 本机内存深拷贝克隆；
   - 候选变更仅作用于隔离沙盒，逐题对比 Baseline vs Candidate Diff，强制校验 5 大维度、`min_pass_rate`、0 退化与 0 安全泄露。

## 核心 HTTP 接口

- `GET  /health` · `GET /v1/domains`
- `POST /v1/domains/{domain_id}/entities` — 批量本体实体入图（按 `ontology.py` Pydantic 校验）
- `POST /v1/domains/{domain_id}/edges` — 批量双时间边入图（自动去重强化 / 可选冲突置失效）
- `POST /v1/domains/{domain_id}/query` — 点时 `as_of` 多跳本体检索（返回 `paths` / `used_edge_ids`）
- `POST /v1/feedback/trace` — Trace 反馈入图（对齐 `kernel/packages/core` `HttpOntologyRsiClient`）
- `POST /v1/eval/gate` — 克隆沙盒不可变黄金集回归闸门（对齐 `kernel/packages/core` `HttpOntologyRsiClient`）

## 本地运行与测试（`uv` 缓存定向 `F:\cache\uv`）

```powershell
$env:UV_CACHE_DIR="F:\cache\uv"
$env:UV_NO_EDITABLE="1"   # Windows 中文路径下规避 Python 3.11 .pth GBK 编码限制
cd services\ontology-rsi
uv sync --extra dev
uv run pytest -v
# 启动本地侧车（默认 8790）
uv run uvicorn ontology_rsi.app:create_ontology_rsi_app --factory --host 127.0.0.1 --port 8790
```
