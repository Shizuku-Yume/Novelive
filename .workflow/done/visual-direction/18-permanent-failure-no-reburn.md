# 18: 造型候选因永久性原因整组失败后，重开工程不再自动重画

**Effort:** visual-direction
**Blocked by:** None
**Files:** packages/creator/src/project/production/session.ts（工作台造型候选批次与重开恢复，~1800-1850、~2640）, 失败标记的持久化位置（现有数据库表或工程状态，任务定）, tests/integration/production-reopen-gate.test.ts, tests/unit/visual-workbench*.test.ts
**Read first:** `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/followups.md` 的 R2-m6；`.workflow/done/visual-direction/06-workbench-core.md`；`packages/creator/src/pipeline/art/paint.ts` 的失败分类（`unsupported`、内容审核拒绝、预算等）
**Check:** `NL_REPLAY=strict pnpm exec vitest run tests/integration/production-reopen-gate.test.ts tests/unit/visual-workbench.test.ts tests/unit/visual-workbench-state.test.ts && pnpm typecheck` → 通过，且有用例：因模型不支持（如透明底不支持）或内容审核拒绝整组失败的造型，关闭再打开工程不发任何出图请求，工作台仍显示失败和手动重试入口；网络类一时失败仍按现有规则恢复 (on base: 文件通过；永久性失败重开会再画一批)

- [x] 区分永久性失败（模型不支持、内容审核拒绝等重试也不会变的结论）和一时失败（网络、超时、限流）。永久性失败的组持久化“已放弃自动重试”的标记，重开工程、恢复探针都不再自动出图。
- [x] 工作台对这类组显示失败原因和手动“重画”；手动重画成功或换模型后清掉标记。
- [x] 一时失败的现有恢复行为不变；把现在钉死“每会话一轮”的测试改成区分两类的断言，不删弱。
- [x] 失败计数和空组投影（`workbenchFailed`、`emptyCostumeGroups`）重开后仍正确。

## Progress

**Base commit:** 2fc5283f3f8426b2fae601541880952727049f38（`visual-direction/integration` 合并基线，无冲突且 `pnpm-lock.yaml` 未变；实现提交 `76f3d2cd1d3cc4a6fb16d4b664b2e6686cdb7357`，基于 `2f19635c4dd0a7aba1d1344c442dfcb79d393253`）

**Check after:** 证据存于 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task18/`：

- `check-after.txt` — `NL_REPLAY=strict pnpm exec vitest run tests/integration/production-reopen-gate.test.ts tests/unit/visual-workbench.test.ts tests/unit/visual-workbench-state.test.ts && pnpm typecheck` 退出 0（3 文件 51 通过，`tsc --noEmit` 通过）
- `pnpm-check.txt` — `NL_REPLAY=strict pnpm check` 退出 0（`tsc --noEmit` + `biome check` & `stylelint` 0 error、17 既有 warning + vitest 201 文件 2536 通过 / 2 跳过；无 flake 复跑）
- `request-body-check.txt` — 核对 `2f19635c..76f3d2cd` 变更清单，未改动任何提示词或模型/出图请求体构造器，无需重录磁带
- `e2e.txt` + `e2e-rerun.txt` — `pnpm build` 退出 0 + headless Playwright 全量（8 worker）124 通过 / 3 跳过 / 1 既有环境并行超时（`m4-single-instance.spec.ts:19` openbox WM 10s 注册超时，含 `m1b-gate.spec.ts` 与 `m1b-creation-ui.spec.ts` 全通过）；`m4-single-instance.spec.ts` 单独重跑 `e2e-rerun.txt` 3 通过 / 0 失败（退出 0）

**Review:** pass (base 2f19635c4dd0a7aba1d1344c442dfcb79d393253, reviewer vd18-reviewer)（已审未提交改动对应实现提交 `76f3d2cd1d3cc4a6fb16d4b664b2e6686cdb7357`，无 findings）
