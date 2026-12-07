# 15: 画风参考统一按“同类优先、不够用异性补满”挑选，确认入库按钮与后端门槛一致

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W4
**Files:** packages/creator/src/pipeline/art/drawing.ts（`selectStyleReferences`）, packages/creator/src/style-library/analysis/steps.ts（`pickStyleReferences`）, packages/ui/src/pages/styles/detail/StyleDetailPage.tsx, tests/unit/art-style-reference-selection.test.ts, tests/unit/style-library.test.ts, tests/fixtures/cassettes/style-library/, docs/visuals.md
**Read first:** spec「How it is built · 出图提示词」；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/followups.md` 的 W3-02、T14-01；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/README-w3.md`「参考图实际挑选」
**Check:** `NL_REPLAY=strict pnpm exec vitest run tests/unit/art-style-reference-selection.test.ts tests/unit/style-library.test.ts && pnpm typecheck` → 通过，且有用例断言画风库试画/样本在同性别参考不足 4 张时用异性参考补满 (on base: 两个文件通过；没有这条用例，画风库挑选器会排除异性)

- [ ] 所有者裁决（2026-12-07）：立绘画风参考不足 4 张同类时，用异性/年龄段不符的参考补满。生产出图（`selectStyleReferences`）和画风库样本/试画（`pickStyleReferences`）用同一个排序函数：匹配 > 无标签 > 冲突，库内顺序平分，截到 4 张。删掉第二套实现，不留两种行为。
- [ ] 场景、CG 的挑选不变；没有任何匹配组时按库内顺序（现有行为）。
- [ ] 画风详情页“确认入库”按钮的可用条件与后端 `style-library/commands.ts` 的门槛一致：任何参考模式都要至少 1 张已确认样本，按钮禁用时说明原因（四种语言）。
- [ ] 改动若让样本/试画请求的参考图顺序变了，按 `tests/fixtures/cassettes/style-library/README.md` 的命令重录。
- [ ] `docs/visuals.md` 写明补满规则。
