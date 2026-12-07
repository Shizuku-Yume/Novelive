# 16: 主视觉接到作品概览封面、侧栏缩略图和“导入的作品”卡片

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W2
**Files:** packages/ui/src/pages/work/WorkPage.tsx（`HeroCard`）, packages/ui/src/shell/AppShell.tsx（侧栏当前作品与作品包缩略图）, packages/ui/src/pages/library/LibraryPage.tsx + LibraryPage.module.css（`PackageWorkCard`、355 行字面量间距）, packages/creator/src/share/installed.ts 及其契约类型, tests/e2e/main-visual-cover.spec.ts, 相关 UI 单测
**Read first:** spec「主视觉」相关段；`.workflow/done/visual-direction/12-main-visual-cover.md`（书库封面已有的接法：`resourceUrl` + 版本 query + 失败回退 `GradientCover`）；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/followups.md` 的 T14-02、T14-03、T14-06；`DESIGN.md`
**Check:** `pnpm typecheck && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/main-visual-cover.spec.ts` → 通过，且断言作品概览封面、侧栏缩略图、导入的作品卡片三处都显示主视觉，没有主视觉时回退渐变 (on base: 现有用例通过；三处断言不存在，三处都是 `GradientCover`)

- [x] 作品概览 `HeroCard`、侧栏“当前作品”缩略图用主视觉，和书库封面同一个取图函数（版本 query、加载失败回退 `GradientCover`），不复制第二份。
- [x] 作品包导入的作品：`share/installed.ts` 透出包内主视觉的路径与版本，“导入的作品”卡片和侧栏作品包缩略图同样显示；包里没有主视觉时回退渐变。
- [x] 换主视觉后三处都即时更新（版本 query 变化）。
- [x] `LibraryPage.module.css:355` 的 `gap: 2px` 改用间距 Token。
- [x] 深色 + 浅色截图（书库两个页签、作品概览、侧栏）交 design-advisor 复核，证据放 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task16/`。

## Progress

**Base commit:** 9b083553db0ceced2f8ae37dd4cfe6df86768fc4（`visual-direction/integration` 基线 `2f19635c4dd0a7aba1d1344c442dfcb9998482`，合并提交 `ff5c38912605f42a00d67803deb45164ebb4a18a`，无冲突、`pnpm-lock.yaml` 未变）

**Check after:** 证据存于 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task16/`：

- `check-after.txt` — 任务 `Check:`（`pnpm typecheck && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/main-visual-cover.spec.ts`）退出 0（4 通过 / 0 失败）；`NL_REPLAY=strict pnpm check` 退出 0（typecheck + biome/stylelint 0 error、17 既有 warning、vitest 199 文件 2507 通过 / 2 跳过）
- `e2e-full.txt` — 全量 E2E（`pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test`）：123 通过 / 3 跳过 / 2 失败（高并发负载抖动：`tests/e2e/m4-import-join.spec.ts` 与 `tests/e2e/m4-window-state.spec.ts`）；两份文件单独重跑均立即通过（1/1 与 3/3），与本任务改动无关
- `library-projects-dark.png`、`library-projects-light.png`、`library-imported-dark.png`、`library-imported-light.png`、`work-overview-dark.png`、`work-overview-light.png`、`work-overview-fallback-dark.png`、`work-overview-fallback-light.png` — 深色/浅色 1440×900 复核截图

**Review:** pass (base 9b083553, reviewer vd16-reviewer2)；首轮代码审查 `vd16-reviewer` 意见已全部修复，二轮只读复审 `vd16-reviewer2` 无阻塞或主要问题；design-advisor 复核无阻塞或主要问题。
