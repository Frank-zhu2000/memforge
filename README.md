# MemForge — 通用 Agent 记忆与双飞轮自进化平台

> **90% 领域无关内核 + 10% 声明式 Domain Pack（6 件套契约） + 外/内双飞轮 RSI**
>
> 合规二开底座：**MIT + Apache-2.0**（基于 `TencentDB-Agent-Memory` + `Cognee` + 精准移植 `Graphiti` 双时间边与 `Hindsight` 0.8B 决策门 / 46 规则脱敏 / 证据计数；**核心运行时零业务硬编码、零 AGPL-3.0 代码**）。

---

## 核心架构与已落地能力矩阵

仅保持 **2 个核心运行时** + **1 个物理隔离离线插件**，所有行业实体、规则、脱敏扩展、业务工具、Reward 映射、评测集与 LoRA 槽位全部由 `domain-packs/pack-<domain>/` 声明式驱动：

| 子系统 | 技术栈 | 核心已落地能力 |
| :--- | :--- | :--- |
| **`kernel/`**（11 个 TS Workspace 包） | TypeScript / Node 22 / Hono / Zod | • OpenAI / Anthropic 透明代理 + **46 基础规则 + 领域扩展 PII 前置防线**（422 硬阻断 + 脱敏）<br>• ClickHouse 24.8 / JSONL WAL 双模 **ATIF 5 表不可变账本**（含 `admin_audit_logs` 不可变操作审计表） + `extraction-gate` 影子开关<br>• **多副本无状态 Redis 共享状态层**（零依赖 RESP2 客户端：`MEMFORGE_REDIS_URL`，跨副本共享 CAS 资产、L0–L3 记忆、LoRA 路由、分布式 RPM 限流、异步 `/refine` 任务状态及 **Redis Pub/Sub 跨副本实时 SSE 广播**）<br>• **L0–L3 分层记忆（4 级 ACL）** + Skill 库 + CAS 乐观锁与秒级回滚 + `hs-decide` / TypeSafe `jev` 决策门<br>• **Domain Pack 运行时零停机原子热重载**（`POST /api/panel/domains/reload` 联动 `ontology-rsi`，先全量校验正则/Schema 后切换，失败零破坏回滚）<br>• **L0→L1 自主提炼与零手工 `delta_ops` 精炼** + **异步 `/refine` 队列（`202 Accepted` + 跨副本按域+页互斥锁）**<br>• **内→外飞轮全自动熔断守护**（滑窗负反馈 / 大促突变 → 瞬切 `0%` → vLLM 卸载 → 自动投递 `/refine`）<br>• **多租户强鉴权（API Key + HS256 JWT）** + **控制面三级 RBAC（`viewer / approver / admin`）** + **Prometheus Histogram（P50/P95/P99）+ LoRA 降本 ROI 指标 + OTLP/HTTP Span 导出 + 8 面板 Grafana 看板**<br>• `/v3/tools/*` 统一工具网关（外置 `.codegraph/` Rust CLI 直连与降级 / Wiki / Ontology-RSI / 只读 HTTP 业务适配器与 30s 熔断器）<br>• **标准 MCP Server（`@memforge/mcp`）** 与 **零依赖 TS 业务 SDK（`@memforge/sdk`）**（含 OpenAI/Vercel AI 3 行接入 `fetch` 包装器）<br>• 响应式 **`/panel` 运维控制台**（5 维双盲逐题 Diff 弹窗 + Judge 评分条 + CAS 版本时间线 + Golden Case 审核 + 异步任务看板 + **不可变操作审计与 SSE 免刷新实时事件流**） |
| **`services/ontology-rsi/`** | Python 3.11 / FastAPI / FalkorDB OSS | • **双时序证据边**（`valid_at/invalid_at` + `created_at/expired_at` + `proof_count` + `feedback_weight` 幂等更新）<br>• **FalkorDB 原生 HNSW 向量索引 + 库内双时序 Cypher 下推 + 无状态冷启动全量恢复**（去单机快照依赖）<br>• **混合语义检索 + 原生重排**（支持百炼 `text-embedding-v3` + `qwen3-rerank` 及标准 `/embeddings`、`/rerank`）<br>• **毫秒级 `GRAPH.COPY` 克隆沙箱** + **双层双盲评测闸门**（不可绕过的 Layer-1 确定性硬门禁 + Layer-2 `LLM-as-a-Judge`）<br>• **图谱记忆保洁与冲突治理（`POST /v1/domains/{id}/hygiene` & `/hygiene/gate-conflicts`）**：定时/手动巡检陈旧边软衰减、相似实体去重与矛盾边冲突提案一键送入克隆沙箱回归验收 |
| **`plugins/posttrain-plugin/`**（完全解耦） | Python 3.11 / Pydantic / `memforge-pt` | • **5 阶段审批闭环**：Prepare（直连 ClickHouse SQL JOIN / JSONL + `as_of` 防穿越 + SHA-256 冻结）→ 原生审批 → Train → Blind-Eval → Rollout/Rollback<br>• **4 种可插拔 `TrainerBackend`**：`dry_run`、`ms_swift`、`llama_factory`、`unsloth`（支持 `local_gpu` / 原生 `~/.ssh/config` `ssh_gpu` / K8s `kueue`）<br>• **vLLM 动态 LoRA 热加载/卸载**（正向“先加载再切流”，回滚“先切 0% 再卸载”）<br>• **评测集持续回灌**：`harvest-golden` 从 ClickHouse/WAL 提取高价值人工纠偏坏例，审批后增量追加 `eval_golden_seed.jsonl` |

---

## 首批声明式领域包（Domain Packs）

1. **电商业务域（[domain-packs/pack-ecommerce](./domain-packs/pack-ecommerce)）**：覆盖 **导购（`shopping_guide`）**、**运营（`operations`）** 与 **审核单据（`document_audit`）** 三大场景，含 9 类双时序本体、6 条电商 PII 扩展规则、25 题 5 维黄金评测集、只读 HTTP 业务工具适配器（带熔断兜底）以及 `ecom_doc_audit_v1`（Qwen3-8B LoRA）/ `ecom_jev_gate_v1`（0.8B）槽位定义。
2. **内部研发域（[domain-packs/pack-engineering](./domain-packs/pack-engineering)）**：面向代码资产、CodeGraph 调用链、架构 ADR、编码红线与故障复盘，含 15 题黄金评测集与 CI/PR 硬 Reward 映射，与电商域按 `domain_id` 严格单向隔离。
3. **SRE 稳定性域（[domain-packs/pack-sre](./domain-packs/pack-sre)）**：零内核改动接入的第 3 个声明式领域包，覆盖 **值班告警排障（`incident_triage`）**、**发布封网与变更评审（`change_risk_review`）** 与 **事故防回归（`postmortem_prevention`）**，含 5 类双时序实体、K8s/跳板机凭据阻断与私有 IP 脱敏扩展、15 题 5 维评测集与只读告警适配器。

---

## 实弹联调与生产持久化实测基准

| 验证维度 | 测试环境 / 引擎 | 实测指标 |
| :--- | :--- | :--- |
| **ClickHouse 4 表高并发写入** | Docker `clickhouse-server:24.8-alpine`（16 并发，双域） | 504 行写入 `3.13s`（`161.3 rows/s`），`dropped=0`、`failed_flushes=0`、`raw_pii_rows=0`，按 `(domain_id, YYYYMM)` 物理分区，容器重启后 504 行 100% 保留 |
| **FalkorDB 原生 `GRAPH.COPY` 沙箱** | Docker `falkordb/falkordb:latest`（100 次连续克隆 160 边图） | 宿主机零 RTT **`GRAPH.COPY` `p50=3.76ms` / `p95=4.44ms` / `p99=5.43ms`**；**`GRAPH.DELETE` `p50=0.30ms`**；30 轮并发压测生产图 **0 污染**、残留克隆图 **0** |
| **无状态冷启动 & ClickHouse 直连后训练** | 零本地 JSON 快照副本 #2 + `memforge-pt --clickhouse-url` | 副本 #2 直接从 FalkorDB 恢复 `161` 对象并走 `falkordb_cypher` 检索；ClickHouse SQL 直连导出 DPO 样本并捕获人工纠偏 Golden Case |
| **真实百炼 + TypeSafe 全链路** | `qwen-plus` + `text-embedding-v3` + `qwen3-rerank` + `jev-latest` | 同义词零词面重叠召回排 #1（`reranked=True`, `0.5479` vs `0.2069`）；零手工 `delta_ops` 自主精炼直接晋升；5 维 `LLM-as-a-Judge` 精准拦截缺依据样本且 `leak_rate=0%` |
| **容器资源占用** | 压测峰值（限额 `768m` / `256m`） | ClickHouse `421.2MiB`（CPU `3.57%`）；FalkorDB `79.9MiB`（CPU `0.83%`） |

---

## 目录结构

```text
memforge/
├── .github/workflows/ci.yml                 # 5 阶段 CI（契约/零硬编码/Helm校验 + TS + Pytest + ClickHouse/FalkorDB + Trivy扫描/多架构GHCR）
├── deploy/
│   ├── docker-compose.yml                   # 生产栈（ClickHouse 24.8 + FalkorDB + 多阶段预构建双运行时）
│   ├── Dockerfile.kernel                    # Node 22 Alpine 多阶段镜像
│   ├── Dockerfile.ontology                  # Python 3.11 + uv + FalkorDB 多阶段镜像
│   ├── grafana-dashboard.json               # Prometheus + Grafana 8 面板观测与 ROI 看板模板
│   ├── prometheus-alerts.yaml               # Prometheus / Alertmanager 5 条核心告警规则
│   ├── helm/memforge/                       # Kubernetes Helm Chart（双副本 HA、HPA/PDB、ServiceMonitor、Kueue Job）
│   └── init-clickhouse.sh                   # ClickHouse 目标库自动建表初始化脚本
├── docs/
│   ├── architecture/ARCHITECTURE.md         # 终版融合架构、模块分工与矢量架构图
│   └── specs/                               # Domain Pack 6 件套契约 & RSI 账本与闸门规范
├── shared/contracts/                        # JSON Schema / ClickHouse 4 表 DDL / 双时序证据边契约
├── domain-packs/                            # pack-ecommerce / pack-engineering / pack-sre 声明式领域包
├── kernel/                                  # 主控中台 11 包（含 @memforge/mcp 与零依赖 @memforge/sdk）
├── sdk/python/                              # 零依赖 Python 业务接入 SDK（memforge_sdk + 硬信号回调）
├── services/ontology-rsi/                   # 双时序本体、混合语义重排、FalkorDB 沙箱与双盲评测闸门
├── plugins/posttrain-plugin/                # 独立解耦的内飞轮后训练插件（ms-swift / LLaMA-Factory / Unsloth + vLLM）
└── scripts/                                 # validate_packs / e2e_full_platform / live_provider_smoke / stress_test_persistence / dev_start
```

---

## 快速启动与验证

### 1. 本地零 Docker 一键校验与开发启动

```powershell
# Windows 推荐将缓存定向至非系统盘
$env:UV_CACHE_DIR="F:\cache\uv"; $env:UV_NO_EDITABLE="1"
$env:npm_config_store_dir="F:\cache\pnpm-store"

# 契约与双 Domain Pack 校验
uv run scripts/validate_packs.py

# 全仓单元测试
cd kernel; pnpm install --frozen-lockfile; pnpm typecheck; pnpm test; cd ..
cd services\ontology-rsi; uv sync --extra dev --extra falkordb; uv run pytest -v; cd ..\..
cd plugins\posttrain-plugin; uv sync --extra dev; uv run pytest -v; cd ..\..

# 跨进程全平台双飞轮 E2E 联调
uv run scripts/e2e_full_platform.py

# 一键启动 ontology-rsi (:8790) + kernel/proxy (:8787) 并访问 http://127.0.0.1:8787/panel
.\scripts\dev_start.ps1
```

### 2. 生产 Docker Compose 启动（多阶段预构建镜像）

```bash
cp .env.example .env
# 如宿主机 6379/8123 已被占用，可通过 MEMFORGE_*_PORT 覆写端口
MEMFORGE_CLICKHOUSE_HTTP_PORT=18123 MEMFORGE_FALKORDB_HOST_PORT=16379 \
  docker compose -f deploy/docker-compose.yml up -d --build
```

### 3. 真实 API 实弹验收 & ClickHouse / FalkorDB 压测

```powershell
# 使用外部 .env（严格内存加载，零密钥打印）跑 8 项实弹联调
uv run scripts/live_provider_smoke.py --env-file F:\secrets\ai-providers.env

# 针对真实 ClickHouse + FalkorDB 跑并发写入、GRAPH.COPY、ClickHouse PostTrain 与无状态副本冷恢复压测
uv run scripts/stress_test_persistence.py --clickhouse-url http://127.0.0.1:18123 --falkordb-host 127.0.0.1 --falkordb-port 16379
```

### 4. 标准 MCP 客户端接入（Claude Code / Cursor / Antigravity）

构建 `kernel` 后，可直接将 `@memforge/mcp` 注册为本地 `stdio` MCP Server（自动暴露 `memforge_list_domains`、`memforge_memory_put`、`memforge_memory_assemble`、`memforge_ontology_query`、`memforge_tool_list`、`memforge_tool_call`、`memforge_refine_async` 共 7 个通用工具）：

```json
{
  "mcpServers": {
    "memforge": {
      "command": "node",
      "args": ["kernel/packages/mcp/dist/cli.js"],
      "env": {
        "MEMFORGE_PROXY_URL": "http://127.0.0.1:8787",
        "MEMFORGE_ONTOLOGY_RSI_URL": "http://127.0.0.1:8790",
        "MEMFORGE_API_KEY": ""
      }
    }
  }
}
```

### 5. 零依赖 Python / TypeScript 业务 SDK（3 行接入）

```python
from memforge_sdk import MemForgeClient, MemForgeRewardCallback

mf = MemForgeClient(proxy_url="http://127.0.0.1:8787", default_domain_id="ecommerce", default_role_id="document_auditor")
res = mf.chat_completions({"model": "qwen-plus", "messages": [{"role": "user", "content": "核验专票单据"}]})
MemForgeRewardCallback(mf, default_signal_id="audit_human_review_match").on_verification_result(passed=True, trace_id=res.trace_id)
```

---

## 文档导航

- 架构全景与二开映射：[docs/architecture/ARCHITECTURE.md](./docs/architecture/ARCHITECTURE.md)
- Domain Pack 6 件套契约：[docs/specs/DOMAIN-PACK-CONTRACT.md](./docs/specs/DOMAIN-PACK-CONTRACT.md)
- ATIF 账本、CAS 锁与双飞轮闸门规范：[docs/specs/RSI-LEDGER-AND-GATE-SPEC.md](./docs/specs/RSI-LEDGER-AND-GATE-SPEC.md)
- 模块指南：[kernel/README.md](./kernel/README.md) · [services/ontology-rsi/README.md](./services/ontology-rsi/README.md) · [plugins/posttrain-plugin/README.md](./plugins/posttrain-plugin/README.md)

---

## 工程红线

1. **零业务硬编码**：严禁在 `kernel/`、`services/ontology-rsi/`、`plugins/posttrain-plugin/` 中写死任何行业实体、规则或工具名（CI 自动扫描 0 命中门禁）。
2. **摘要与原始轨迹彻底分离**：在线 L1–L3 与图谱仅服务推理；后训练仅消费脱敏无损 `atif_ledger` 且严格按 `as_of(turn_ts)` 防时间穿越。
3. **先门禁后晋升**：外飞轮靠克隆沙箱评测 + CAS 乐观锁晋升，内飞轮靠冻结哈希 + 原生审批 + 双盲评测 + vLLM 热挂载/秒级回滚。
4. **零明文密钥落库/提交**：所有输入输出强制过前置 PII 脱敏/阻断防线，严禁向 Git 提交任何真实 `.env` 或密钥。
