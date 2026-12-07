# 14: 二次收口：修复项审计、全量检查与落地

**Effort:** visual-direction
**Blocked by:** 11, 12, 13
**Covers:** W2, W6, W8
**Check:** `NL_REPLAY=strict pnpm check && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test` → 全部通过 (on base: ea80a073 上全量 e2e 120 过 / 3 跳过，`NL_REPLAY=strict pnpm check` 通过)

- [x] 逐条核对 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/close-review.md` 的 3 项阻塞和 4 条文档问题都已解决，引用代码行和测试；发现按 blocking / major / minor 写进 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task14/`，只为 blocking / major 打回。
- [x] 改动过提示词或请求体的，确认所有合成磁带都重录过，包括 `tests/fixtures/cassettes/m4-gate/author.ts --epub` 这类带参数的录制（各磁带 README 列出的命令全部跑一遍再比对 diff）。
- [x] `docs/ux.md:24` 的左栏描述与实现一致（后出场的主要角色）。
- [x] W8：`pnpm typecheck`、`pnpm lint`、全量单元、合成录制回放、全量 e2e 通过。

## Progress

**Base commit:** 8232a6bba32fdedee95e6ad428f56911874706ab（visual-direction/integration 头，含任务 11–13 合并结果）

**Check after:** 证据存于 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task14/`：

- `NL_REPLAY=strict pnpm check` 退出 0（typecheck + lint 0 error、17 既有 warning；vitest **197 文件 / 2488 通过 / 2 跳过**，2 个跳过均为条件跳过非回归）—— gate-suite.md §1
- `pnpm build` 退出 0 —— gate-suite.md §2
- 全量 e2e 终验 run4（`pw-run4.log`）：**121 通过 / 3 跳过 / 2 失败，退出码 1**——退出码非 0 仅因 `m3-controls.spec.ts:239`（整测试 30s 超时）与 `m4-window-state.spec.ts:95`（maximized 轮询 5s 超时）两项；两者按严格规则分诊均为 **environmental flake**：隔离重跑各 3/3 通过，且在基线 `92a7d2c4` 干净全量对照中以完全一致的方式失败，非分支引入、无消费者可见 bug。证据链见 gate-suite.md §8–9。
- 磁带重录门禁：各磁带 README 列出的 **12 个重录/录制命令全部 exit 0**，重录后与已提交磁带逐行一致，仅 `recordedAt` 预期噪声（visual-workbench / polish-journey README 明确记载）；无任何任务改了请求字节而漏重录 —— gate-cassettes.md
- 修复项审计：close-review 3 项阻塞（B1 向导原图打包边界/原图模式样本门槛/导出重导回环、B2 主视觉接通书库封面与默认主色、B3 裁切与分类覆盖全部已知角色）及 4 条文档缺口逐条核对为已修复并有 PASS 测试佐证 —— gate-audit-fixes.md
- 合并审计（本任务终判）：**0 blocking / 0 major / 9 minor，通过可收口**；9 项 minor 全部转入 followups.md「任务 14」节 —— gate-audit.md
- 视觉复核：亮/暗双主题书库封面、空态、长标题溢出、作品设置主色行与聚焦态对照 DESIGN.md 逐项通过（4 项 minor 已并入上述 9 项）—— gate-visual.md

`docs/ux.md` 的工作台左栏描述现位于第 25 行（原验收引用第 24 行，文档编辑后下移一行）：「左栏列出『画风』、第一章出场的主要角色，以及收在『其余角色』分组下的后出场主要角色（非主要角色不进工作台）」——经人工对照 `packages/ui/src/pages/visual/VisualRail.tsx:96-170`、`useVisualWorkbench.ts:19-31` 与 `session.ts:1564-1572` 完全一致（gate-audit-fixes.md §2）。

**Review:** pass (base 8232a6bba32fdedee95e6ad428f56911874706ab, reviewer fix-audit + visual)
