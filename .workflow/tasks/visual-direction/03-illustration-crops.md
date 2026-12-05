# 03: 插图里的每个角色裁成全身和脸部参考，外形卡看图写

**Effort:** visual-direction
**Blocked by:** 01
**Covers:** W2
**Files:** packages/creator/src/import/wizard/{illustrations,index}.ts, packages/creator/src/prompts/import.screening.md（及新的裁切提示词）, packages/creator/src/synthesis/entity-card/*, packages/creator/src/prompts/synthesis.entity-card.md, packages/creator/src/project/production/session.ts（插图→角色参考的那段，约 1049-1066）, tests/unit/illustration-crops.test.ts (新), tests/unit/m4-epub.test.ts, tests/unit/m1a-synthesis.test.ts, tests/fixtures/cassettes/m1a-synthesis/
**Read first:** spec「插图人物参考」「How it is built · 插图裁切」；research「现状问题」与 Settled 第 1–3 条
**Check:** `pnpm exec vitest run tests/unit/m4-epub.test.ts tests/unit/m1a-synthesis.test.ts tests/unit/illustration-crops.test.ts && pnpm typecheck` → 全部通过 (on base: 前两个文件通过；第三个尚不存在)

- [ ] 筛选之后视觉模型给每张入选插图里的每个可识别角色输出全身（或半身）框和脸框，角色 ID 只能从候选名单复制；多人图拆给各个角色。`sharp` 按框裁切到 `source/imports/illustrations/crops/`。
- [ ] 每个角色保留一张全身、一张脸部，写进设定集角色 `references`（`description` 标明全身/脸部与来源插图）；裁切不关心图片来源（EPUB、上传共用一条路）。
- [ ] 插图标彩色 / 黑白：黑白只作人物参考，彩色（封面、彩页）可作画风参考候选。
- [ ] 实体卡写作增加看图输入：读该角色的裁图写外形卡，看得见的细节以插图为准，插图没体现的保留文字；同时从原文判断 `figure`（性别、年龄段，01 的字段）。
- [ ] 真实运行：用 Re0 第一卷插图（`/home/shizuku/文档/re0/Re：从零开始的异世界生活-01/source/imports/illustrations/`，原图不进仓库）跑一次框选+裁切，裁图与框选结果存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task03/`，人工核对爱蜜莉雅、昴各有全身和脸部、多人图被拆开；结论写进 `## Progress`。
- [ ] wire `styleSchema` / `figure` 字段 from 01。
