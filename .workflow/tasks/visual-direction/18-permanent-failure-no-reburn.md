# 18: 造型候选因永久性原因整组失败后，重开工程不再自动重画

**Effort:** visual-direction
**Blocked by:** None
**Files:** packages/creator/src/project/production/session.ts（工作台造型候选批次与重开恢复，~1800-1850、~2640）, 失败标记的持久化位置（现有数据库表或工程状态，任务定）, tests/integration/production-reopen-gate.test.ts, tests/unit/visual-workbench*.test.ts
**Read first:** `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/followups.md` 的 R2-m6；`.workflow/done/visual-direction/06-workbench-core.md`；`packages/creator/src/pipeline/art/paint.ts` 的失败分类（`unsupported`、内容审核拒绝、预算等）
**Check:** `NL_REPLAY=strict pnpm exec vitest run tests/integration/production-reopen-gate.test.ts tests/unit/visual-workbench.test.ts tests/unit/visual-workbench-state.test.ts && pnpm typecheck` → 通过，且有用例：因模型不支持（如透明底不支持）或内容审核拒绝整组失败的造型，关闭再打开工程不发任何出图请求，工作台仍显示失败和手动重试入口；网络类一时失败仍按现有规则恢复 (on base: 文件通过；永久性失败重开会再画一批)

- [ ] 区分永久性失败（模型不支持、内容审核拒绝等重试也不会变的结论）和一时失败（网络、超时、限流）。永久性失败的组持久化“已放弃自动重试”的标记，重开工程、恢复探针都不再自动出图。
- [ ] 工作台对这类组显示失败原因和手动“重画”；手动重画成功或换模型后清掉标记。
- [ ] 一时失败的现有恢复行为不变；把现在钉死“每会话一轮”的测试改成区分两类的断言，不删弱。
- [ ] 失败计数和空组投影（`workbenchFailed`、`emptyCostumeGroups`）重开后仍正确。
