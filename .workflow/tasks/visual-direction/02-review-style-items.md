# 02: 视觉审核的画风项拆成分项对比

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W5
**Files:** packages/creator/src/prompts/art.review-visual.md, packages/creator/src/pipeline/art/review.ts, tests/unit/art-review-style-items.test.ts (新), tests/fixtures/cassettes/ 下新录制, docs/visuals.md（审核一节）
**Read first:** spec「出图提示词」最后一条、W5；research 第 1、3、9 轮图与「提示词还可以优化的地方」5
**Check:** `pnpm exec vitest run tests/unit/agrt-review-loop.test.ts tests/unit/art-review-style-items.test.ts && pnpm typecheck` → 全部通过；新测试用真实录制回放 (on base: 第一个文件通过；第二个尚不存在)

- [ ] 审核的画风判断改成和画风参考图逐项对比：线条粗细、肤色（是否发灰发白）、暗部深浅、碎纹理（鳞片状、分层碎纹）；每项给通过/不通过和一句原因，任何一项不通过则画风不通过，`feedback` 写明哪一项偏了。
- [ ] 保留现有身份、锚点、描述、瑕疵等判断和重试流程；没有画风参考时画风项按画风描述判断。
- [ ] 真实录制：用 `NL_REPLAY=record`（地址和 Key：`set -a && source /home/shizuku/Project/Novelive/.env.local && set +a`）对两组图各审核一次并录下：`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r1/images/` 里的无参考基线立绘（应在画风项不通过并写明哪一项），`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r9/images/prod-*.png`（以 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r4/refs/` 的同性别参考作画风参考，应通过）。录制剥掉私有字段，图片本体不进仓库（用缩略或哈希占位，参照 `tests/fixtures/cassettes/README.md`）。原始结果存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task02/`。
- [ ] 更新 `docs/visuals.md` 视觉审核的描述。
