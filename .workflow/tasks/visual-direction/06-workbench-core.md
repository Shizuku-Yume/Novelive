# 06: 视觉设定工作台后台：定稿状态、版本、制作放行与开关

**Effort:** visual-direction
**Blocked by:** 03, 05
**Base branch:** bible-ui-craft-main
**Covers:** W7
**Delivers:** 工作台快照与命令（08 使用），作品设置 `autoFinalize` / `confirmFirstChapter`（09 使用）
**Files:** packages/creator/src/project/production/session.ts, packages/creator/src/scheduler/**, packages/creator/src/pipeline/art/{candidates,install}.ts, packages/creator/src/contract/*（ProductionSnapshot.visual 与新命令）, packages/creator/src/bible/editing/*（Agent 改卡片走设定修改提议）, packages/format/src/model（作品设置）, tests/unit/visual-workbench.test.ts（新）, tests/unit/m1b-production-settings.test.ts, tests/unit/m2-work-settings.test.ts, docs/creation-pipeline.md, docs/bible.md
**Read first:** spec「视觉设定工作台」「确认点 2」「How it is built · 工作台状态」；decisions「2026-12-06 - 视觉设定工作台的定稿取代确认点 1，确认点 2 改为开关」；bible-ui-craft 落地后的 `bible/editing` 提议模型
**Check:** `pnpm exec vitest run tests/unit/visual-workbench.test.ts tests/unit/m1b-production-settings.test.ts tests/unit/m2-work-settings.test.ts && pnpm typecheck` → 通过 (on base: 后两个文件通过；第一个尚不存在)

- [ ] 每张卡（画风、角色）有草稿 / 定稿；候选版本历史、修改意见存工程数据库；“在这张基础上改”：修改意见 + 张数重画，可恢复旧版。
- [ ] 画风定稿后才画造型候选；画风和第一章主要角色全部定稿后第一章自动开始制作；其余角色定稿后用到它的图才开工。替换 `prepareVisual` 的三分支与 `confirmWithReferences`。
- [ ] 作品设置 `autoFinalize`（默认关，取代“已有参考图时停在确认点 1”）与 `confirmFirstChapter`（默认开，`scheduler/chapter/publish.ts` 读它）；旧工程的旧字段迁移。
- [ ] 主视觉不再决定画风；画风定稿后画一张，用于作品主色和书库封面。
- [ ] Agent 修改卡片走现有设定修改提议（bible-ui-craft 落地后的模型）。
- [ ] 快照推给界面，替换 `ProductionSnapshot.visual` 里固定 3 张主视觉的契约；更新 `docs/creation-pipeline.md`、`docs/bible.md`（`figure` 字段、画风来源）。
- [ ] 关掉 `confirmFirstChapter` 时第一章发布后后续章节继续制作、不进入待确认（W7，单元或集成测试覆盖）。

开始条件：bible-ui-craft 收口完成（`bible-ui-craft-main` 含其 05 gate）；编排在启动本任务前把它合入 `visual-direction/integration`。
