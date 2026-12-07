# 17: 取景检查只拦真正被裁掉的立绘，发丝尖碰边不再判失败

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W3
**Files:** packages/creator/src/pipeline/art/check.ts（`checkImage` 的取景判定、`bounds`）, tests/unit/m1b-art.test.ts 或新的检查单测, docs/visuals.md（2.1、构图约束段）
**Read first:** `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/followups.md` 的 W3-01；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/frame-fix/`（留边改动后实测：头顶离上沿约 7px，第 1 轮仍有一张贴边 0px）；`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/README-w3.md`；`packages/creator/src/pipeline/art/paint.ts` 的取景重试（`spriteMargins`）
**Check:** `NL_REPLAY=strict pnpm exec vitest run tests/unit/m1b-art.test.ts <新增检查单测> && pnpm typecheck` → 通过，用例覆盖：几根发丝/呆毛尖碰上沿或侧边 → 通过；头顶被上沿裁掉、肩或手臂被侧边裁断 → 仍判 `spriteFrameIssue` (on base: m1b-art 通过；发丝尖碰边的用例在 base 上判失败)

- [ ] 现在 top/left/right 任一边有 1 个不透明像素就判失败。改为看碰边的程度：只有零星细小接触（发丝尖、呆毛尖、飘起的饰带尖）时通过；主体真的被裁断（头顶、马尾大段、肩、手臂、衣摆横切边缘）时仍失败。判定量和阈值由任务定，必须用真实图实测给出依据：`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/frame-fix/*.png`、`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/w3-*.png`、`.workflow/evidence/visual-direction/preset-r*/` 等已有的真实出图逐张量化（接触像素数/接触段长度/接触带宽度），并合成几张确定被裁断的图做反例；量化表写进 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task17/`。
- [ ] 表情差分的取景（`restoreExpressionCrown`、与基准图边框比较的 `derivedFrameIssue`）语义不变；透明度、棋盘格检查不变。
- [ ] 碰边重试仍走 `spriteMargins` 留边句，不再出现“细小碰边 → 两轮都失败 → 待处理”。
- [ ] `docs/visuals.md` 写明新的取景判定。
- [ ] 真实验证（真实接口，最多 2 次）：用 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/shared-style/` 的画风库条目和 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task10/w3-draw-script.ts` 的方式，林夏（高马尾女性）样本档出 2 张立绘，记录每张的检查结论和量化值。
