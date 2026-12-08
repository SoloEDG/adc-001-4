# RUN-0003 · 容量闸门负例：改参为 1 节点 × 40 GB，尾部 96 GB 无法放入

- 运行 ID：`RUN-0003`
- 验证套件：`suite-20261208145734`
- 记录生成时间（墙钟）：2026-12-08T14:57:34.848Z
- 场景时钟起点：2026-12-08T09:41:03.000Z（确定性模拟时间）
- **恢复结论：`BLOCKED_CAPACITY`**
- 断言通过：24/24

## 1. 拓扑版本与容量

| 角色 | 拓扑版本 | 节点数 | 单节点容量 | 覆盖范围 | 容量校验 | 放置摘要 |
| --- | --- | --- | --- | --- | --- | --- |
| 源（检查点来源） | `source-topo-v1-4n-c128-roundrobin` | 4 | 128 GB | all-shards | ✅ 通过 | worker-01[S0+S4=96/128GB]；worker-02[S1+S5=114/128GB]；worker-03[S2=48/128GB]；worker-04[S3=66/128GB] |
| 目标 | `target-topo-v1-4n-c128` | 4 | 128 GB | all-shards | ✅ 通过 | worker-01[S1+S3=126/128GB]；worker-02[S0+S5=108/128GB]；worker-03[S2+S4=90/128GB]；worker-04[空=0/128GB] |

容量校验明细：

- `source-topology` @ `source-topo-v1-4n-c128-roundrobin`：通过（用 324/512 GB；违规 0 项）
- `target-v1-planning` @ `target-topo-v1-4n-c128`：通过（用 324/512 GB；违规 0 项）
- `resume-after-interrupt-1` @ `target-topo-v1-4n-c128`：通过（用 324/512 GB；违规 0 项）
- `target-v2-after-parameter-change` @ `target-topo-v2-1n-c40`：**失败** — CAPACITY_PLAN_INFEASIBLE：no node in 1x40GB topology can receive S5 (54 GB)
- `resume-capacity-gate-probe` @ `target-topo-v2-blocked-1n-c40`：**拒绝**（用 96/40 GB；违规 1 项）
  - 越界节点 worker-01：96/40 GB，溢出 56 GB（S4, S5）

## 2. 输入检查点摘要（检查点来源）

| 字段 | 值 |
| --- | --- |
| 检查点 ID | `checkpoint-48200` |
| 全局 step | 48200 |
| 分片数 | 6 |
| Tensor / Optimizer 体量 | 108 GB / 216 GB（合计 324 GB） |
| Tensor 摘要 | `a91c-e20f-53b8-c184-14da-7f33` |
| 清单摘要 | `fnv1a:7db492c3` |
| 源拓扑版本 | `source-topo-v1-4n-c128-roundrobin`（放置摘要 `fnv1a:792016e6`） |

## 3. 两次中断、确认边界与剩余清单

### 中断 #1

- 失败阶段：`write`
- 原因：传输链路重置：流式发送下一批分片时连接中断，worker 会话退出
- 时刻（场景时钟）：2026-12-08T09:41:16.000Z
- 确认边界：`S1`（已确认 2/6）
- 已确认分片：`[S0, S1]`
- 当时目标拓扑：`target-topo-v1-4n-c128`
- 边界快照：`state/boundary-after-interrupt-1.json`

剩余清单（尚未确认，不计入完成进度）：

| Shard | 权重(T+O) | Tensor digest | 计划节点 | 目标拓扑 |
| --- | --- | --- | --- | --- |
| S2 | 48 GB (16+32) | `53b8` | worker-03 | `target-topo-v1-4n-c128` |
| S3 | 66 GB (22+44) | `c184` | worker-01 | `target-topo-v1-4n-c128` |
| S4 | 42 GB (14+28) | `14da` | worker-03 | `target-topo-v1-4n-c128` |
| S5 | 54 GB (18+36) | `7f33` | worker-02 | `target-topo-v1-4n-c128` |

### 中断 #2

- 失败阶段：`commit`
- 原因：第二次中断：目标拓扑提交阶段控制面 ACK 丢失，迁移进程终止
- 时刻（场景时钟）：2026-12-08T09:41:29.000Z
- 确认边界：`S3`（已确认 4/6）
- 已确认分片：`[S0, S1, S2, S3]`
- 当时目标拓扑：`target-topo-v1-4n-c128`
- 边界快照：`state/boundary-after-interrupt-2.json`

剩余清单（尚未确认，不计入完成进度）：

| Shard | 权重(T+O) | Tensor digest | 计划节点 | 目标拓扑 |
| --- | --- | --- | --- | --- |
| S4 | 42 GB (14+28) | `14da` | worker-03 | `target-topo-v1-4n-c128` |
| S5 | 54 GB (18+36) | `7f33` | worker-02 | `target-topo-v1-4n-c128` |

## 4. 边界防重写探测

| 探测分片 | 结果错误码 | 说明 |
| --- | --- | --- |
| S0 | `BOUNDARY_REWRITE_FORBIDDEN` | shard S0 is at or before confirmed boundary S1; it must not be written again |
| S1 | `BOUNDARY_REWRITE_FORBIDDEN` | shard S1 is at or before confirmed boundary S1; it must not be written again |

## 5. 写入账本（实际提交记录）

| Seq | Shard | 目标拓扑 | 节点 | 大小(T+O) | Digest | 校验 | 时刻 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | S0 | `target-topo-v1-4n-c128` | worker-02 | 54 GB | `a91c` | ✅ | 2026-12-08T09:41:07.000Z |
| 2 | S1 | `target-topo-v1-4n-c128` | worker-01 | 60 GB | `e20f` | ✅ | 2026-12-08T09:41:11.000Z |
| 3 | S2 | `target-topo-v1-4n-c128` | worker-03 | 48 GB | `53b8` | ✅ | 2026-12-08T09:41:20.000Z |
| 4 | S3 | `target-topo-v1-4n-c128` | worker-01 | 66 GB | `c184` | ✅ | 2026-12-08T09:41:24.000Z |

## 6. 状态摘要与恢复结论

- 最终已确认分片：`[S0, S1, S2, S3]`（4/6，进度 66.67%）
- 最终剩余分片：`[S4, S5]`
- 活动边界：`S3`；最近失败阶段：`commit`

### 容量拦截记录

- 拦截阶段：`resume-after-interrupt-2 / target-v2-capacity-gate`
- 规划错误：`CAPACITY_PLAN_INFEASIBLE` — no node in 1x40GB topology can receive S5 (54 GB)
- 闸门报告：
  - worker-01: used 96/40 GB, overflow 56 GB, shards [S4, S5]
- 拦截后新增写入数：0（必须为 0）

## 7. 断言清单

- ✅ RUN-0003 源拓扑容量满足 — 4 节点总用 324/512 GB
- ✅ RUN-0003 输入检查点摘要固定 — a91c-e20f-53b8-c184-14da-7f33
- ✅ RUN-0003 输入检查点总量 324 GB — 324 GB
- ✅ RUN-0003 目标 v1 容量满足（全量规划） — 4 节点总用 324/512 GB
- ✅ RUN-0003 中断#1 已确认前缀正确 — S0,S1
- ✅ RUN-0003 中断#1 剩余清单正确 — S2,S3,S4,S5
- ✅ RUN-0003 中断#1 进度只计确认分片 — 33.33%（未确认分片不计入）
- ✅ RUN-0003 中断#1 检查点来源摘要完整
- ✅ RUN-0003 恢复#1 容量闸门通过
- ✅ RUN-0003 边界保护：S0 重复写入被拒 — BOUNDARY_REWRITE_FORBIDDEN
- ✅ RUN-0003 边界保护：S1 重复写入被拒 — BOUNDARY_REWRITE_FORBIDDEN
- ✅ RUN-0003 重复写入探测后账本仍为 2 条 — 2 writes
- ✅ RUN-0003 中断#2 新边界覆盖旧边界 — S1 -> S3
- ✅ RUN-0003 中断#2 已确认前缀正确 — S0,S1,S2,S3
- ✅ RUN-0003 中断#2 剩余清单正确 — S4,S5
- ✅ RUN-0003 中断#2 检查点来源未丢失 — checkpoint-48200
- ✅ RUN-0003 中断#2 边界历史保留首次中断 — 7 history entries
- ✅ RUN-0003 中断#2 后写入账本仅含 S0..S3 各一次 — S0,S1,S2,S3
- ✅ RUN-0003 容量闸门以 CAPACITY_VIOLATION 拦截恢复 — CAPACITY_VIOLATION
- ✅ RUN-0003 拦截报告包含越界节点 — [{"nodeId":"worker-01","usedGb":96,"capacityGb":40,"overflowGb":56,"shardIds":["S4","S5"]}]
- ✅ RUN-0003 拦截后未产生任何新写入 — ledger=4
- ✅ RUN-0003 边界仍停在 S3、剩余清单仍为 S4/S5 — S4,S5
- ✅ RUN-0003 检查点来源在拦截后仍可追溯
- ✅ RUN-0003 运行证据文件齐全且位于 RUN 目录内 — 4 evidence files

---
_本报告由 `scripts/verify-resume.ts` 确定性生成；同目录 `record.json` 为不可变完整运行记录，`events.jsonl` 为事件流，`state/` 保存各次确认边界快照。重新运行验证会生成新的 RUN 目录，不会覆盖本运行。_
