# 01: 画风参考按素材类型和人物标签进入每次出图

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W4
**Files:** packages/format/src/model/bible.ts, packages/creator/src/pipeline/art/{drawing,draw,candidates,paint,prompt}.ts, packages/creator/src/prompts/art.painter.md, tests/unit/agrt-art-prompt.test.ts, tests/unit/m1b-art.test.ts, tests/unit/art-style-reference-selection.test.ts (新), tests/fixtures/cassettes/m1b-art/, docs/visuals.md
**Read first:** spec「出图提示词」「How it is built · 角色人物标签 / 提示词与审核」；research `visual-direction-workflow.md` 第 4、8、9 轮与「提示词还可以优化的地方」1–4；`docs/visuals.md` 2.4
**Check:** `pnpm exec vitest run tests/unit/agrt-art-prompt.test.ts tests/unit/m1b-art.test.ts tests/unit/art-style-reference-selection.test.ts && pnpm typecheck` → 全部通过 (on base: 前两个文件通过——m1b-art 在高负载并行时偶发超时，单独跑通过；第三个文件尚不存在)

- [ ] `styleSchema.references` 去掉 `maxItems: 3`；每项新增可选 `assetType: sprite | scene | cg`、`tags: { gender?: male | female, age?: child | teen | adult | elder }`、`origin: original | sample`；角色条目新增可选 `figure: { gender?, age? }`。旧工程照常读。
- [ ] 删掉 `generationReferenceFilter` 的剔除：没有身份参考的角色也带画风参考图；同步更新 `m1b-art.test.ts` 里锁定旧行为的断言（改成断言新行为，不删测试）。
- [ ] 出图时按素材类型过滤画风参考（立绘 / 场景 / CG；没有标注类型的参考对所有类型可用），立绘再按角色 `figure` 与参考 `tags` 的匹配度排序，每次最多 4 张；没有匹配组时取该类型全部参考按顺序截前 4 张。
- [ ] 立绘（造型基准与表情差分）的光线由代码固定为一句均匀中性光（适合放到任意背景上），画师的 `lighting` 槽位像 `camera` 一样不进立绘内容段；场景和 CG 不变。
- [ ] `art.painter.md`：基准立绘要求能搭配任何表情的自然站姿、表情中性贴近角色平时；夸张动作和手持道具（服装本身带的除外）留给 CG。
- [ ] 固定句与拼装顺序（`0773c093`）不变；`agrt-art-prompt.test.ts` 断言新的立绘光线句与参考挑选。
- [ ] 重新生成合成录制（`NL_REPLAY=strict pnpm exec tsx tests/fixtures/cassettes/m1b-art/author.ts`）；更新 `docs/visuals.md` 2.4/2.5 描述参考挑选、立绘光线和姿势规则。
