# 12: 主视觉接上书库封面和作品默认主色

**Effort:** visual-direction
**Blocked by:** 10
**Covers:** W2
**Files:** packages/ui/src/pages/library/LibraryPage.tsx（及其 module.css）, packages/ui/src/pages/work/WorkSettings.tsx, packages/creator/src/pipeline/art/visual-workbench.ts（主视觉落盘后的消费）, 书库/作品快照里传封面与主色的 contract 字段, tests/unit（新测试按归属命名）, tests/e2e（书库封面截图）, docs/ux.md, docs/visuals.md
**Read first:** spec「视觉设定工作台」最后一条（主视觉用于作品主色和书库封面）；`DESIGN.md`；收尾审查 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/close-review.md` 阻塞 2
**Check:** `pnpm typecheck && pnpm lint && NL_REPLAY=strict pnpm exec vitest run <本任务新增或改动的测试文件>` → 通过；`pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/visual-workbench.spec.ts <本任务新增的书库封面用例>` → 通过 (on base: visual-workbench.spec.ts 通过；书库封面用例尚不存在)

- [ ] 作品有已生成的主视觉时，书库卡片封面显示主视觉（按封面比例裁切、沿用卡片现有的 `cover-tilt` 等样式）；没有主视觉时照旧显示 `GradientCover`。主视觉重画后封面更新。
- [ ] 主视觉生成后，从它取作品默认主色（确定性取色，算法由任务定，结果写进现在手动设置写入的同一字段）；创作者已经手动设置过主色时不覆盖，作品设置里能看出当前主色来自主视觉还是手动设置，并能恢复为主视觉取色。
- [ ] 截图（深色、浅色各一张书库，含有主视觉和无主视觉的卡片；作品设置主色区一张）存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task12/`，交 design-advisor 复核，设计系统问题按阻塞处理。
- [ ] `docs/ux.md`、`docs/visuals.md` 写明主视觉的这两个用途。
