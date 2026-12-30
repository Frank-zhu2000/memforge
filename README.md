# MemForge — 通用 Agent 记忆与双飞轮自进化平台

> **统一内核（领域无关） + 可插拔 Domain Pack（6 件套契约） + 外/内双飞轮 RSI**
>
> 合规二开底座：**MIT + Apache-2.0**（基于 `TencentDB-Agent-Memory` + `Cognee` + 精准移植 `Graphiti` 双时间模型与 `Hindsight` 0.8B 决策小模型/45 规则脱敏/证据计数；**严禁引入 AGPL-3.0 代码**）。

---

## 核心定位

一套底层记忆与自进化平台，通过 **声明式 Domain Pack** 同时赋能多业务与内部研发，数据按 `domain_id + team_id + 4级 ACL` 硬隔离：

1. **电商业务域（`domain-packs/pack-ecommerce`）** — 聚焦三大高频核心场景：
   - **导购（Shopping Guide）**：SPU/SKU 参数对比、买家偏好（尺码/风格/预算）、大促满减最优凑单、防虚假承诺红线；
   - **运营（Operations）**：618/双11 活动与优惠券双时间有效窗管理、爆品与客诉归因复盘沉淀为 Skill 与 Delta 心智页；
   - **审核单据（Document Audit）**：售后退换货审单、发票/资质证照核验、异常订单与运费险理赔审核（**日均高频、口径固定，是内飞轮 0.8B/8B 小模型蒸馏降本的首号靶点**）。
2. **内部研发域（`domain-packs/pack-engineering`）**：
   - `CodeGraph`（符号/调用链/影响分析）、研发 `LLM-Wiki`、跨会话代码避坑红线与故障复盘规则自动沉淀、CI/PR 硬 Reward 驱动进化。
3. **任意垂直域扩展（`domain-packs/pack-*`）**：
   - 运维 SRE、客服、金融风控等新场景只需按 6 件套契约提交 1 个 Pack 目录（2–3 天即可接入整套记忆与双飞轮 RSI，零改动内核代码）。

---

## 目录结构

```text
memforge/
├── docs/
│   ├── architecture/
│   │   ├── ARCHITECTURE.md                  # 终版融合架构、模块分工与 6 周实施计划
│   │   └── assets/                          # 终版纯矢量架构图（SVG / PNG / .mmd）
│   └── specs/
│       ├── DOMAIN-PACK-CONTRACT.md          # Domain Pack 6 件套标准接口契约
│       └── RSI-LEDGER-AND-GATE-SPEC.md      # ATIF 不可变账本、CAS 锁、双飞轮与回归闸门规范
├── shared/
│   └── contracts/
│       ├── domain_pack.schema.json          # Domain Pack 清单 JSON Schema
│       ├── atif_ledger.sql                  # ClickHouse 无损轨迹湖 / Decision / Reward DDL
│       └── bitemporal_edge.py               # 双时间边 + proof_count + feedback_weight 契约
├── domain-packs/
│   ├── pack-ecommerce/                      # 电商领域包（导购 / 运营 / 审核单据）
│   └── pack-engineering/                    # 内部研发领域包（CodeGraph / 规则 / CI）
├── kernel/                                  # 主控中台（基于 TencentDB-Agent-Memory 二开）
├── services/
│   └── ontology-rsi/                        # 本体图谱 / 反馈入图 / Eval 闸门（基于 Cognee 二开）
├── plugins/
│   └── posttrain-plugin/                    # 独立解耦的内飞轮后训练插件（@memforge/posttrain-plugin）
└── scripts/
    └── validate_packs.py                    # 契约与 Domain Pack 一键校验脚本（uv run）
```

---

## 快速校验与一键全链路联调

```powershell
$env:UV_CACHE_DIR="F:\cache\uv"
$env:UV_NO_EDITABLE="1"

# 1. 契约与双 Domain Pack 校验（pack-ecommerce 25 题 + pack-engineering 15 题）
uv run scripts/validate_packs.py

# 2. 跨进程全平台双飞轮 E2E 联调（同时拉起 kernel/proxy + ontology-rsi + memforge-pt CLI）
uv run scripts/e2e_full_platform.py

# 3. 单独启动控制中台与内嵌控制台（浏览器打开 http://127.0.0.1:8787/panel）
cd kernel; pnpm --filter @memforge/proxy start
```

## 文档导航

- 架构全景与二开模块映射：[docs/architecture/ARCHITECTURE.md](./docs/architecture/ARCHITECTURE.md)
- 领域包 6 件套接入契约：[docs/specs/DOMAIN-PACK-CONTRACT.md](./docs/specs/DOMAIN-PACK-CONTRACT.md)
- 双飞轮账本与回归闸门规范：[docs/specs/RSI-LEDGER-AND-GATE-SPEC.md](./docs/specs/RSI-LEDGER-AND-GATE-SPEC.md)
- 模块开发指南：[kernel/README.md](./kernel/README.md) · [services/ontology-rsi/README.md](./services/ontology-rsi/README.md) · [plugins/posttrain-plugin/README.md](./plugins/posttrain-plugin/README.md)

---

## 工程红线

1. **绝不部署三套记忆数据库**：保持 **2 个核心运行时**（`kernel` + `services/ontology-rsi`）+ 1 个可选离线插件（`plugins/posttrain-plugin`）。
2. **摘要与原始轨迹彻底分离**：在线记忆（L1–L3 / 图谱）供推理；后训练只吃 `atif_ledger` 无损脱敏轨迹。
3. **双时间防穿越 + PII 脱敏前置**：第 1 条日志就过 45 规则 + 领域 PII 脱敏；所有离线回放严格按 `as_of(turn_ts)` 查询。
4. **本地缓存与数据均落项目内或 `F:\tmp\memforge`**，严禁写入 C 盘，严禁提交 `.env` 与明文密钥。
