# 09: 导入向导“视觉想法”与作品设置开关

**Effort:** visual-direction
**Blocked by:** 06, 07
**Files:** packages/ui/src/pages/import/{wizard.tsx,Review.tsx}, 作品设置抽屉, packages/creator/src/import/wizard/index.ts（保存视觉想法）, packages/ui/src/locales/*, tests/e2e/m1b-wizard.spec.ts, tests/e2e/m4-import-illustrations.spec.ts, tests/unit/m1b-import-wizard.test.ts, docs/ux.md
**Read first:** spec「导入向导的视觉想法」「确认点 2」；`DESIGN.md`
**Check:** `pnpm exec vitest run tests/unit/m1b-import-wizard.test.ts && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/m1b-wizard.spec.ts tests/e2e/m4-import-illustrations.spec.ts` → 通过 (on base: 通过)

- [ ] 第 3 步“插图与参考”改为可跳过的“视觉想法”：选画风库画风、补一段画风要求、拖入参考图（自动识别画风参考或人物参考，走 03 的裁切路径），保留插图勾选；去掉 `confirmWithReferences` 开关。
- [ ] 作品设置：“自动定稿”与“第一章做完后停下”（默认开）替换“已有参考图时停在确认点 1”。
- [ ] 4 种语言齐全；截图存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task09/`；更新 `docs/ux.md` 导入向导与作品设置。
- [ ] wire 画风库列表 from 04/07；wire `autoFinalize` / `confirmFirstChapter` from 06。
