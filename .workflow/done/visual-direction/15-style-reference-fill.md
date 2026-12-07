# 15: 画风参考统一按“同类优先、不够用异性补满”挑选，确认入库按钮与后端门槛一致

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W4
**Files:** packages/creator/src/pipeline/art/drawing.ts（`selectStyleReferences`）, packages/creator/src/style-library/analysis/steps.ts（`pickStyleReferences`）, packages/ui/src/pages/styles/detail/StyleDetailPage.tsx, tests/unit/art-style-reference-selection.test.ts, tests/unit/style-library.test.ts, tests/fixtures/cassettes/style-library/, docs/visuals.md
**Read first:** spec「How it is built · 出图提示词」；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/followups.md` 的 W3-02、T14-01；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/README-w3.md`「参考图实际挑选」
**Check:** `NL_REPLAY=strict pnpm exec vitest run tests/unit/art-style-reference-selection.test.ts tests/unit/style-library.test.ts && pnpm typecheck` → 通过，且有用例断言画风库试画/样本在同性别参考不足 4 张时用异性参考补满 (on base: 两个文件通过；没有这条用例，画风库挑选器会排除异性)

- [x] 所有者裁决（2026-12-07）：立绘画风参考不足 4 张同类时，用异性/年龄段不符的参考补满。生产出图（`selectStyleReferences`）和画风库样本/试画（`pickStyleReferences`）用同一个排序函数：匹配 > 无标签 > 冲突，库内顺序平分，截到 4 张。删掉第二套实现，不留两种行为。
- [x] 场景、CG 的挑选不变；没有任何匹配组时按库内顺序（现有行为）。
- [x] 画风详情页“确认入库”按钮的可用条件与后端 `style-library/commands.ts` 的门槛一致：任何参考模式都要至少 1 张已确认样本，按钮禁用时说明原因（四种语言）。
- [x] 改动若让样本/试画请求的参考图顺序变了，按 `tests/fixtures/cassettes/style-library/README.md` 的命令重录。
- [x] `docs/visuals.md` 写明补满规则。

## Progress

**Base commit:** 06830991c25cfa09712f79557cae1dbabe17acac（实现提交 `965cba0e`，`visual-direction/integration` 合并无冲突、`pnpm-lock.yaml` 未变）

**Check after:** 证据存于 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task15/`：

- `task-check.txt` — `NL_REPLAY=strict pnpm exec vitest run tests/unit/art-style-reference-selection.test.ts tests/unit/style-library.test.ts && pnpm typecheck` 退出 0（2 文件 44 通过，`tsc --noEmit` 通过）
- `pnpm-check.txt` — `NL_REPLAY=strict pnpm check` 退出 0（`tsc --noEmit` + `biome check` & `stylelint` 0 error、17 既有 warning + vitest 197 文件 2497 通过 / 2 跳过）
- `e2e.txt` + `e2e-rerun.txt` — `pnpm build` 退出 0 + headless Playwright 全量（8 worker）121 通过 / 3 跳过 / 2 并发超时（`m3-controls.spec.ts:239`、`m4-window-state.spec.ts:95`）；两文件单独重跑 `e2e-rerun.txt` 10 通过 / 0 失败（退出 0）
- `e2e-workers4.txt` + `e2e-rerun-join-and-style.txt` — headless Playwright 全量（`--workers=4`）122 通过 / 3 跳过 / 1 竞态（`m4-import-join.spec.ts:74`）；`m4-import-join.spec.ts` 与 `style-library.spec.ts` 单独重跑 `e2e-rerun-join-and-style.txt` 4 通过 / 0 失败（退出 0）

**Review:** pass (base 06830991c25cfa09712f79557cae1dbabe17acac, reviewer vd15-reviewer)（发现 1 项 biome 导入顺序问题与 1 项仅年龄段单测补充建议，均已修复后通过）
