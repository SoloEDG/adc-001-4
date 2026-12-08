# 运行记录目录（adc-001 迁移恢复验证）

本目录保存 `npm run verify`（`node scripts/verify-resume.ts`）的全部证据：

- `runs/RUN-XXXX-<slug>/record.json` — 单次运行的完整不可变记录：源/目标拓扑版本、输入检查点摘要、容量校验、两次中断与失败阶段、各版确认边界、防重写探测、写入账本、状态摘要、恢复结论、断言结果。
- `runs/RUN-XXXX-<slug>/report.md` — 同一运行的中文可读报告。
- `runs/RUN-XXXX-<slug>/events.jsonl` — 引擎事件流（每行一个 JSON 事件）。
- `runs/RUN-XXXX-<slug>/state/boundary-after-interrupt-1.json`、`boundary-after-interrupt-2.json` — 两次中断后的确认边界快照。
- `runs/RUN-XXXX-<slug>/state/boundary-resume-ready-2.json` — 第二次中断并改参后的活动边界（新边界覆盖旧指针，但 `source` 检查点来源原样保留）。
- `runs/RUN-XXXX-<slug>/state/boundary-complete.json` / `recovery.json` — 最终边界与逐项恢复校验。
- `runs/RUN-XXXX-<slug>/state/capacity-block.json` — 容量闸门负例的拦截报告。
- `index.jsonl` — 只追加的运行索引；`INDEX.md` — 由全部 record.json 重新生成的汇总索引。
- `suites/<suite-id>/console.txt` — 每次脚本执行的控制台核对清单。

**不可变约定**：运行目录内所有证据产物以 `fs.writeFileSync(..., { flag: 'wx' })` 独占创建；再次运行脚本只会分配新的 RUN 编号并追加 `index.jsonl`，绝不覆盖历史运行目录。本 README 与 `INDEX.md` 是由运行记录派生的导航文件，可随每次执行刷新。
