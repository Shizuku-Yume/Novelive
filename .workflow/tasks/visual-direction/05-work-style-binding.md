# 05: 作品使用画风、画风来源顺序与导出

**Effort:** visual-direction
**Blocked by:** 01, 04
**Covers:** W6
**Files:** packages/creator/src/pipeline/art/install.ts, packages/creator/src/project/production-worker/models.ts, packages/creator/src/share/*, packages/creator/src/synthesis/style-references.ts, packages/format/src/model/bible.ts（style 来源字段）, tests/unit/work-style-binding.test.ts（新）, tests/unit/polish02-share-host.test.ts, docs/work-format.md, docs/visuals.md
**Read first:** spec「画风怎么定」「How it is built · 作品使用画风」
**Check:** `pnpm exec vitest run tests/unit/polish02-share-host.test.ts tests/unit/work-style-binding.test.ts && pnpm typecheck` → 通过 (on base: 第一个文件通过；第二个尚不存在)

- [ ] 作品选中画风库画风：把描述和当前参考模式下的参考图复制进工程 `assets/style/`，`bible/style.json` 记录来源（画风库 id + 版本）；原图复制到 `assets/style/local/`。
- [ ] 导出 `.novelive` 始终跳过 `assets/style/local/`；作品包导入为工程后没有原图就用样本和描述继续出图。
- [ ] 画风来源顺序：创作者指定的画风库画风 → 原作彩色插图（03 标出的彩色图；创作者没拒绝时）→ 纯文字兜底并在 style 条目上标“没有参考图”（工作台据此提示）。替换 `production-worker/models.ts` 里固定兜底句的路径。
- [ ] 没有任何参考时：提供“用书中主要角色画几张画风样张”的生成接口，选中一张后写成本作画风参考（工作台 08 调用）。
- [ ] wire 画风读取接口 from 04；wire `styleSchema` 新字段 from 01。
- [ ] 更新 `docs/work-format.md`（`assets/style/local/` 不导出）与 `docs/visuals.md`（画风来源顺序）。
