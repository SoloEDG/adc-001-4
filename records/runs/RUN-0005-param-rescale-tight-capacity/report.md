# RUN-0005 · 改参复验：节点 6 → 2，单节点容量收紧为 96 GB

- 运行 ID：`RUN-0005`
- 验证套件：`suite-20261208145742`
- 记录生成时间（墙钟）：2026-12-08T14:57:42.335Z
- 场景时钟起点：2026-12-08T09:41:03.000Z（确定性模拟时间）
- **恢复结论：`RECOVERY_OK`**
- 断言通过：30/30

## 1. 拓扑版本与容量

| 角色 | 拓扑版本 | 节点数 | 单节点容量 | 覆盖范围 | 容量校验 | 放置摘要 |
| --- | --- | --- | --- | --- | --- | --- |
| 源（检查点来源） | `source-topo-v1-4n-c128-roundrobin` | 4 | 128 GB | all-shards | ✅ 通过 | worker-01[S0+S4=96/128GB]；worker-02[S1+S5=114/128GB]；worker-03[S2=48/128GB]；worker-04[S3=66/128GB] |
| 目标 | `target-topo-v1-6n-c96` | 6 | 96 GB | all-shards | ✅ 通过 | worker-01[S3=66/96GB]；worker-02[S1=60/96GB]；worker-03[S0+S4=96/96GB]；worker-04[S5=54/96GB]；worker-05[S2=48/96GB]；worker-06[空=0/96GB] |
| 目标 | `target-topo-v2-2n-c96` | 2 | 96 GB | pending-suffix | ✅ 通过 | worker-01[S4+S5=96/96GB]；worker-02[空=0/96GB] |

容量校验明细：

- `source-topology` @ `source-topo-v1-4n-c128-roundrobin`：通过（用 324/512 GB；违规 0 项）
- `target-v1-planning` @ `target-topo-v1-6n-c96`：通过（用 324/576 GB；违规 0 项）
- `resume-after-interrupt-1` @ `target-topo-v1-6n-c96`：通过（用 324/576 GB；违规 0 项）
- `target-v2-after-parameter-change` @ `target-topo-v2-2n-c96`：通过（用 96/192 GB；违规 0 项）
- `topology-change-gate` @ `target-topo-v2-2n-c96`：通过（用 96/192 GB；违规 0 项）
- `resume-after-interrupt-2` @ `target-topo-v2-2n-c96`：通过（用 96/192 GB；违规 0 项）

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
- 当时目标拓扑：`target-topo-v1-6n-c96`
- 边界快照：`state/boundary-after-interrupt-1.json`

剩余清单（尚未确认，不计入完成进度）：

| Shard | 权重(T+O) | Tensor digest | 计划节点 | 目标拓扑 |
| --- | --- | --- | --- | --- |
| S2 | 48 GB (16+32) | `53b8` | worker-05 | `target-topo-v1-6n-c96` |
| S3 | 66 GB (22+44) | `c184` | worker-01 | `target-topo-v1-6n-c96` |
| S4 | 42 GB (14+28) | `14da` | worker-03 | `target-topo-v1-6n-c96` |
| S5 | 54 GB (18+36) | `7f33` | worker-04 | `target-topo-v1-6n-c96` |

### 中断 #2

- 失败阶段：`commit`
- 原因：第二次中断：目标拓扑提交阶段控制面 ACK 丢失，迁移进程终止
- 时刻（场景时钟）：2026-12-08T09:41:29.000Z
- 确认边界：`S3`（已确认 4/6）
- 已确认分片：`[S0, S1, S2, S3]`
- 当时目标拓扑：`target-topo-v1-6n-c96`
- 边界快照：`state/boundary-after-interrupt-2.json`
- 中断后改参：`target-topo-v1-6n-c96`（6 节点） → `target-topo-v2-2n-c96`（2 节点 × 96 GB）；容量：✅ 满足

剩余清单（尚未确认，不计入完成进度）：

| Shard | 权重(T+O) | Tensor digest | 计划节点 | 目标拓扑 |
| --- | --- | --- | --- | --- |
| S4 | 42 GB (14+28) | `14da` | worker-03 | `target-topo-v1-6n-c96` |
| S5 | 54 GB (18+36) | `7f33` | worker-04 | `target-topo-v1-6n-c96` |

## 4. 边界防重写探测

| 探测分片 | 结果错误码 | 说明 |
| --- | --- | --- |
| S0 | `BOUNDARY_REWRITE_FORBIDDEN` | shard S0 is at or before confirmed boundary S1; it must not be written again |
| S1 | `BOUNDARY_REWRITE_FORBIDDEN` | shard S1 is at or before confirmed boundary S1; it must not be written again |

## 5. 写入账本（实际提交记录）

| Seq | Shard | 目标拓扑 | 节点 | 大小(T+O) | Digest | 校验 | 时刻 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | S0 | `target-topo-v1-6n-c96` | worker-03 | 54 GB | `a91c` | ✅ | 2026-12-08T09:41:07.000Z |
| 2 | S1 | `target-topo-v1-6n-c96` | worker-02 | 60 GB | `e20f` | ✅ | 2026-12-08T09:41:11.000Z |
| 3 | S2 | `target-topo-v1-6n-c96` | worker-05 | 48 GB | `53b8` | ✅ | 2026-12-08T09:41:20.000Z |
| 4 | S3 | `target-topo-v1-6n-c96` | worker-01 | 66 GB | `c184` | ✅ | 2026-12-08T09:41:24.000Z |
| 5 | S4 | `target-topo-v2-2n-c96` | worker-01 | 42 GB | `14da` | ✅ | 2026-12-08T09:41:35.000Z |
| 6 | S5 | `target-topo-v2-2n-c96` | worker-01 | 54 GB | `7f33` | ✅ | 2026-12-08T09:41:39.000Z |

## 6. 状态摘要与恢复结论

- 最终已确认分片：`[S0, S1, S2, S3, S4, S5]`（6/6，进度 100%）
- 最终剩余分片：`[]`
- 活动边界：`S5`；最近失败阶段：`commit`

| Shard | 期望 digest | 恢复观测 | 结果 | 落盘节点 | 写入 Seq |
| --- | --- | --- | --- | --- | --- |
| S0 | `a91c` | `a91c` | MATCH ✅ | worker-03 | 1 |
| S1 | `e20f` | `e20f` | MATCH ✅ | worker-02 | 2 |
| S2 | `53b8` | `53b8` | MATCH ✅ | worker-05 | 3 |
| S3 | `c184` | `c184` | MATCH ✅ | worker-01 | 4 |
| S4 | `14da` | `14da` | MATCH ✅ | worker-01 | 5 |
| S5 | `7f33` | `7f33` | MATCH ✅ | worker-01 | 6 |

- 期望摘要：`a91c-e20f-53b8-c184-14da-7f33`
- 观测摘要：`a91c-e20f-53b8-c184-14da-7f33`
- 恢复结论：**RECOVERY_OK**（checkpoint `checkpoint-48200` @ step 48200）

## 7. 断言清单

- ✅ RUN-0005 源拓扑容量满足 — 4 节点总用 324/512 GB
- ✅ RUN-0005 输入检查点摘要固定 — a91c-e20f-53b8-c184-14da-7f33
- ✅ RUN-0005 输入检查点总量 324 GB — 324 GB
- ✅ RUN-0005 目标 v1 容量满足（全量规划） — 6 节点总用 324/576 GB
- ✅ RUN-0005 中断#1 已确认前缀正确 — S0,S1
- ✅ RUN-0005 中断#1 剩余清单正确 — S2,S3,S4,S5
- ✅ RUN-0005 中断#1 进度只计确认分片 — 33.33%（未确认分片不计入）
- ✅ RUN-0005 中断#1 检查点来源摘要完整
- ✅ RUN-0005 恢复#1 容量闸门通过
- ✅ RUN-0005 边界保护：S0 重复写入被拒 — BOUNDARY_REWRITE_FORBIDDEN
- ✅ RUN-0005 边界保护：S1 重复写入被拒 — BOUNDARY_REWRITE_FORBIDDEN
- ✅ RUN-0005 重复写入探测后账本仍为 2 条 — 2 writes
- ✅ RUN-0005 中断#2 新边界覆盖旧边界 — S1 -> S3
- ✅ RUN-0005 中断#2 已确认前缀正确 — S0,S1,S2,S3
- ✅ RUN-0005 中断#2 剩余清单正确 — S4,S5
- ✅ RUN-0005 中断#2 检查点来源未丢失 — checkpoint-48200
- ✅ RUN-0005 中断#2 边界历史保留首次中断 — 7 history entries
- ✅ RUN-0005 中断#2 后写入账本仅含 S0..S3 各一次 — S0,S1,S2,S3
- ✅ RUN-0005 改参后目标 v2 容量满足 — 2 节点；尾部 S4=42GB + S5=54GB
- ✅ RUN-0005 新活动边界覆盖旧指针且指向 v2 — target-topo-v2-2n-c96
- ✅ RUN-0005 恢复#2 容量闸门通过
- ✅ RUN-0005 最终阶段写入数量=剩余分片数 — 2 new writes
- ✅ RUN-0005 最终恢复结论 RECOVERY_OK — RECOVERY_OK
- ✅ RUN-0005 恢复摘要与输入检查点一致 — a91c-e20f-53b8-c184-14da-7f33
- ✅ RUN-0005 全部 6 分片逐项 MATCH — S0:MATCH S1:MATCH S2:MATCH S3:MATCH S4:MATCH S5:MATCH
- ✅ RUN-0005 写入账本每分片恰好一次 — S0,S1,S2,S3,S4,S5
- ✅ RUN-0005 已确认前缀分片未在恢复阶段重写 — prefix seqs 1,2,3,4
- ✅ RUN-0005 尾部分片全部写入新拓扑 v2 — S4@worker-01 S5@worker-01
- ✅ RUN-0005 最终进度 100% 且剩余清单为空 — 100%
- ✅ RUN-0005 运行证据文件齐全且位于 RUN 目录内 — 6 evidence files

---
_本报告由 `scripts/verify-resume.ts` 确定性生成；同目录 `record.json` 为不可变完整运行记录，`events.jsonl` 为事件流，`state/` 保存各次确认边界快照。重新运行验证会生成新的 RUN 目录，不会覆盖本运行。_
