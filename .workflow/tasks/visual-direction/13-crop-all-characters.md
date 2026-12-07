# 13: 插图裁切覆盖插图里的所有已知角色

**Effort:** visual-direction
**Blocked by:** 10
**Covers:** W2
**Files:** packages/creator/src/project/production/preparation.ts（约 210-225 行裁切名单）, packages/creator/src/project/production/session.ts（约 1575-1590 行裁切入口）, packages/creator/src/import/wizard/illustration-crops.ts（名单校验）, 上传参考图的画风/人物自动分类所用名单, tests/unit（裁切与分类测试）, docs/visuals.md, docs/bible.md, docs/creation-pipeline.md
**Read first:** spec「插图人物参考」「How it is built · 插图裁切」；收尾审查 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/close-review.md` 阻塞 3
**Check:** `NL_REPLAY=strict pnpm exec vitest run tests/unit/illustration-crops.test.ts <本任务改动的其他测试文件> && pnpm typecheck` → 通过 (on base: illustration-crops 现有用例通过；“主要角色 + 非主要角色同图”用例尚不存在)

- [ ] 裁切名单和工作台左栏的入卡规则分开：裁切给设定集里所有已知角色（不限 `major`、不限第一卷章节），工作台左栏仍只列第一章出场的主要角色。非主要角色的裁图同样写进它的 `references`，外形卡同样读图。
- [ ] 上传参考图的自动分类用同一份完整名单：只认得出非主要角色的图归为人物参考，不误判成画风图。
- [ ] 测试：一张“主要角色 + 非主要角色”同框的插图，两个角色都拿到全身和脸部裁图、外形卡字段标明来自插图；上传一张只有非主要角色的图被分类为人物参考。
- [ ] 真实验证一次（真实接口，`.env.local`；临时 `HOME`；最多 2 次尝试）：Re0 第一卷里一张含配角的多人插图（例如菲鲁特与艾尔莎同框的那张），确认配角拿到裁图；证据存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task13/`。
- [ ] 文档：`docs/visuals.md`（审查指出 29、88 行仍写旧确认点和主视觉影响参考）、`docs/bible.md`（42 行外貌字段写入时机）、`docs/creation-pipeline.md`（34 行左栏描述）与实现一致；裁切名单的新规则写进 `docs/visuals.md`。
