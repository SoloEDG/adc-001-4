# 迁移恢复验证 · 运行记录索引

每个 `RUN-XXXX-*` 目录是一次不可变运行（`record.json` 以独占模式创建，重复执行脚本会分配新 RUN 编号）。`index.jsonl` 为只追加索引。

当前共 6 次运行；索引由全部 record.json 重新生成，不改动任何历史运行目录。

| Run | 场景 | 参数(初始→改后) | 结论 | 断言 | 源拓扑 | 目标拓扑 | 最终已确认 | 失败阶段 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [RUN-0001](RUN-0001-baseline-two-interruptions/report.md) | 基线场景：连续两次中断，第二次中断后节点数 4 → 3 | 4n/128GB → 3n/128GB | **RECOVERY_OK** | 30/30 | `source-topo-v1-4n-c128-roundrobin` | `target-topo-v1-4n-c128, target-topo-v2-3n-c128` | [S0,S1,S2,S3,S4,S5] | write+commit |
| [RUN-0002](RUN-0002-param-rescale-tight-capacity/report.md) | 改参复验：节点 6 → 2，单节点容量收紧为 96 GB | 6n/96GB → 2n/96GB | **RECOVERY_OK** | 30/30 | `source-topo-v1-4n-c128-roundrobin` | `target-topo-v1-6n-c96, target-topo-v2-2n-c96` | [S0,S1,S2,S3,S4,S5] | write+commit |
| [RUN-0003](RUN-0003-capacity-guard-blocked/report.md) | 容量闸门负例：改参为 1 节点 × 40 GB，尾部 96 GB 无法放入 | 4n/128GB → 1n/40GB | **BLOCKED_CAPACITY** | 24/24 | `source-topo-v1-4n-c128-roundrobin` | `target-topo-v1-4n-c128` | [S0,S1,S2,S3] | write+commit |
| [RUN-0004](RUN-0004-baseline-two-interruptions/report.md) | 基线场景：连续两次中断，第二次中断后节点数 4 → 3 | 4n/128GB → 3n/128GB | **RECOVERY_OK** | 30/30 | `source-topo-v1-4n-c128-roundrobin` | `target-topo-v1-4n-c128, target-topo-v2-3n-c128` | [S0,S1,S2,S3,S4,S5] | write+commit |
| [RUN-0005](RUN-0005-param-rescale-tight-capacity/report.md) | 改参复验：节点 6 → 2，单节点容量收紧为 96 GB | 6n/96GB → 2n/96GB | **RECOVERY_OK** | 30/30 | `source-topo-v1-4n-c128-roundrobin` | `target-topo-v1-6n-c96, target-topo-v2-2n-c96` | [S0,S1,S2,S3,S4,S5] | write+commit |
| [RUN-0006](RUN-0006-capacity-guard-blocked/report.md) | 容量闸门负例：改参为 1 节点 × 40 GB，尾部 96 GB 无法放入 | 4n/128GB → 1n/40GB | **BLOCKED_CAPACITY** | 24/24 | `source-topo-v1-4n-c128-roundrobin` | `target-topo-v1-4n-c128` | [S0,S1,S2,S3] | write+commit |
