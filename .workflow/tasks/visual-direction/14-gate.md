# 14: 二次收口：修复项审计、全量检查与落地

**Effort:** visual-direction
**Blocked by:** 11, 12, 13
**Covers:** W2, W6, W8
**Check:** `NL_REPLAY=strict pnpm check && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test` → 全部通过 (on base: ea80a073 上全量 e2e 120 过 / 3 跳过，`NL_REPLAY=strict pnpm check` 通过)

- [ ] 逐条核对 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/close-review.md` 的 3 项阻塞和 4 条文档问题都已解决，引用代码行和测试；发现按 blocking / major / minor 写进 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task14/`，只为 blocking / major 打回。
- [ ] 改动过提示词或请求体的，确认所有合成磁带都重录过，包括 `tests/fixtures/cassettes/m4-gate/author.ts --epub` 这类带参数的录制（各磁带 README 列出的命令全部跑一遍再比对 diff）。
- [ ] `docs/ux.md:24` 的左栏描述与实现一致（后出场的主要角色）。
- [ ] W8：`pnpm typecheck`、`pnpm lint`、全量单元、合成录制回放、全量 e2e 通过。
