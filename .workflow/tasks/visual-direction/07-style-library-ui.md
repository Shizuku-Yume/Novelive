# 07: 画风库界面

**Effort:** visual-direction
**Blocked by:** 04
**Base branch:** bible-ui-craft-main
**Covers:** W1
**Files:** packages/ui/src/pages/styles/（新）, packages/ui/src/shell/AppShell.tsx（侧边栏入口）, packages/ui/src/locales/*/styles.json（新，4 种语言）, tests/e2e/style-library.spec.ts（新）, docs/ux.md
**Read first:** spec「画风库」；`DESIGN.md`（bible-ui-craft 落地后的版本）；standards「Code conventions」；界面建议 `.workflow/research/visual-direction-ui.md`
**Check:** `pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/style-library.spec.ts` → 通过 (on base: spec 文件尚不存在)

- [ ] 侧边栏“画风库”入口；列表页（名称、状态、参考模式）；新建：命名、上传参考图、可选描述。
- [ ] 详情页用 Stepper 显示四步进度（停止 / 继续 / 失败重试）；分类和标签可改；样本待确认；试画与同性别参考图并排，可改描述重画，“确认入库”；“用生成样本 / 用原图”切换并说明原图效果更好、导出只带样本。
- [ ] 遵守 DESIGN.md：只用 Tokens，`<ScrollArea>`，无细长文字胶囊、圆点状态、底线滑条、实线聚焦描边；4 种语言齐全（`node tools/i18n/locales.ts extract`，`tests/unit/m5-locales.test.ts` 通过）。
- [ ] e2e 用合成录制走完新建→分析→确认入库，以及中途停止后继续；截图（深色、浅色，1440×900）存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/`，交 design-advisor 复核并修掉 blocking/major。
- [ ] wire 画风库 IPC 命令与事件 from 04；更新 `docs/ux.md` 画风库一节。

开始条件：bible-ui-craft 收口完成（`bible-ui-craft-main` 含其 05 gate）；编排在启动本任务前把它合入 `visual-direction/integration`。
