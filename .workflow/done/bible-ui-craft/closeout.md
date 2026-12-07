# Closeout: bible-ui-craft

**Accepted:** 2026-12-07 by user (maintainer)

## Shipped

设定集模型与界面返工，加全站字重、深色表面层级、动效和流畅度治理。代码经 `bible-ui-craft-main`（`d2b30f49`）合入 `visual-direction/integration`（`1364113e`），随 visual-direction 一起快进进 `main`（`4aa1aea3`，`git merge-base --is-ancestor d2b30f49 main` 成立）。

收口门禁（任务 05，证据 `.workflow/evidence/bible-ui-craft/`）：第 1 轮在 `ec64da04` 查出 3 个回归加 1 个旧失败，返工 7 项后在 `c45851ba` 复验：`NL_REPLAY=strict pnpm check` exit 0（178 文件，2239 通过 / 2 跳过），全量 e2e 112 通过 / 3 跳过 / 0 失败，设定集与主界面深浅色 × 1440/1920 截图复核无 blocking/major。之后 visual-direction 的两次门禁在合并后的树上又跑过全量检查。

- 01 设定集模型（只有冲突进待处理、编辑即确认、`bible.confirmBatch`、`bible.get` 内嵌提议）：Check 通过；Review pass（base 56e159d8）。
- 02 设计与动效基础（CJK 500/700 字重、深色表面层级、动效 Token、`SlidingIndicator`、路由过渡、SWR 缓存）：Check 通过；Review pass（base 56e159d8），收口返工 2 项已修。
- 03 设定集工作台（全宽工作台、内联冲突对比、零跳动编辑、分类布局、四语言）：Check 通过；Review pass（base 56e159d8），复审修正 `66bded9d`。
- 04 流畅度（快照结构共享、去掉 Runs 三个轮询、消息与句子列表 memo、长场景窗口化）：Check 通过；Review pass（base 56e159d8）。
- 05 门禁：Check 通过；Review pass（base c45851ba）。

## Key decisions & plan changes

- 第 1 轮门禁打回 02、03：路由过渡延迟导航会清掉刚写入的作品包引用、覆盖更新的 `location.hash`；改成事件里同步导航，截图一致性靠渲染保持锁。
- `bible-ui-craft-main` 当时没有单独合进 `main`；visual-direction 的界面建在它之上，两者一起落地。
- 任务记录原本没有标准的 `Check after` / `Review` 行，收尾时按各任务 Progress 与门禁报告补齐，证据从 artifacts 目录挪进 `.workflow/evidence/bible-ui-craft/`。

## Waived checks & skipped reviews

None

## Remaining debt & follow-ups

完整清单：`.workflow/evidence/bible-ui-craft/followups.md`。要点：

- 四处 `<img>` 缺 `decoding="async"`，两处 `transition: all`，9 个 lucide 图标缺 `strokeWidth={1.8}`，运行记录抽屉冷启动仍是转圈而非骨架屏。
- 门禁视觉复核 4-11 号 minor（冲突面板标签配色、时间线行距、浅色 `--color-outline` 对比度、用量日期原生日历图标等）。
- `AppShell` 的 `projectItems` / `packageItems` / `switchItems` 每次渲染重建（本 effort 之前就存在）。
- 并行 e2e 时序 flake 与 visual-direction 记录的同源（m3-controls、m4-window-state、openbox 启动）。
