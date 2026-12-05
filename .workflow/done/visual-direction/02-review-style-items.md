# 02: 视觉审核的画风项拆成分项对比

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W5
**Files:** packages/creator/src/prompts/art.review-visual.md, packages/creator/src/pipeline/art/review.ts, tests/unit/art-review-style-items.test.ts (新), tests/fixtures/cassettes/ 下新录制, docs/visuals.md（审核一节）
**Read first:** spec「出图提示词」最后一条、W5；research 第 1、3、9 轮图与「提示词还可以优化的地方」5
**Check:** `pnpm exec vitest run tests/unit/agrt-review-loop.test.ts tests/unit/art-review-style-items.test.ts && pnpm typecheck` → 全部通过；新测试用真实录制回放 (on base: 第一个文件通过；第二个尚不存在)

- [x] 审核的画风判断改成和画风参考图逐项对比：线条粗细、肤色（是否发灰发白）、暗部深浅、碎纹理（鳞片状、分层碎纹）；每项给通过/不通过和一句原因，任何一项不通过则画风不通过，`feedback` 写明哪一项偏了。
- [x] 保留现有身份、锚点、描述、瑕疵等判断和重试流程；没有画风参考时画风项按画风描述判断。
- [x] 真实录制：用 `NL_REPLAY=record`（地址和 Key：`set -a && source /home/shizuku/Project/Novelive/.env.local && set +a`）对两组图各审核一次并录下：`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r1/images/` 里的无参考基线立绘（应在画风项不通过并写明哪一项），`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r9/images/prod-*.png`（以 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/preset-r4/refs/` 的同性别参考作画风参考，应通过）。录制剥掉私有字段，图片本体不进仓库（用缩略或哈希占位，参照 `tests/fixtures/cassettes/README.md`）。原始结果存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task02/`。
- [x] 更新 `docs/visuals.md` 视觉审核的描述。

## Progress

**Base commit:** ccdb786529192197f18eabd57eda20d083675fa8（分支起点；visual-direction/integration 头与其相同，合入为 Already up to date）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task02/`：

- `check-after-task-check.log` — `pnpm exec vitest run tests/unit/agrt-review-loop.test.ts tests/unit/art-review-style-items.test.ts`（2 文件 32 过 1 跳过）+ `pnpm typecheck`（通过）
- `check-after-pnpm-check.log` — `NL_REPLAY=strict pnpm check` 全绿（167 文件 2128 过 2 跳过）。两轮前置修复：`dfe2859f` 重录 m1a 两盒合成磁带（`40e76dca` 升 entity-card v4 漏跑 gen-prompts 的既有失配，响应多重集逐条一致仅哈希更新）；`b46fdbe4` 给 m4-series-production 唯一一处漏带 `PREPARATION_WAIT` 的 confirm-visual 等待补上 15s 预算（文件既有写法，满载 flake）
- `e2e-m1b.log` — `pnpm build` + headless Playwright `m1b-gate.spec.ts m1b-creation-ui.spec.ts`（6 过）
- `e2e-m2-m4-polish.log` — `m2-gate.spec.ts m4-gate.spec.ts polish-journey.spec.ts`（并行批 6 过，polish-journey 在 3-worker 满载下 20s 轮询超时一例，单跑 49s 通过）
- `e2e-prep-queue-delivery.log` — `m1b-preparation-control.spec.ts m4-production-queue.spec.ts m5-delivery.spec.ts`（并行批 2 过，m5-delivery 在并行负载下 reload 后创作端重连超时一例，单跑 21s 通过）
- `recording-log.md`、`run-a-baseline-emilia.json`、`run-b-prod-linxia-1.json` — 真实录制：基线 emilia 在 skin、shadowDepth 两项不通过并写明原因；r9 linxia-1 以 r4 同性别参考审核通过（录制用模型 gemini-4-neon，中转已退役 gemini-3.8-flash）

**Review:** pass (base b46fdbe4f8cc229b57513753a6e66bae68b25477, reviewer vd02-reviewer-2)
