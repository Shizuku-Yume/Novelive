# 08: 视觉设定工作台界面（取代确认点 1 页面）

**Effort:** visual-direction
**Blocked by:** 06, 07
**Covers:** W2
**Files:** packages/ui/src/pages/visual/（新，取代 pages/confirm/ConfirmVisualPage.tsx）, 路由 `/work/:id/visual`, packages/ui/src/locales/*, tests/e2e/visual-workbench.spec.ts（新）, 受影响的 e2e（m1b-creation-ui、m1b-gate、polish-journey 等走确认点 1 的部分）, tests/unit/ui-confirm-visual-errors.test.ts, docs/ux.md
**Read first:** spec「视觉设定工作台」「界面」；`.workflow/research/visual-direction-ui.md`；`DESIGN.md`；06 的快照与命令
**Check:** `pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/visual-workbench.spec.ts tests/e2e/m1b-creation-ui.spec.ts tests/e2e/m1b-gate.spec.ts` → 通过 (on base: 后两个通过；第一个尚不存在)

- [ ] 左栏：“画风”固定第一行，下面是第一章出场主要角色；行尾 lucide 图标表示草稿 / 定稿 / 生成中 / 失败；栏底“自动定稿”开关（与作品设置同一个值）。中区一次一张卡；Agent 面板打开时中区让位不被遮挡。
- [ ] 画风卡：来源与自动选择理由；画风库来源时描述只读可加本作补充；仅文字时提示“没有参考图，画风会偏 AI 默认”并提供去画风库新建与“画几张画风样张”（05 的接口）。
- [ ] 角色卡：全身和脸部参考（换一张可选其他角色的裁图、删除、上传）；外形卡字段标明来自插图还是原文；人物标签可改；造型候选“在这张基础上改”、版本历史与恢复。画风未定稿时造型区给出空态和“去定稿画风”。
- [ ] 定稿；触发开工的那次定稿弹确认；改回草稿说明会让多少图过期。卡头可以把这张卡带进 Agent 面板。
- [ ] 删掉旧确认页及其不再使用的代码；迁移受影响的 e2e，不删测试。
- [ ] 截图（深色、浅色，1440×900、1920×1080，Agent 面板开/关）存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task08/`，交 design-advisor 复核并修掉 blocking/major；4 种语言齐全；更新 `docs/ux.md` 确认点 1 一节。
- [ ] wire 工作台快照与命令 from 06。
