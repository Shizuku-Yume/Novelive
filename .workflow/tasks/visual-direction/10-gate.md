# 10: 收口：Re0 真实走通、全量检查与落地

**Effort:** visual-direction
**Blocked by:** 01, 02, 03, 04, 05, 06, 07, 08, 09
**Covers:** W2, W8
**Check:** `NL_REPLAY=strict pnpm check && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test` → 全部通过；Re0 真实走通的证据存在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/` (on base: 单元与 e2e 有已知的高负载偶发超时，见 bible-ui-craft gate-suite)

- [ ] 第一轮完整审计 spec 每一条，发现按 blocking / major / minor 分级写进证据；只为 blocking/major 打回。
- [ ] W2 真实走通（真实接口，`.env.local`；临时 `HOME`，headless）：建画风（柚子社立绘，本地）→ 导入 `/home/shizuku/下载/Re：从零开始的异世界生活-01.epub`，“视觉想法”选该画风 → 工作台：画风卡来源和理由、爱蜜莉雅和昴的全身/脸部裁图（多人图拆开）、外形卡来源标记 → 定稿后第一章自动开始，按开关停在第一章后。截图与日志存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/`。
- [ ] 为 W3 准备对比图：同一画风、第 9 轮同一组测试角色（林夏、高岩）出立绘，与 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r9/` 和柚子社原图并排拼图存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/w3-compare.jpg`（判定由所有者在 flow-close 做）。
- [ ] W8：`pnpm typecheck`、`pnpm lint`、全量单元、合成录制回放、全量 e2e 通过。
- [ ] 文档一致：`docs/visuals.md`、`docs/ux.md`、`docs/bible.md`、`docs/work-format.md`、`docs/creation-pipeline.md` 与实现一致。
