# 05: 作品使用画风、画风来源顺序与导出

**Effort:** visual-direction
**Blocked by:** 01, 04
**Covers:** W6
**Files:** packages/creator/src/pipeline/art/install.ts, packages/creator/src/project/production-worker/models.ts, packages/creator/src/share/*, packages/creator/src/synthesis/style-references.ts, packages/format/src/model/bible.ts（style 来源字段）, tests/unit/work-style-binding.test.ts（新）, tests/unit/polish02-share-host.test.ts, docs/work-format.md, docs/visuals.md
**Read first:** spec「画风怎么定」「How it is built · 作品使用画风」
**Check:** `pnpm exec vitest run tests/unit/polish02-share-host.test.ts tests/unit/work-style-binding.test.ts && pnpm typecheck` → 通过 (on base: 第一个文件通过；第二个尚不存在)

- [x] 作品选中画风库画风：把描述和当前参考模式下的参考图复制进工程 `assets/style/`，`bible/style.json` 记录来源（画风库 id + 版本）；原图复制到 `assets/style/local/`。
- [x] 导出 `.novelive` 始终跳过 `assets/style/local/`；作品包导入为工程后没有原图就用样本和描述继续出图。
- [x] 画风来源顺序：创作者指定的画风库画风 → 原作彩色插图（03 标出的彩色图；创作者没拒绝时）→ 纯文字兜底并在 style 条目上标“没有参考图”（工作台据此提示）。替换 `production-worker/models.ts` 里固定兜底句的路径。
- [x] 没有任何参考时：提供“用书中主要角色画几张画风样张”的生成接口，选中一张后写成本作画风参考（工作台 08 调用）。
- [x] wire 画风读取接口 from 04；wire `styleSchema` 新字段 from 01。
- [x] 更新 `docs/work-format.md`（`assets/style/local/` 不导出）与 `docs/visuals.md`（画风来源顺序）。

## Progress

**Base commit:** a9eb45ac（visual-direction/integration 任务 04 归档后的 tip；分支直接在其上，两次 merge integration 均 Already up to date，无冲突、pnpm-lock.yaml 未变）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task05/`：

- `check-after.txt` — 任务 Check：`pnpm exec vitest run tests/unit/polish02-share-host.test.ts tests/unit/work-style-binding.test.ts`（19 过）+ `pnpm typecheck` 均退出 0
- `check-strict.txt` — `NL_REPLAY=strict pnpm check` 退出 0（182 文件 2290 过 2 跳过 0 失败；packages/ui 等 23 条 lint warning 为 integration 既有、非本任务引入。前一轮曾因 m1b-offline-dry-run 负载竞争红 1 个，隔离复跑 31/31 绿，双跑证据 m1b-offline-dry-run-rerun.txt）
- `e2e.txt` — `pnpm build` 退出 0 + headless Playwright `m5-share.spec.ts m1b-gate.spec.ts m1b-creation-ui.spec.ts m4-epub-screening.spec.ts m4-import-illustrations.spec.ts m1b-wizard.spec.ts`（14 过 0 失败，退出 0；前一轮 5 红为负载 37 下与 strict check 并发的竞争假象，清场后复跑全绿）
- `vitest-targeted.txt`、`e2e-gate-rerun.txt`、`e2e-gate-integration-base.txt`、`test-after-regen.txt` — 首轮排障佐证：任务 05 给 styleSchema 增加 source/noReferenceImage 字段、patch apply 去掉风格参考 3 张上限，写作侧合成与聊天请求体变化导致严格重放磁带键失效（m2-chat 7 红、m1b-gate e2e 2 红且隔离复跑复现）；对照 vd-integration 基线（m2-chat 30/30、m1b-gate e2e 4/4 全绿）确认为本任务引入，按磁带 README 用合成 author 重录 m2-chat/m1b-art/m1b-gate 磁带修复（d7b98be2，无 provider 流量），重录后全套 2286 过 2 跳过 0 失败
**Review:** pass (base d7b98be2, reviewer vd05-review)；评审修正 221d90d1（参考图确认后清除 noReferenceImage 语义、originals 绑定带已确认样本、移除无调用方的 hasStyleReferences）
