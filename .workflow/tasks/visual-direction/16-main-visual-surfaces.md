# 16: 主视觉接到作品概览封面、侧栏缩略图和“导入的作品”卡片

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W2
**Files:** packages/ui/src/pages/work/WorkPage.tsx（`HeroCard`）, packages/ui/src/shell/AppShell.tsx（侧栏当前作品与作品包缩略图）, packages/ui/src/pages/library/LibraryPage.tsx + LibraryPage.module.css（`PackageWorkCard`、355 行字面量间距）, packages/creator/src/share/installed.ts 及其契约类型, tests/e2e/main-visual-cover.spec.ts, 相关 UI 单测
**Read first:** spec「主视觉」相关段；`.workflow/done/visual-direction/12-main-visual-cover.md`（书库封面已有的接法：`resourceUrl` + 版本 query + 失败回退 `GradientCover`）；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/followups.md` 的 T14-02、T14-03、T14-06；`DESIGN.md`
**Check:** `pnpm typecheck && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/main-visual-cover.spec.ts` → 通过，且断言作品概览封面、侧栏缩略图、导入的作品卡片三处都显示主视觉，没有主视觉时回退渐变 (on base: 现有用例通过；三处断言不存在，三处都是 `GradientCover`)

- [ ] 作品概览 `HeroCard`、侧栏“当前作品”缩略图用主视觉，和书库封面同一个取图函数（版本 query、加载失败回退 `GradientCover`），不复制第二份。
- [ ] 作品包导入的作品：`share/installed.ts` 透出包内主视觉的路径与版本，“导入的作品”卡片和侧栏作品包缩略图同样显示；包里没有主视觉时回退渐变。
- [ ] 换主视觉后三处都即时更新（版本 query 变化）。
- [ ] `LibraryPage.module.css:355` 的 `gap: 2px` 改用间距 Token。
- [ ] 深色 + 浅色截图（书库两个页签、作品概览、侧栏）交 design-advisor 复核，证据放 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task16/`。
