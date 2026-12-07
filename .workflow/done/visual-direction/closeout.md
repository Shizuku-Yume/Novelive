# Closeout: visual-direction

**Accepted:** 2026-12-07 by user (maintainer)

## Shipped

确认点 1 由视觉设定工作台取代：应用级画风库（上传参考图 → 分析四步 → 生成样本 → 试画 → 确认入库）、导入向导的“视觉想法”、插图按角色框选裁切成全身和脸部参考、外形卡看图写作、画风参考按素材类型和人物标签进入每次出图、视觉审核画风分项、确认点 2 改为作品设置开关、主视觉用于书库封面和作品默认主色。

W 检查（证据都在 `.workflow/evidence/visual-direction/`）：

- W1 通过：真实 Electron 用柚子社立绘建画风，四步完成并确认入库（`task10/w2/README.md`）；改标签、停止后续跑由 `tests/e2e/style-library.spec.ts` 覆盖。
- W2 通过：真实 Electron 导入 Re0 第一卷，选画风后进入工作台，主要角色有插图裁图，外形卡标明来源（`task10/w2/`）；任务 13 补跑配角裁切真实验证（`task13/`），任务 12 补主视觉封面和主色（`task12/`）。
- W3 通过：所有者 2026-12-07 判定画风不低于第 9 轮（`task10/w3-compare.jpg`）。随后修了取景留边（`a2693344`），林夏默认档重跑 2/2 出图（`frame-fix/`）。
- W4 通过：`agrt-art-prompt`、`m1b-art`、`art-style-reference-selection` 单测，含贴边重试重发留边要求的用例。
- W5 通过：`art-review-style-items` 回放两条真实审核录制（第 1 轮无参考不通过并写明分项、第 9 轮通过）。
- W6 通过：任务 11 回环测试，勾选“包含原文”导出不含上传原图和 `assets/style/local/`，导入后的出图请求带样本和描述。
- W7 通过：`visual-workbench-scheduling` 测试和 W2 真跑。
- W8 通过：`NL_REPLAY=strict pnpm check` 197 文件 2488 通过 / 2 跳过；`pnpm build` 通过；全量 e2e 121 通过 / 3 跳过 / 2 失败，2 个失败（`m3-controls:239`、`m4-window-state:95`）隔离 3/3 通过且在基线 `92a7d2c4` 上同样失败，判为环境问题（`task14/gate-suite.md` §8–9）。

任务：

- 01 画风参考按素材类型和人物标签：Check 通过；Review pass（base 04418090）。
- 02 视觉审核画风分项：Check 通过；Review pass（base b46fdbe4）。
- 03 插图裁切：Check 通过；Review 两轮，第二轮 pass（裁切坐标改为相对坐标）。
- 04 画风库后台：Check 通过；Review pass（base 5cdda3ba），收口两轮返工。
- 05 作品使用画风与导出：Check 通过；Review pass（base d7b98be2）。
- 06 工作台后台：Check 通过；Review pass（base 2fdea524），收口两轮返工。
- 07 画风库界面：Check 通过；Review pass（base a9eb45ac）。
- 08 工作台界面：Check 通过；Review pass（base f516cc08）。
- 09 向导与作品设置：Check 通过；Review pass（base 9ec18ae2）。
- 10 收口：Check 通过；Review pass（base 241c7222），打回两轮共 26 项。
- 11 作品包不带上传原图：Check 通过；Review pass（base 92a7d2c4）。
- 12 主视觉接封面和主色：Check 通过；Review pass（base 92c0b387），首轮 1 项阻塞已修，design-advisor 复核无阻塞。
- 13 裁切覆盖所有已知角色：Check 通过；Review pass（base 92a7d2c4），真实验证配角拿到裁图。
- 14 二次收口：0 blocking / 0 major / 9 minor；Review pass（base 8232a6bb）。
- 15 画风参考统一补满、确认入库按钮对齐后端：Check 通过；Review pass（base 06830991）。
- 16 主视觉接作品概览、侧栏和导入的作品：Check 通过；Review pass（base 9b083553），design-advisor 复核无阻塞。
- 17 取景检查容忍碰边：Check 通过；Review pass（base 06830991）；154 张实图加合成反例定阈值（`task17/measure.md`），林夏真实出图 2/2 一次通过（`task17/real-run.md`）。
- 18 永久性失败不再重开即重画：Check 通过；Review pass（base 2f19635c）。
- 19 第三次收口：0 blocking / 0 major；磁带全部重录无请求漂移；`pnpm check`、`pnpm build` 通过，e2e 124/125（`m3-controls:239` 隔离 3/3 通过，基线同样失败，属环境）；Review pass（base 6d5e89a3）。

## Key decisions & plan changes

- 视觉设定工作台取代确认点 1，确认点 2 改为作品设置开关（`decisions.md` 2026-12-06）。
- 画风库为应用级、不内置第三方图片；参考模式“用生成样本 / 用原图”，导出只带样本。
- 收口后所有者要求修取景检查：构图句写具体的留边描述（不用百分比），贴边后的重画只重发同一条留边要求（`d6b666f1`、`a2693344`）。
- 收尾审查（`close-review.md`）判 blocked：上传原图会进作品包、主视觉没接封面和主色、裁切只覆盖主要角色。按所有者选择追加任务 11–14 修复后再落地。
- `bible-ui-craft` 合入本 effort 的集成分支作为界面基础（`1364113e`），随本 effort 一起进入 `main`。
- 落地 `main`（`4aa1aea3`）后所有者选择修掉后续事项，重开本 effort 追加任务 15–19；W3-02 定为“同类优先、不够用异性补满”，生产出图和画风库试画共用一套排序。

## Waived checks & skipped reviews

None.

## Remaining debt & follow-ups

完整清单：`.workflow/evidence/visual-direction/followups.md`（收口两轮与任务 14 的 minor 项）；W3-02、T14-01/02/03/06、W3-01（取景）、R2-m6 已由任务 15–18 修复。仍留：

- m2-gate Electron 重录链不认识 `submit_scene`（T14-07，本 effort 之前就存在）。
- e2e：`m3-controls:239`、`m4-window-state`、`startWindowManager` 在 8 worker 并行下偶发失败（T14-08、T14-09、R2-flake）。
- 设计细节：`WorkSettings` 分组在实底抽屉上仍用 `backdrop-filter`、`Form.module.css` 选择框边框（T14-04、T14-05、R2-m4）。
- 第三次收口的 minor：m2-revisions 重录多出一行重复的视觉审核响应（回放不受影响）；亮色主题禁用主按钮对比度约 3.4:1（`task19/gate-cassettes.md`、`gate-visual.md`）。
