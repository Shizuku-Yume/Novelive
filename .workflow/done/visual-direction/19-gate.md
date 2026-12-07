# 19: 第三次收口：后续修复的整体检查与落地

**Effort:** visual-direction
**Blocked by:** 15, 16, 17, 18
**Covers:** W2, W3, W4, W8
**Check:** `NL_REPLAY=strict pnpm check && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test` → 通过（失败只允许“单独重跑 3/3 通过且在 `4aa1aea3` 上同样失败”的环境问题）(on base: `4aa1aea3` 上 check/build 通过，e2e 有 m3-controls:239、m4-window-state:95 两个环境 flake)

- [x] 逐项核对 15-18 的验收点，带 file:line 和证明它的测试，写进 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task19/gate-audit.md`，分 blocking / major / minor。
- [x] 按 `tests/fixtures/cassettes/*/README.md` 列出的每条录制命令（含参数）在集成头重录，有差异即某任务漏录，记 major。
- [x] 全量套件结果写 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task19/gate-suite.md`。
- [x] 16 的截图加画风详情页（15 的按钮）由 design-advisor 复核。
- [x] 落地：合并进集成头，归档本任务，`visual-direction-main` 快进到集成头。

## Progress

**Base commit:** 6d5e89a3fadda29e15c35fb1207c4ee993788e2f（`visual-direction/integration` 头，含任务 15–18 合并结果；门禁复核修补提交 `dbccfc53e4d43746306d6fd5680f77ae3e1a9d44`）

**Check after:** 证据存于 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task19/`：

- `gate-suite.md` — 集成头 `6d5e89a3` 初跑：`NL_REPLAY=strict pnpm check` 退出 0（201 文件 / 2536 passed / 2 skipped），`pnpm build` 退出 0，全量 headless e2e 124 passed / 3 skipped / 1 failed（`tests/e2e/m4-single-instance.spec.ts:152` Xvfb WM 注册 10s 超时；隔离重跑 3/3 全过，基线 `4aa1aea3` 同错，属环境性）
- `gate-suite-final.md` — 修补提交 `dbccfc53` 终跑：`NL_REPLAY=strict pnpm check` 退出 0（`tsc --noEmit` + `biome check` & `stylelint` 0 error / 17 既有 warning + vitest **201 文件 / 2537 passed / 2 skipped**），`pnpm build` 退出 0，全量 headless e2e **124 passed / 3 skipped / 1 failed**（`tests/e2e/m3-controls.spec.ts:239` 30s 超时；隔离重跑 3/3 全过 17.7s / 16.9s / 18.2s，且 `4aa1aea3` 干净基线同错，属环境性）
- `gate-audit.md` — 任务 15–18 逐项验收与 `followups.md` 闭环核对：**0 blocking / 0 major / 1 minor**；唯一 minor（`CostumeSection` 非空组永久性失败 UI 缺独立单测）已于 `dbccfc53` 在 `tests/unit/ui-costume-empty-retry.test.ts` 补齐
- `gate-cassettes.md` — 全量合成磁带按各 README 重录核对：**0 major / 2 minor**（无请求字节漂移）；`m1a-synthesis/README.md` 步骤名过时（`whole`→`cold`/`resume`）已于 `dbccfc53` 修正
- `gate-visual.md` — 任务 16 既有截图（8 张）加画风详情页（4 张）经 `vd19-visual` 复核：**0 blocking / 0 major / 4 minor**；其中 Minor #1（页头「确认入库」与「⋯ 更多操作」禁用态纵向错位与状态切换跳动）及 Minor #2（`.confirmHint` 断词孤行）已于 `dbccfc53` 在 `Page.tsx` / `Page.module.css` / `StyleDetailPage.tsx` / `StyleDetailPage.module.css` 修复并复拍 `after-fix-*.png` 存证
- 不阻塞收口的其余跟进项（`m2-revisions` 磁带重录重复行、亮色主题禁用主按钮对比度偏低、`T14-07` `m2-gate` Electron 重录链失效、`T14-08 / T14-09` 并行 Xvfb WM 注册 / 时序偶发超时）已记录于 `/home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/followups.md`「Task 19」节

**Review:** pass (base 6d5e89a3fadda29e15c35fb1207c4ee993788e2f, reviewer vd19-reviewer2)（初审由 `vd19-audit` / `vd19-visual` 产出，修补提交 `dbccfc53e4d43746306d6fd5680f77ae3e1a9d44` 对应改动经 `vd19-reviewer2` 复核通过）
