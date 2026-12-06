# 06: 视觉设定工作台后台：定稿状态、版本、制作放行与开关

**Effort:** visual-direction
**Blocked by:** 03, 05
**Base branch:** bible-ui-craft-main
**Covers:** W7
**Delivers:** 工作台快照与命令（08 使用），作品设置 `autoFinalize` / `confirmFirstChapter`（09 使用）
**Files:** packages/creator/src/project/production/session.ts, packages/creator/src/scheduler/**, packages/creator/src/pipeline/art/{candidates,install}.ts, packages/creator/src/contract/*（ProductionSnapshot.visual 与新命令）, packages/creator/src/bible/editing/*（Agent 改卡片走设定修改提议）, packages/format/src/model（作品设置）, tests/unit/visual-workbench.test.ts（新）, tests/unit/m1b-production-settings.test.ts, tests/unit/m2-work-settings.test.ts, docs/creation-pipeline.md, docs/bible.md
**Read first:** spec「视觉设定工作台」「确认点 2」「How it is built · 工作台状态」；decisions「2026-12-06 - 视觉设定工作台的定稿取代确认点 1，确认点 2 改为开关」；bible-ui-craft 落地后的 `bible/editing` 提议模型
**Check:** `pnpm exec vitest run tests/unit/visual-workbench.test.ts tests/unit/m1b-production-settings.test.ts tests/unit/m2-work-settings.test.ts && pnpm typecheck` → 通过 (on base: 后两个文件通过；第一个尚不存在)

- [x] 每张卡（画风、角色）有草稿 / 定稿；候选版本历史、修改意见存工程数据库；“在这张基础上改”：修改意见 + 张数重画，可恢复旧版。
- [x] 画风定稿后才画造型候选；画风和第一章主要角色全部定稿后第一章自动开始制作；其余角色定稿后用到它的图才开工。替换 `prepareVisual` 的三分支与 `confirmWithReferences`。
- [x] 作品设置 `autoFinalize`（默认关，取代“已有参考图时停在确认点 1”）与 `confirmFirstChapter`（默认开，`scheduler/chapter/publish.ts` 读它）；旧工程的旧字段迁移。
- [x] 主视觉不再决定画风；画风定稿后画一张，用于作品主色和书库封面。
- [x] Agent 修改卡片走现有设定修改提议（bible-ui-craft 落地后的模型）。
- [x] 快照推给界面，替换 `ProductionSnapshot.visual` 里固定 3 张主视觉的契约；更新 `docs/creation-pipeline.md`、`docs/bible.md`（`figure` 字段、画风来源）。
- [x] 关掉 `confirmFirstChapter` 时第一章发布后后续章节继续制作、不进入待确认（W7，单元或集成测试覆盖）。

开始条件：bible-ui-craft 收口完成（`bible-ui-craft-main` 含其 05 gate）；编排在启动本任务前把它合入 `visual-direction/integration`。

## Progress

**Base commit:** 7119a2ce（visual-direction/integration 任务 03 归档后的 tip，亦含 05/07；落地前 `git merge visual-direction/integration` 为 Already up to date——integration tip 即本分支 HEAD，无新提交、无冲突、pnpm-lock.yaml 未变，无需重跑 Check）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task06/`：

- `check-after.txt` — 任务 Check：`pnpm exec vitest run tests/unit/visual-workbench.test.ts tests/unit/m1b-production-settings.test.ts tests/unit/m2-work-settings.test.ts`（3 文件 26 过）+ `pnpm typecheck` 均退出 0
- `check-strict.txt` — `NL_REPLAY=strict pnpm check` 退出 0（189 文件 2362 过 2 跳过 0 失败）
- `e2e.txt` — `pnpm build` 退出 0 + headless Playwright `m1b-gate.spec.ts m1b-creation-ui.spec.ts m1b-wizard.spec.ts m4-epub-screening.spec.ts m4-import-illustrations.spec.ts m1b-preparation-control.spec.ts`（13 过 0 失败；gate-full 4 过）
- `flake-reruns.txt` — 已知 flake 隔离复跑双跑证据：`m1b-art`（67/67）与 `agent-workflows`（12/12）单跑均绿，按 common.md 不作为回归
- `review.md` — 评审记录；`contract.md` — 工作台快照/命令契约（08/09 在其上构建）

**Review:** pass (base 83516d0e, reviewer r1-reviewer)；首轮 16 条 findings + v5 迁移哨兵全部修复或正确了结，无 blocker、无 should-fix，3 条 nit 不阻塞（详见 review.md）

**偏差说明：** packages/ui 收到了对新契约的最小移植（任务 Check 的 typecheck/e2e 需要；08/09 将重建真正的 UI）——VisualCandidates/confirmVisual 旧 API 死代码随本次切换删除（candidates.ts、install.confirmVisual、ArtProduction.candidates/confirmVisual、VisualCandidates/Candidate 类型），production 编译零错误；契约的交接说明见 contract.md 的 Revision 节（fx-ui 最小移植的取舍与 08/09 待办）。
