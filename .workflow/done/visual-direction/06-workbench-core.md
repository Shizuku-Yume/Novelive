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

**返工第 1 轮：**

**Base commit:** 2fdea524d9ee0de052fddcba35e691d76bef6e6d

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task06/rework-round-1/`：

- `01-check.log` — 任务 Check：`pnpm exec vitest run tests/unit/visual-workbench.test.ts tests/unit/m1b-production-settings.test.ts tests/unit/m2-work-settings.test.ts && pnpm typecheck` 退出 0（3 文件 28 过）
- `02-strict-check.log` — `NL_REPLAY=strict pnpm check` 退出 0（192 文件 2430 过 2 跳过 0 失败；m4-usage-staleness 回归已修复，无 flake 复跑需求）
- `03-lint.log` — `pnpm lint` 退出 0，无 noUnusedImports（session.ts statSync / author.ts kernelRequestText 均无命中）
- `04-build-e2e.log` — `pnpm build` 退出 0 + headless Playwright `m1b-gate.spec.ts m1b-creation-ui.spec.ts m4-epub-screening.spec.ts m4-import-illustrations.spec.ts m1b-wizard.spec.ts`（12 过 0 失败）
- `05-offline-dry-run-{1,2,3}.log` — `NL_REPLAY=strict pnpm vitest run tests/integration/m1b-offline-dry-run.test.ts` 单跑 3 次均退出 0（每次 31/31 过）

**Review:** pass (base 2fdea524d9ee0de052fddcba35e691d76bef6e6d, reviewer vd06-reviewer)；3 轮评审，全部 findings 修复。

**修复项：**

- 06-a 首章语义：`confirmFirstChapter` 关掉时首章发布后后续章节不进入待确认的行为修正
- 06-b 首批造型恢复与单张失败隔离：批次中单张失败不再拖垮整批，旧版可恢复
- 06-c 图片编辑重试：400 InvalidParameter 编辑拒绝的有界重试（transient 重试、持续不支持的终结、生成端点不误重试、非参数 400 与审核拒绝不重试）
- 06-d 筛选进度：EPUB 筛选中区单卡导航/候选图计数/受控 radio 改选相关进度修正
- 06-e 卡名：卡片命名修正
- 06-f 套件确定性：m1b-offline-dry-run 等套件在 strict replay 下连续 3 次确定性通过
- 06-g m4-usage-staleness 回归：chapterWorker/ArtProduction 无调用方 usage scope 的异步模型用量归属性修复

**Gate 第 2 轮返工：**

**Base commit:** 178700cda0055c7f7fe3bde2646f11ade00e9642（本轮落地前 integration 已前移——fast-forward 合入后重跑 strict check 退出 0）

**修复项：**

- M1 预算拒绝硬停止吞没：`runCostumeJobs`（visual-workbench.ts）在计数 failed 之前扫描每条拒绝的 cause 链，命中 `SpendBudgetError` 原样重抛（整批拒绝、`budget_paused` 经 failure-kind/classify 契约透出）；`drawStyleSampleBatch` 共用 `runCostumeJobs` 自动受益（测试证实）。评审 minor：cause 链成环挂死——深走封 8 层，环上普通错误计进 failed 不挂死，环上游的预算拒绝仍在撞环前原样抛出（变异测试证实无界循环下用例挂死）。
- session.ts 准备腿 `workbenchFailed` 补 `else delete`：全成恢复批次清掉陈旧失败计数（与样张批次/重画批次同语义；变异测试证实缺 delete 时快照残留 failed: 3）。

**新增测试：** tests/unit/m1b-art.test.ts +6（预算重抛×2、cause 链包裹预算重抛、样张批次同通道、非预算爆炸计数、自环不挂死、环前预算仍重抛）；tests/integration/production-reopen-gate.test.ts +1（准备腿恢复批次全成后快照 failed 清零，变异验证非空转）。

**Check after:** 证据在 `.workflow/evidence/visual-direction/task06/fix-06/`：

- `06-changed-tests.log` — 变更测试文件 87/87 过，退出 0
- `07-task-vitest.log` / `08-typecheck.log` — 任务 Check vitest 28/28 过 + `pnpm typecheck` 均退出 0
- `09-strict-check.log` / `12-strict-check-postmerge.log` — `NL_REPLAY=strict pnpm check` 退出 0（合并 integration 前 2452 过 2 跳过 0 失败；合并后重跑亦退出 0），m1b-art 与 agent-workflows 同跑通过，无 flake 复跑
- `10-build.log` + `11-e2e.log` — `pnpm build` 退出 0 + headless Playwright `m1b-gate.spec.ts m1b-creation-ui.spec.ts` 6/6 过，退出 0

**Review:** pass (base 178700cda0055c7f7fe3bde2646f11ade00e9642, reviewer review-06)
