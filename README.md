# adc-001 Checkpoint Transfer Lab

Local run

```bash
npm ci
npm run dev
```

Container run

```bash
docker compose up --build
```

The workbench runs deterministic checkpoint migration scenarios in the browser. Tensor and optimizer digests are sample data.

## 迁移中断恢复验证（acceptance harness）

核心恢复规则实现在 [`src/migration.ts`](src/migration.ts)（纯 TypeScript，无 React/Node 依赖，`npm run typecheck` 通过）：

- **确认边界续传**：迁移进度只按已确认分片计数；恢复时从最后一个确认分片（边界）之后的清单继续。
- **边界前分片禁止重复写入**：`MigrationSession.writeShard` 同时受确认前缀游标（`BOUNDARY_REWRITE_FORBIDDEN`）和持久化写入账本去重（`DUPLICATE_WRITE`）保护。
- **容量闸门**：每个目标拓扑版本在恢复/改参后都经 `validateTopology` 校验，越界即抛 `CAPACITY_VIOLATION` 并阻止写入；容量规划采用 best-fit-decreasing，不可行时返回结构化错误。
- **边界覆盖与来源保留**：新边界快照覆盖活动指针，但每份 `BoundaryCheckpoint.source` 都内嵌输入检查点摘要（ID / step / tensor 摘要 / 清单摘要 / 源拓扑版本与放置摘要），并携带完整历史。
- **拓扑版本化**：源拓扑与每个目标拓扑版本（含第二次中断后的节点数变更）都有版本号、节点布局、容量报告与放置摘要。

浏览器工作台（`src/App.tsx` + [`src/scenario.ts`](src/scenario.ts)）通过同一个 `LabScenario` 控制器交互式演练同一剧本：开始（S0/S1 后中断 #1）→ 从 S1 续传（含前缀重写探测，S2/S3 后中断 #2）→ 选择改参节点数/容量并过容量闸门（参数不可行时就地拦截、可重试）→ 从 S3 恢复并显示逐项 MATCH、写入账本与事件流。该控制器另有 Node 冒烟脚本覆盖成功路径、拦截后改参重试与初始容量守卫。

运行端到端验证剧本（两次连续中断，第二次中断后改变节点数；随后以修改参数重跑；外加容量负例）：

```bash
npm run verify          # = node scripts/verify-resume.ts
```

剧本内容：

1. `RUN-* baseline-two-interruptions`：4 节点 × 128 GB → 中断 #1（失败阶段 `write`，边界 S1）→ 续传 S2/S3 → 中断 #2（失败阶段 `commit`，边界 S3 覆盖 S1）→ 改参为 3 节点 × 128 GB 承载尾部 S4/S5 → 恢复，6/6 摘要 MATCH，结论 `RECOVERY_OK`。
2. `RUN-* param-rescale-tight-capacity`：修改参数为 6 节点 × 96 GB → 第二次中断后改为 2 节点 × 96 GB，重新校验容量、状态摘要与恢复结论，同样 `RECOVERY_OK`。
3. `RUN-* capacity-guard-blocked`：改参为 1 节点 × 40 GB（尾部 96 GB 不可行），容量闸门拦截恢复，零新写入，结论 `BLOCKED_CAPACITY`。

产物在 [`records/`](records/)：每个运行一个不可变目录 `records/runs/RUN-XXXX-<slug>/`（`record.json` 完整记录、`report.md` 中文报告、`events.jsonl` 事件流、`state/` 各版边界快照、`recovery.json`）；`records/index.jsonl` 为只追加索引，`records/INDEX.md` 为汇总索引，`records/suites/<suite-id>/console.txt` 保存每次执行的断言清单。

**历史运行不可覆盖**：运行产物以独占模式（`flag: 'wx'`）创建，重复执行 `npm run verify` 只会分配新的 `RUN-XXXX` 编号并追加索引；已存在运行目录的字节不会被修改（可对 `records/runs/RUN-0001*` 等做 `sha256sum` 前后比对）。

类型检查与生产构建：

```bash
npm run typecheck
npm run build
```
