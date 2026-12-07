# 11: 作品包不带用户上传的原图，原图模式也保有可携带样本

**Effort:** visual-direction
**Blocked by:** 10
**Covers:** W6
**Files:** packages/format/src/package/{codec/export.ts,contract.ts}, packages/creator/src/import/wizard/index.ts（上传参考图的落盘位置）, packages/creator/src/style-library/commands.ts（确认入库门槛）, packages/creator/src/pipeline/art/style-binding.ts, tests/unit/work-style-binding.test.ts, tests/unit/polish02-share-host.test.ts, tests/e2e/m5-share.spec.ts, docs/work-format.md
**Read first:** spec「What it must not do」「How it is built · 作品使用画风」；收尾审查 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/close-review.md` 阻塞 1
**Check:** `NL_REPLAY=strict pnpm exec vitest run tests/unit/work-style-binding.test.ts tests/unit/polish02-share-host.test.ts && pnpm typecheck` → 通过，且新增的回环用例覆盖下面两条 (on base: 两个文件通过，但没有覆盖“勾选包含原文时包内无上传原图”和“原图模式导入后出图请求带样本”)

- [x] 向导“视觉想法”拖入的参考图（现在写进 `source/references/visual-NN.*`）在任何导出选项下都不进 `.novelive`，包括勾选“包含原文”。原作自带的插图（EPUB 图片）按现有“包含原文”规则不变。实现方式由任务决定：改落盘位置（例如并入 `assets/style/local/` 那类始终跳过的目录）或在打包边界排除，二选一，不留两套规则；已有工程里旧位置的上传图同样不导出。
- [x] “用原图”模式的画风也必须有已确认的生成样本才能确认入库（和“用生成样本”模式同一道门槛，错误码走契约里已有的码），绑定进作品时原图进 `assets/style/local/`、已确认样本进 `assets/style/`。
- [x] 回环测试：原图模式画风绑定 → 勾选“包含原文”导出 → 包内没有任何上传原图和 `assets/style/local/` → 导入为新工程 → 对一个立绘发出的出图请求带样本参考和画风描述（断言到 `imageRenderer` 收到的参考图和提示词，不止 `productionBible`）。
- [x] `docs/work-format.md` 的导出说明与实现一致（审查指出的 210、235 行附近）。

## Progress

**Base commit:** 92a7d2c4（`visual-direction/integration` 头，合并后无冲突、`pnpm-lock.yaml` 未变；实现提交 `7b773815`）

**Check after:** 证据存于 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task11/`：

- `task-check.txt` — `NL_REPLAY=strict pnpm exec vitest run tests/unit/work-style-binding.test.ts tests/unit/polish02-share-host.test.ts && pnpm typecheck` 退出 0（2 文件 22 通过，`tsc --noEmit` 退出 0）
- `pnpm-check.txt` — `NL_REPLAY=strict pnpm check` 退出 0（typecheck + lint 0 error、17 既有 warning + vitest 194 文件 2470 通过 / 2 跳过）
- `e2e.txt` — `pnpm build` 退出 0 + headless Playwright `m5-share.spec.ts`、`m5-share-ui.spec.ts`、`m4-import-illustrations.spec.ts`、`m4-epub-screening.spec.ts`、`m1b-wizard.spec.ts` 共 10 通过 / 0 失败（退出 0）
- `e2e-style-library.txt` — headless Playwright `style-library.spec.ts` 3 通过 / 0 失败（退出 0）
- `git-log.txt` — 落地前提交记录

**Review:** pass (base 92a7d2c4, reviewer vd11-reviewer)；两轮只读审查通过、无阻塞项（已记录越界项：`packages/ui/src/pages/styles/detail/StyleDetailPage.tsx` 仍未在原图模式 0 样本时禁用「确认入库」按钮，当前由后端 `invalid_state` 拒绝并提示，UI 侧不在本任务允许修改范围内）。
