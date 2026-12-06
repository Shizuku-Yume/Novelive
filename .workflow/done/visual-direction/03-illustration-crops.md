# 03: 插图里的每个角色裁成全身和脸部参考，外形卡看图写

**Effort:** visual-direction
**Blocked by:** 01
**Covers:** W2
**Files:** packages/creator/src/import/wizard/{illustrations,index}.ts, packages/creator/src/prompts/import.screening.md（及新的裁切提示词）, packages/creator/src/synthesis/entity-card/*, packages/creator/src/prompts/synthesis.entity-card.md, packages/creator/src/project/production/session.ts（插图→角色参考的那段，约 1049-1066）, tests/unit/illustration-crops.test.ts (新), tests/unit/m4-epub.test.ts, tests/unit/m1a-synthesis.test.ts, tests/fixtures/cassettes/m1a-synthesis/
**Read first:** spec「插图人物参考」「How it is built · 插图裁切」；research「现状问题」与 Settled 第 1–3 条
**Check:** `pnpm exec vitest run tests/unit/m4-epub.test.ts tests/unit/m1a-synthesis.test.ts tests/unit/illustration-crops.test.ts && pnpm typecheck` → 全部通过 (on base: 前两个文件通过；第三个尚不存在)

- [x] 筛选之后视觉模型给每张入选插图里的每个可识别角色输出全身（或半身）框和脸框，角色 ID 只能从候选名单复制；多人图拆给各个角色。`sharp` 按框裁切到 `source/imports/illustrations/crops/`。
- [x] 每个角色保留一张全身、一张脸部，写进设定集角色 `references`（`description` 标明全身/脸部与来源插图）；裁切不关心图片来源（EPUB、上传共用一条路）。
- [x] 插图标彩色 / 黑白：黑白只作人物参考，彩色（封面、彩页）可作画风参考候选。
- [x] 实体卡写作增加看图输入：读该角色的裁图写外形卡，看得见的细节以插图为准，插图没体现的保留文字；同时从原文判断 `figure`（性别、年龄段，01 的字段）。
- [x] 真实运行：用 Re0 第一卷插图（`/home/shizuku/文档/re0/Re：从零开始的异世界生活-01/source/imports/illustrations/`，原图不进仓库）跑一次框选+裁切，裁图与框选结果存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task03/`，人工核对爱蜜莉雅、昴各有全身和脸部、多人图被拆开；结论写进 `## Progress`。
- [x] wire `styleSchema` / `figure` 字段 from 01。

## Progress

**Base commit:** bdb2f2393ba8458f39fb995644316c6166a94fe9（分支起点；落地前 visual-direction/integration 已推进到任务 04/05/07 落地后的新头，本分支合入并在本分支内解决三处冲突：`docs/visuals.md` 双方重写同一小节的语义合并（画风库/彩色插图/纯文字兜底三条保留 04–07 侧全文，插图裁切流程并入第 2 条「原作彩色插图」）、`tests/e2e/m2-bible.spec.ts` 与 `tests/fixtures/cassettes/m1a-synthesis/author.ts` 取双方并集）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task03/`：

- `check-task.log` — `pnpm exec vitest run tests/unit/m4-epub.test.ts tests/unit/m1a-synthesis.test.ts tests/unit/illustration-crops.test.ts`（3 文件 138 过 1 跳过）+ `pnpm typecheck`（通过），exit 0
- `check-strict.log` — `NL_REPLAY=strict pnpm check` 全绿（185 文件 2307 过 2 跳过），exit 0。落地过程中的两处修复：`build.ts` 的 biome organizeImports（首轮实现添加 import 未按排序，biome `--write` 修复）；合并冲突解决时 `m2-bible.spec.ts` 并集 import 排序按本地绑定名（`synthesisWorkId` 在 `visionConnection` 前）修正。首轮检查还修复过三处：m1a-offline 磁带随实体卡提示词 v2 重录（`m1a-project.test.ts` 2 例）、`traceText.ts` 补 `import-illustration-crops` 阶段与 `import.illustration-crops` 操作的本地化标签（`ui-trace-stages.test.ts` 2 例）
- `e2e.log` — `pnpm build` + headless Playwright `tests/e2e/m4-epub-screening.spec.ts tests/e2e/m4-import-illustrations.spec.ts tests/e2e/m1b-wizard.spec.ts tests/e2e/m2-bible.spec.ts` 单次调用 11 过（15.8s），exit 0。期间遇到过一次 Electron 下载竞速（共享 worktree node_modules 多进程并发解包 `dist/locales` 冲突），与代码无关，解包完成后重跑即过；本次单次调用一次通过

真实运行（Re0 第一卷 17 张插图，证据 .workflow/evidence/visual-direction/task03/）：
裁切管线端到端跑通并达标。第一次付费运行用旧像素框契约 + gemini-3.5-flash-lite，
框选质量不达标（昴脸框裁出空白、帕克被错认成衣料/人脸、顿珍汉混混错认成昴、
ill-11/15 多人图整漏），证据留档 run1-pixel-boxes/。cropfix 改为 Gemini 原生
0–1000 归一化网格契约（[ymin,xmin,ymax,xmax]，代码换算像素）+ 提示词 v2 +
脸须在身体框内几何校验 + MIN_CROP_CONFIDENCE 0.4 后，第二次付费运行换用
gemini-4-neon 重跑：17 张 146.6s、0 failure、64 张裁图、识别 11 个角色。
人工核对达标——彩色/黑白 17/17 正确；爱蜜莉雅、菜月昴各有真正框到本人的全身和脸部
（run1 空白的 ill-3 昴脸本次正确裁出）；多人图 10 张全部正确拆分且识别无一错认；
帕克每张都是真猫不再是衣料/人脸；顿珍汉混混不再错认成昴。框紧致干净。注意：
决策文件写的视觉模型 gemini-3.8-flash 在中转不存在（model_not_found，未产生调用），
实际可用 gemini-3.5-flash-lite 与 gemini-4-carbon/hydrogen/neon，本次选 gemini-4-neon。
模型选型与成本（neon 比 flash-lite 慢约 8 倍但更准）需在决策层权衡。验收达成。

**Review:** 两轮审核。第一轮 vd03-reviewer 发现一处 blocker（裁切坐标契约用像素框，模型坐标精度不足导致真实运行不达标——已按根因修复为归一化网格契约 + 提示词 v2 + 几何校验 + 置信度门槛，重跑验收达标）；第二轮 vd03-reviewer2 终审通过。pass (base f4a4d56572260268ffd78981e9dac58ee2aff054, reviewer vd03-reviewer2)
