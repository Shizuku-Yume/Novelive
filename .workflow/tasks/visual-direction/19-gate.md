# 19: 第三次收口：后续修复的整体检查与落地

**Effort:** visual-direction
**Blocked by:** 15, 16, 17, 18
**Covers:** W2, W3, W4, W8
**Check:** `NL_REPLAY=strict pnpm check && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test` → 通过（失败只允许“单独重跑 3/3 通过且在 `4aa1aea3` 上同样失败”的环境问题）(on base: `4aa1aea3` 上 check/build 通过，e2e 有 m3-controls:239、m4-window-state:95 两个环境 flake)

- [ ] 逐项核对 15-18 的验收点，带 file:line 和证明它的测试，写进 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task19/gate-audit.md`，分 blocking / major / minor。
- [ ] 按 `tests/fixtures/cassettes/*/README.md` 列出的每条录制命令（含参数）在集成头重录，有差异即某任务漏录，记 major。
- [ ] 全量套件结果写 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task19/gate-suite.md`。
- [ ] 16 的截图加画风详情页（15 的按钮）由 design-advisor 复核。
- [ ] 落地：合并进集成头，归档本任务，`visual-direction-main` 快进到集成头。
