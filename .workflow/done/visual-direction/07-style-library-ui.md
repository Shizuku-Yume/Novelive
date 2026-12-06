# 07: 画风库界面

**Effort:** visual-direction
**Blocked by:** 04
**Base branch:** bible-ui-craft-main
**Covers:** W1
**Files:** packages/ui/src/pages/styles/（新）, packages/ui/src/shell/AppShell.tsx（侧边栏入口）, packages/ui/src/locales/*/styles.json（新，4 种语言）, tests/e2e/style-library.spec.ts（新）, docs/ux.md
**Read first:** spec「画风库」；`DESIGN.md`（bible-ui-craft 落地后的版本）；standards「Code conventions」；界面建议 `.workflow/research/visual-direction-ui.md`
**Check:** `pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/style-library.spec.ts` → 通过 (on base: spec 文件尚不存在)

- [x] 侧边栏“画风库”入口；列表页（名称、状态、参考模式）；新建：命名、上传参考图、可选描述。
- [x] 详情页用 Stepper 显示四步进度（停止 / 继续 / 失败重试）；分类和标签可改；样本待确认；试画与同性别参考图并排，可改描述重画，“确认入库”；“用生成样本 / 用原图”切换并说明原图效果更好、导出只带样本。
- [x] 遵守 DESIGN.md：只用 Tokens，`<ScrollArea>`，无细长文字胶囊、圆点状态、底线滑条、实线聚焦描边；4 种语言齐全（`node tools/i18n/locales.ts extract`，`tests/unit/m5-locales.test.ts` 通过）。
- [x] e2e 用合成录制走完新建→分析→确认入库，以及中途停止后继续；截图（深色、浅色，1440×900）存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/`，交 design-advisor 复核并修掉 blocking/major。
- [x] wire 画风库 IPC 命令与事件 from 04；更新 `docs/ux.md` 画风库一节。

开始条件：bible-ui-craft 收口完成（`bible-ui-craft-main` 含其 05 gate）；编排在启动本任务前把它合入 `visual-direction/integration`。

## Progress

Base commit: a9eb45acae6bb717b959e848f3d7867c9f6b758d

Check after:
- `check-task.txt`：任务 Check（`pnpm build && headless npx playwright test tests/e2e/style-library.spec.ts`）exit 0，2 passed —— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/check-task.txt`
- `check-pnpm.txt`：`NL_REPLAY=strict pnpm check` exit 0，typecheck/lint 通过，vitest 182 文件 2291 passed / 2 skipped / 0 failed —— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/check-pnpm.txt`
- `check-e2e-full.txt`：全套 e2e（`headless npx playwright test`）115 passed / 1 failed / 3 skipped，唯一失败为下文记录的并行负载偶发 `m4-window-state` —— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/check-e2e-full.txt`；辅助证据：integration 基线复现 `integration-baseline-failing5.txt`、磁带修复后验证 `polish-journey-after-cassette-fix.txt` / `m4-gate-after-cassette-fix.txt` / `m2-gate-after-cassette-fix.txt`、屏幕修正验证 `m3-after-screen-fix.txt`、负载偶发隔离重跑 `flake-rerun-m4-window-state-solo.txt`（3/3 通过）/ `flake-rerun-m4-single-instance-solo.txt`（3/3 通过），均在同目录
- `check-e2e.txt`：切片阶段画风库 spec + 截图 spec 通过记录 —— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/check-e2e.txt`
- 截图（深色/浅色，1440×900，列表/新建对话框/分析中/待确认/已入库各态）—— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/*.png`

Review: pass (base a9eb45acae6bb717b959e848f3d7867c9f6b758d, reviewer vd07-reviewer)

Review (rework round 1): pass (base a9eb45acae6bb717b959e848f3d7867c9f6b758d, reviewer vd07-rework-reviewer)——无 blocker/major，两条 minor 已修：① `refTagChip` 悬停的 `border-color` 及其 transition 项在 Chip 无边框前提下是死代码，已移除（保留底色抬高悬停）；② `failureDetailLine` 注释误称 1-based 上传序号与参考图区从左到右同序——参考图区按素材类型分组排列，注释已改为如实描述序号语义（行为不变，`docs/ux.md` 核查无同样错误表述）。顺带把 spec 里一处字符串拼接改为模板字面量。

Rework round 1 Check after（rework 提交 `d9f19e78`；integration 已于首轮含入本分支，rework 后合并为 Already up to date）：
- `rework2-check-task.txt`：任务 Check（`pnpm build && headless npx playwright test tests/e2e/style-library.spec.ts`）exit 0，3 passed —— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/rework2-check-task.txt`
- `rework2-check-pnpm.txt`：`NL_REPLAY=strict pnpm check` exit 0，typecheck/lint 通过，vitest 全绿 —— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/rework2-check-pnpm.txt`；首轮 attempt（`rework2-check-pnpm-attempt1-failed-under-load.txt`）仅 `m1b-offline-dry-run concurrent-sunburst` 在并行负载下断言时序帧失败——06 rework 的套件已知 race，隔离单跑本分支（`rework2-flake-rerun-m1b-offline-solo.txt`，31/31 通过）与 pristine integration 基线（`rework2-flake-m1b-offline-integration-baseline.txt`，31/31 通过）均绿，确认与本任务 diff 无关，全套重跑转绿
- `rework2-check-e2e-styles.txt`：`pnpm build` 后画风库两 spec（`style-library.spec.ts` + `style-library.screenshots.spec.ts`）exit 0，7 passed —— `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task07/rework2-check-e2e-styles.txt`
- `rework2-check-e2e-full.txt`：全套 e2e 119 passed / 2 failed / 3 skipped —— 两失败均为负载偶发且已记录两次运行：`m4-window-state`（已知 flake，隔离单跑 `rework2-flake-rerun-m4-window-state-solo.txt` 3/3 通过）；`m4-usage`（GPU 崩溃型负载偶发——运行 1 `rework2-flake-rerun-m4-usage-solo-run1.txt` 渲染进程崩溃断开、运行 2 `rework2-flake-rerun-m4-usage-solo-run2.txt` 1/1 通过；pristine integration 基线同样失败 `rework2-flake-m4-usage-integration-baseline.txt`，task08 收口轮全套跑中亦同现此失败并随隔离重跑转绿，根因即 followups.md W2-03 记载的既有问题）

Design-advisor: vd07-design-advisor 第二轮复核无 blocking/major 遗留；按复核意见「确认样本」由主要按钮降级为次要操作、移除参考图缩放 grippers。

已知既有问题（非本任务引入）：AppShell 只在 `creator.ready` 时读取 config，壳外（如 e2e 直接改写 config.json）对主题/语言的带外修改不会被重新读取；截图 spec 因此采用预置 config.json 的方式注入主题。本任务未改动该行为。

e2e 排障记录（全部失败已逐一分类，无一与本任务 diff 相关——均在 pristine `visual-direction/integration` 工作区复现或为负载偶发）：

1. **环境问题（已修）**：`m3-gate`/`m3-stage` 播放器尺寸用例失败（`setContentSize(1280,800)` 后视口宽只有 1279）。根因：headless 包装脚本实际创建 1280×800 Xvfb 屏幕，与 common.md 记载的 1920×1080 不符，1280/1680 宽窗口被 X11 钳制；测试自身的 `privateDisplay` 辅助本来就是 1920×1080。已将 headless 脚本屏幕修正为文档记载的 1920×1080，两规格 3 用例全绿。
2. **integration 既有回归（已修，两个修复提交并入本分支）**：task-05（`221d90d1`/`2b0bce27`）修正生产线出图圣经与聊天摘要序列化后，只重录了 m1b-gate/m1b-art/m2-chat 三族磁带，`polish-journey`、`m4-gate` 的 epub-screening、`m2-gate`/`m2-revisions` 四族未重录，严格重放键失配——polish-journey/m4-gate 直接断言失败，m2-gate 因缺键流程停滞撞满 330s 超时。在 pristine integration 基线复现确认后，按各族 README 用合成 author 重录：polish-journey 44 行、m4 epub-screening 24 行、m2-gate 15 行、m2-revisions 重键。重录后 polish-journey 1/1（52s）、m4-gate 5/5、m2-gate 1/1（19.3s，原 330s+ 超时）、`m2-revisions`/`editor-long-actions` 单测 19/19 通过。
3. **并行负载偶发（记录两次运行）**：`m4-window-state`（窗口尺寸恢复断言 5s 轮询窗口期）与 `m4-single-instance`/`m4-window-state` 的 `openbox exited (code 1)`——私有 Xvfb+openbox 并行启动竞态，spec 注释本身就写明「X11 geometry reads can lag the map under parallel load」。隔离单跑全部通过：m4-window-state 3/3（integration 基线 5.3s 与本分支 5.3s 各一次）、m4-single-instance 3/3。全套并行跑时受机器负载（loadavg 7-9，其他窗口并行作业）影响偶发红。`m5-delivery`/`m2-gate` 首轮的超时/断言失败同属负载敏感型，后续轮次均随磁带修复转绿。
