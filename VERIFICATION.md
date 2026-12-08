# 迁移中断恢复 · 验证结论（adc-001）

验证日期：2026-12-08 ｜ 执行入口：`npm run verify`（`node scripts/verify-resume.ts`）
核心实现：[`src/migration.ts`](src/migration.ts) ｜ 剧本与记录生成：[`scripts/verify-resume.ts`](scripts/verify-resume.ts)
全部证据：[`records/`](records/)（索引见 [`records/INDEX.md`](records/INDEX.md)）

## 结论

- 两个成功剧本（基线 + 改参复验）均完成**两次连续中断**，第二次中断后改变节点数，最终恢复结论 `RECOVERY_OK`，6/6 分片摘要逐项 MATCH。
- 容量闸门负例按预期拦截不可行改参，结论 `BLOCKED_CAPACITY`，拦截后零新写入。
- 每次套件 94/94 断言通过；对落盘记录的独立审计（`/tmp/audit-records.mjs`，153 项检查）全部通过。
- 连续执行两个套件生成 `RUN-0001..RUN-0006`；第二个套件运行后，`RUN-0001..RUN-0003` 全部 25 个文件 SHA-256 与运行前逐字节一致——**历史运行未被新结果覆盖**。

## 基线时间线（RUN-0001，参数 4 节点 × 128 GB → 第二次中断后 3 节点 × 128 GB）

| 步骤 | 结果 |
| --- | --- |
| 输入检查点 | `checkpoint-48200` @ step 48,200；6 分片；Tensor 108 GB + Optimizer 216 GB = 324 GB；摘要 `a91c-e20f-53b8-c184-14da-7f33`；清单摘要 `fnv1a:7db492c3`；源拓扑 `source-topo-v1-4n-c128-roundrobin` |
| 中断 #1 | 失败阶段 `write`（链路重置）；确认边界 `S1`，已确认 `[S0,S1]`（进度 33.33%，未确认不计入）；剩余清单 `[S2,S3,S4,S5]` |
| 恢复 #1 | 从 `state/boundary-after-interrupt-1.json` 加载边界；容量闸门通过；探测写 `S0/S1` 均被 `BOUNDARY_REWRITE_FORBIDDEN` 拒绝；仅写入 S2、S3 |
| 中断 #2 | 失败阶段 `commit`（控制面 ACK 丢失）；新确认边界 `S3` **覆盖**旧边界 `S1`；已确认 `[S0,S1,S2,S3]`（66.67%）；剩余 `[S4,S5]`；边界快照 `source` 块与首次完全一致（检查点来源未丢失），history 保留首次中断 |
| 改参 + 恢复 #2 | 目标拓扑 `target-topo-v2-3n-c128`（节点 4→3，仅承载尾部 S4=42 GB、S5=54 GB）；容量校验通过（96/384 GB）；从 `boundary-resume-ready-2.json` 续传 S4/S5 |
| 最终恢复 | 写入账本 seq 1..6 每分片恰好一次：S0–S3 落 `target-topo-v1-4n-c128`，S4/S5 落 `target-topo-v2-3n-c128`；观测摘要 == 输入摘要；`RECOVERY_OK`，进度 100%，剩余清单为空 |

## 修改参数后复验（RUN-0002）

参数改为 **6 节点 × 96 GB（初始）→ 2 节点 × 96 GB（第二次中断后）**，其余剧本不变：

- 目标 v1 全量规划容量通过（324/576 GB，6 节点每分片独立放置）；
- 第二次中断后 v2 尾部 S4+S5 最佳适配放置为 `worker-01[S4+S5]=96/96 GB`，容量恰好满足；
- 状态摘要仍为边界 S3（4/6）→ 最终 6/6；恢复结论 `RECOVERY_OK`，摘要一致。
- 该运行写入全新目录 `RUN-0002-param-rescale-tight-capacity/`，RUN-0001 未被改动。

## 容量约束负例（RUN-0003）

改参为 **1 节点 × 40 GB** 承载尾部 `S4(42)+S5(54)=96 GB`：

- 规划器返回 `CAPACITY_PLAN_INFEASIBLE`（`no node in 1x40GB topology can receive S5 (54 GB)`）；
- 会话容量闸门对越界快照抛出 `CAPACITY_VIOLATION`，报告 `worker-01 used 96/40 GB，overflow 56 GB`；
- 恢复被阻止，写入账本保持 4 条（S0..S3），`writesAfterBlock=0`，活动边界仍为 S3、剩余仍为 S4/S5，结论 `BLOCKED_CAPACITY`。

## 运行记录保留的字段（每条 `record.json`）

- 源拓扑版本与完整布局/容量报告：`sourceTopology`（version、nodes、placementDigest）；
- 输入检查点摘要：`inputCheckpoint`（checkpointId、globalStep、shardCount、体量、tensorDigest、manifestDigest、sourceTopologyVersion）；
- 目标拓扑版本序列：`targetTopologyVersions`（v1 初始、v2 改参后，含节点数/容量/覆盖范围/放置摘要）；
- 容量校验链：`capacityChecks`（源、v1 规划、两次恢复闸门、改参闸门、负例报告）；
- 两次中断：`interruptions[].failurePhase`（`write` / `commit`）、原因、边界、已确认分片、剩余清单、状态文件、改参联动；
- 边界快照链：`boundarySnapshots`（含不可变 `source` 与 `history`）；
- 已确认分片与状态摘要：`stateSummary.confirmedShardIds / progressPercent / remainingShardIds / boundaryShardId / lastFailurePhase`；
- 写入账本：`writeLedger`（seq、shard、拓扑版本、节点、字节、digest、时刻）；
- 防重写探测、事件流、逐项恢复结果、断言清单。

## 历史保留机制

- 运行产物全部以 `fs.writeFileSync(path, content, { flag: 'wx' })` 独占创建，已存在即报错；
- `records/index.jsonl` 只追加（每运行一行），`records/INDEX.md` 由全部 `record.json` 重新生成；
- 每次执行生成独立 `records/suites/<suite-id>/console.txt`；
- 重复执行 `npm run verify` 自动分配递增 `RUN-XXXX`，新增运行而不修改旧运行（已用 SHA-256 前后比对验证）。

## 浏览器工作台同源验证

`src/App.tsx` 已改用 `src/scenario.ts` 的 `LabScenario` 控制器驱动，与 CLI 剧本共用 `src/migration.ts` 引擎，交互路径为：开始（S0/S1 后中断 #1）→ 从边界 S1 继续（自动执行 S0/S1 重写探测，写入 S2/S3 后中断 #2）→ 选择改参节点数/容量并应用 v2（容量闸门，1 节点 × 40 GB 会就地拦截并可改参重试）→ 从边界 S3 恢复，表格逐项显示 digest MATCH 与落盘拓扑/节点，面板显示边界 chips、写入账本计数与引擎事件流。

已执行的同源校验：

- `npm run typecheck`：0 错误（含 `src/scenario.ts`、`src/App.tsx`）；
- `npm run build`（vite）：成功；
- `LabScenario` Node 冒烟（`/tmp/smoke-scenario.mjs`）：成功路径、`1n/40GB` 拦截后改 `2n/96GB` 重试成功、`2n/128GB` 初始规划不可行时禁止开始，全部通过；
- React `renderToString` SSR 冒烟：完整 App 首屏渲染成功，关键区块齐全。

## 复现

```bash
npm ci
npm run typecheck   # 通过
npm run build       # 通过（vite build）
npm run verify      # 生成新的 RUN 目录与套件记录，退出码 0 表示全部断言通过
npm run dev         # 浏览器内交互演练同一剧本
```
