# MemForge 终版融合架构设计（统一内核 + 可插拔 Domain Pack + 双飞轮 RSI）

![通用平台全景](./assets/universal-memory-platform-editorial.svg)

---

## 1. 架构总原则

1. **90% 领域无关内核 + 10% 声明式领域包（Domain Pack）**：内核只关心“接入、脱敏、ACL、分层记忆、双时间图谱、证据计数、无损账本、双飞轮调度与回归闸门”；具体行业本体、业务工具、PII 扩展、硬 Reward 与评测集全部下沉到 `domain-packs/pack-<domain>/`。
2. **2 个运行时 + 1 个解耦后训练插件**：
   - `kernel/`（TS/Node 22，基于 `TencentDB-Agent-Memory` [MIT]）：主控中台、零代码 `MemoryProxy`、团队 `MemoryPanel`、L0–L3/Skill/Prompt 版本面、CodeGraph/Wiki 工具网关、`DecisionProvider` 接口。
   - `services/ontology-rsi/`（Python，基于 `Cognee` [Apache-2.0]）：通用 OWL/DataPoint 本体图谱侧车（补齐 `Graphiti` [Apache-2.0] 4 个双时间字段 + `Hindsight` [MIT] `proof_count` 证据计数）、Trace 反馈入图、克隆沙盒与统一 `eval_framework` 回归闸门。
   - `plugins/posttrain-plugin/`（Python，独立解耦插件）：内飞轮参数层后训练插件（Prepare 冻结 → 原生审批 → 云端/夜间闲时 LoRA/GRPO → 盲测逐题 Diff → Proxy 按域灰度切流）。不安装该插件时，主平台仍可 100% 独立运行。
3. **非参数外飞轮 vs 参数内飞轮物理隔离、共享账本**：
   - **外飞轮 · Harness RSI（非参数快环 · 秒/分 · 不改权重 · 内置主仓）**：改 Prompt、Skill、本体边权（`proof_count`/`feedback_weight`）、Delta 心智页；适合动态规则、大促临时变更、新避坑经验。
   - **内飞轮 · Model Post-Training RSI（参数慢环 · 小时 · 改权重 · 独立插件仓）**：改 `0.8B hs-decide` / `Qwen3-8B` LoRA 权重；专攻**日均高频、口径固定**任务（如电商审核单据、导购意图/商品属性抽取、记忆冲突与 Skill 判定、研发规范审查）。

![L0-L7 分层工程蓝图](./assets/universal-kernel-dual-flywheel.svg)

---

## 2. 二开来源与精确模块映射（源码核验清单）

所有直接二开或移植代码均来自 **MIT / Apache-2.0** 开源仓，旁路参考目录位于上级工作区：

| 本项目模块 | 开源来源 & 协议 | 复用的精确能力 | 本项目需做的增量二开 |
| :--- | :--- | :--- | :--- |
| `kernel/proxy` | `TencentDB-Agent-Memory/MemoryProxy` (MIT) | OpenAI/Anthropic 零代码透明代理、ClickHouse 埋点、`extraction-gate.ts` 影子开关、`DecisionProvider` | ① 接入 Hindsight 45 规则 + Pack PII 扩展脱敏；② 落盘 ATIF 无损轨迹表；③ 按 `domain_id` 支持多 LoRA 灰度路由 |
| `kernel/core` | `TencentDB-Agent-Memory/MemoryCore` (MIT) | L0–L3 分层记忆、Skill 库、四级 `MemoryPrompt` 版本与生成日志、`decision/types.ts`、`persona/jev-gate.ts` | ① `MemoryPrompt` / `Skill` 增加 `candidate` 候选态与 CAS 乐观锁版本切换；② 注册 `local-hs-decide` (0.8B) Provider；③ L2/L3 升级为 `full/delta` 增量刷新 + 拒写保护；④ 内置外飞轮防抖触发器（Compaction / 连错 2 次 / `/refine`） |
| `kernel/knowledge` | `TencentDB-Agent-Memory/MemoryKnowledge` (MIT) | `CodeGraph` 引擎、`LLM-Wiki` 引擎、`/v3/tools/list` 工具自发现 | 注册 `ontology-rsi` 为标准引擎 + 按 `domain_id` 动态加载 Pack 业务工具 |
| `kernel/panel` | `TencentDB-Agent-Memory/MemoryPanel` (MIT) | Team/User/Agent 4 级 ACL、资产背包、Agent Loadout | 增加 `Domain Pack` 管理页 + 内飞轮 `Prepare 冻结` 与 `盲测逐题 Diff` 原生审批页 |
| `services/ontology-rsi` | `Cognee` (Apache-2.0) + `Graphiti` (Apache-2.0) + `Hindsight` (MIT) | Cognee `modules/ontology`、`memify_pipelines`（Trace 反馈入图 + `apply_feedback_weights` + 实体合并/冲突审核）、`eval_framework`；FalkorDB/Neo4j 图后端 | ① 边/节点 schema 注入 `valid_at / invalid_at / created_at / expired_at`（Graphiti 双时间）与 `proof_count / source_memory_ids / history`（Hindsight）；② 查询支持 `as_of(turn_ts)`；③ 封装克隆沙盒回归闸门（`FalkorDB GRAPH.COPY` + `eval_framework`） |
| `plugins/posttrain-plugin` | 借鉴 Agnes Post-Train + MatrixOrigin CLAP 规范自研 | 仅消费 `shared/contracts/atif_ledger.sql` 与 `eval_framework` 接口 | Prepare 冻结导出 → 审批挂钩 → veRL/TRL（K8s Kueue/Cron 闲时队列）→ 盲测逐题对比 → 回写 `MemoryProxy` 灰度表 |

---

## 3. 电商三核心场景 × 内部研发域的双飞轮落地分工

| 场景 | 所属 Pack | 外飞轮（Harness RSI · 快环）负责什么 | 内飞轮（Post-Training RSI · 慢环）负责什么 |
| :--- | :--- | :--- | :--- |
| **电商 · 导购** | `pack-ecommerce` | 新品卖点、临时满减凑单策略、买家实时偏好、防虚假承诺红线 | 高频商品意图分类、跨品类 SKU 属性抽取与推荐重排（0.8B/4B LoRA） |
| **电商 · 运营** | `pack-ecommerce` | 618/双11 活动规则双时间维护、爆品与客诉复盘沉淀为运营 Skill / 心智页 | 大规模商品标题/标签合规归类、海量评论情感与退货归因批量打标 |
| **电商 · 审核单据** | `pack-ecommerce` | 新出台的售后/发票/赔付特殊条款分钟级上线覆盖、疑难拒审案例避坑 | **头号蒸馏靶点**：日均高频、口径固定的退换货审单、发票/资质核验、理赔判定（8B/0.8B LoRA 提准降本 10×） |
| **内部研发沉淀** | `pack-engineering` | 连续同错 2 次自动沉淀编码避坑规则、架构 ADR/禁改区约束、排障 Skill | 代码规范自动审查小模型、CI 失败日志根因归类、记忆 `jev-gate` 判定小模型 |

---

## 4. 6 周分阶段实施路线（先交付可用价值，再点亮双飞轮）

- **Phase 1（Week 1–2）：中台基座 + 账本先行 + 研发域上线**
  - 在 `kernel/` 落地 `TencentDB-Agent-Memory` 裁剪二开版，移植 Hindsight 45 规则脱敏并接通 ClickHouse `atif_ledger` 落盘；
  - 启用 `pack-engineering`，团队 Coding Agent 经 `MemoryProxy` 接入，立刻跑通 CodeGraph + Wiki + Skill + 轨迹采集。
- **Phase 2（Week 3–4）：通用双时序本体侧车 + 电商三场景上线**
  - 启动 `services/ontology-rsi/`（Cognee + FalkorDB + 双时间/证据计数扩展），挂载 `pack-ecommerce`（导购/运营/审核单据本体、电商 PII 扩展、工具插件）；
  - 跑通 `as_of(turn_ts)` 点时查询与首批电商/研发黄金回归评测集。
- **Phase 3（Week 5–6）：外飞轮闭环 + 0.8B 小模型与内飞轮插件打通**
  - 接通 `DecisionProvider` 跑开源 `hs-decide-1-flash`（0.8B），点亮外飞轮（防抖触发 → 反馈入图 → 克隆沙盒 Eval 闸门 → CAS 原子回灌/秒回滚）；
  - 启动 `plugins/posttrain-plugin/`，优先拿 **审核单据 + `jev-gate` 决策日志** 跑通第一轮 `Prepare 冻结 → 审批 → LoRA 训练 → 盲测逐题 Diff → Proxy 灰度切流`。
