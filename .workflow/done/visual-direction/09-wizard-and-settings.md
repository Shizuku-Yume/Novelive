# 09: 导入向导“视觉想法”与作品设置开关

**Effort:** visual-direction
**Blocked by:** 06, 07
**Files:** packages/ui/src/pages/import/{wizard.tsx,Review.tsx}, 作品设置抽屉, packages/creator/src/import/wizard/index.ts（保存视觉想法）, packages/ui/src/locales/*, tests/e2e/m1b-wizard.spec.ts, tests/e2e/m4-import-illustrations.spec.ts, tests/unit/m1b-import-wizard.test.ts, docs/ux.md
**Read first:** spec「导入向导的视觉想法」「确认点 2」；`DESIGN.md`
**Check:** `pnpm exec vitest run tests/unit/m1b-import-wizard.test.ts && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/m1b-wizard.spec.ts tests/e2e/m4-import-illustrations.spec.ts` → 通过 (on base: 通过)

- [x] 第 3 步“插图与参考”改为可跳过的“视觉想法”：选画风库画风、补一段画风要求、拖入参考图（自动识别画风参考或人物参考，走 03 的裁切路径），保留插图勾选；去掉 `confirmWithReferences` 开关。
- [x] 作品设置：“自动定稿”与“第一章做完后停下”（默认开）替换“已有参考图时停在确认点 1”。
- [x] 4 种语言齐全；截图存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task09/`；更新 `docs/ux.md` 导入向导与作品设置。
- [x] wire 画风库列表 from 04/07；wire `autoFinalize` / `confirmFirstChapter` from 06。

## Progress

**Base commit:** 9ec18ae23eb640bad54be58fa244abf2179a168d（`git merge-base HEAD visual-direction/integration`；三轮落地检查前 `git merge visual-direction/integration` 均为 Already up to date——integration tip 未前进，无冲突，pnpm-lock.yaml 未变）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task09/`（final-* 为最终轮）：

- `final-check.log` — 任务 Check：`pnpm exec vitest run tests/unit/m1b-import-wizard.test.ts`（6 过）退出 0 + `pnpm build` 退出 0 + headless Playwright `m1b-wizard.spec.ts m4-import-illustrations.spec.ts`（5 过）退出 0
- `final-nl-replay-strict-check.log` — `NL_REPLAY=strict pnpm check` 退出 0（189 文件 2370 过 2 跳过 0 失败，一次通过无复跑）
- `final-e2e-key-specs.log` — headless Playwright `polish-journey / m5-a11y / m5-delivery / m1b-wizard / m4-gate` 共 11 过 0 失败，退出 0
- `e2e-full.log` — 全量 e2e 套件 113 过 2 失败：m3-controls:239 与 m4-usage 均为裸 30s 测试超时（无断言失败），隔离复跑 exit 0 全过（`e2e-rerun-failed-isolation.log`），两模块不在本任务 diff 内；load 27 下的第三轮全量（`e2e-full-run3-under-load26.log`）连 openbox 窗管都被外部负载挤死（`openbox exited (code 1)`），其 6 个失败 spec 隔离复跑同样在 load 27 下全过（`e2e-rerun-run3-failures-isolation.log`）——纯外部负载 flake（维护者的 Flutter/JDK 编译负载），非回归
- 截图：`wizard-visual-idea-empty.png` / `wizard-visual-idea-filled.png`（第 3 步视觉想法空/填两态）、`work-settings-switches.png`（自动定稿与第一章做完后停下开关）
- 迁移记录：m5-a11y / m5-delivery / polish-journey 三个因任务 06 工作台上线而失配的 spec 已在落地轮重写为真实驱动工作台 UI（非弱化断言），并随评审修复增补 polish-journey 用 `production.get` 实证候选 `source === 'epub'` 出处的断言

**Review:** pass (base 9ec18ae23eb640bad54be58fa244abf2179a168d, reviewer vd09-reviewer)；两轮评审无 blocking/major，次轮 2 条 minor（Confirm.module.css 死规则清除、polish-journey epub 出处实证）已修复入库（`05203f60`）

**落地提交：** `324476be` feat(import): 导入向导“视觉想法”与作品设置开关；`ad6cc184` test(integration): 丛书制作「准备完成」等待统一走 15s 预算的 preparationDone（m4-series-production 负载 flake 的根因修复）；`c990896b` fix(import): 参考图去重与评审修复，迁移 m5-a11y/m5-delivery/polish-journey 到视觉工作台（含上传参考图按内容散列复制进 `assets/style/local/`、绝不随作品包分发的纠正）；`05203f60` fix(ui): 清除工作台死样式，polish-journey 用 production.get 实证候选 epub 出处
