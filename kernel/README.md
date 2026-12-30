# `kernel/` — 领域无关主控中台（基于 TencentDB-Agent-Memory MIT + Hindsight MIT 二开）

## 职责边界

承载 **L1 接入、L2 采流脱敏路由、L3 分层记忆/Skill/CAS 版本面与 CodeGraph/Wiki/Ontology 工具网关、L4 0.8B 决策接口、外飞轮编排与原生控制台**；**严禁硬编码任何具体领域（如电商/研发）业务逻辑**，所有实体、PII 扩展、角色配装、Reward 与 LoRA 槽位均由 `domain-packs/pack-<domain>/` 声明式驱动。

## 完整包结构（`pnpm` workspace · 9 个子包）

```text
kernel/
├── .npmrc                        # pnpm store/cache 定向 F:/cache/pnpm-*（不占 C 盘）
├── pnpm-workspace.yaml
├── packages/
│   ├── contracts/                # Branded IDs、Domain Pack & ATIF 4 表 Zod 契约、结构化日志
│   ├── domain-pack/              # DomainPackRegistry 声明式加载器 + DomainIsolationGuard 硬隔离守卫
│   ├── pii-defense/              # Hindsight 46 条基础规则（CJK 边界 + Luhn/UUID）+ 按域动态扩展（block 422 / redact 双轨）
│   ├── ledger/                   # 双模 AtifLedgerWriter（@clickhouse/client 批量异步 + 零 Docker 本地 JSONL Sink）
│   ├── decision/                 # DecisionProvider 契约 + local-hs-decide (0.8B /v1/systemone + 多模态) + evaluateJevGate
│   ├── core/                     # L0–L3 分层记忆（4 级 ACL + token_budget）、CAS 版本管理与 Skill 库、full/delta 心智页、外飞轮编排器
│   ├── knowledge/                # /v3/tools/list & /v3/tools/call 工具网关（ontology-rsi / codegraph / wiki / business-adapter）
│   ├── panel/                    # /panel 自适应 light-dark() 控制台 + /api/panel/*（CAS 一键回滚 + 内飞轮原生审批验签）
│   └── proxy/                    # Hono 统一入口（OpenAI/Anthropic 代理、/v3/tools/*、/v1/domains/*/refine|memory|rewards|routes/lora、/panel）
```

## 快速验证与启动

```powershell
# 1. 类型检查 + 全量单测与真实 HTTP E2E
cd kernel
pnpm typecheck
pnpm test

# 2. 契约总门禁（根目录执行）
cd ..
$env:UV_CACHE_DIR="F:\cache\uv"
uv run scripts/validate_packs.py

# 3. 本地启动中台（同时托管 /panel 控制台、/v3/tools/* 与代理）
cd kernel
pnpm --filter @memforge/proxy start
# 浏览器访问 http://127.0.0.1:8787/panel
```
