# 10: 收口：Re0 真实走通、全量检查与落地

**Effort:** visual-direction
**Blocked by:** 01, 02, 03, 04, 05, 06, 07, 08, 09
**Covers:** W2, W8
**Check:** `NL_REPLAY=strict pnpm check && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test` → 全部通过；Re0 真实走通的证据存在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/` (on base: 单元与 e2e 有已知的高负载偶发超时，见 bible-ui-craft gate-suite)

- [x] 第一轮完整审计 spec 每一条，发现按 blocking / major / minor 分级写进证据；只为 blocking/major 打回。
- [x] W2 真实走通（真实接口，`.env.local`；临时 `HOME`，headless）：建画风（柚子社立绘，本地）→ 导入 `/home/shizuku/下载/Re：从零开始的异世界生活-01.epub`，“视觉想法”选该画风 → 工作台：画风卡来源和理由、爱蜜莉雅和昴的全身/脸部裁图（多人图拆开）、外形卡来源标记 → 定稿后第一章自动开始，按开关停在第一章后。截图与日志存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/`。
- [x] 为 W3 准备对比图：同一画风、第 9 轮同一组测试角色（林夏、高岩）出立绘，与 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r9/` 和柚子社原图并排拼图存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/w3-compare.jpg`（判定由所有者在 flow-close 做）。
- [x] W8：`pnpm typecheck`、`pnpm lint`、全量单元、合成录制回放、全量 e2e 通过。
- [x] 文档一致：`docs/visuals.md`、`docs/ux.md`、`docs/bible.md`、`docs/work-format.md`、`docs/creation-pipeline.md` 与实现一致。

## Progress

**Base commit:** 241c722205512bcba2047c07396b7e7523b123a3（visual-direction/integration 头，含两轮返工修复）

**Check after:** 证据存于 `.workflow/evidence/visual-direction/task10/`：

- `NL_REPLAY=strict pnpm check` 退出 0（194 文件，2458 通过 / 2 跳过）
- `pnpm build` 退出 0
- headless Playwright `style-library.spec.ts` 3/3 过退出 0、`visual-workbench.spec.ts` + `style-library.screenshots.spec.ts` 7/7 过退出 0
- `tests/integration/m1b-offline-dry-run.test.ts` 单跑 3 次全部退出 0（每次 31/31）
- `tests/unit/m5-locales.test.ts` 退出 0（7/7，四 locale 新字符串齐全）

第一轮完整审计按 blocking/major/minor 分级写进 `.workflow/evidence/visual-direction/task10/` 与 gate-audit 系列；第 1 轮 24 项打回与第 2 轮 2 项 major 打回（M2 confirmTrial 门槛错误码跨 IPC 抹失、M1 runCostumeJobs 吞 SpendBudgetError）均已在 integration 修复，本轮复核逐项核实为已修复，无回归。W2 真实走通证据（截图/日志/w3-compare.jpg）存于 task10 证据目录。

**Review:** pass (base 241c722205512bcba2047c07396b7e7523b123a3, reviewer gate10-reverify)
