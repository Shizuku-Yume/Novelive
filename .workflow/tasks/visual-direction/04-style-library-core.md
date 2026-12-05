# 04: 画风库存储与分析流程（后台）

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W1
**Delivers:** 画风库 IPC 命令与事件（07、09 使用），画风读取接口（05 使用）
**Files:** packages/creator/src/style-library/（新目录）, packages/creator/src/prompts/style.*.md（新）, packages/creator/src/contract/style-library.ts（新）与 contract 入口注册, packages/creator/src/runtime.ts（只加注册）, tests/unit/style-library.test.ts（新）, tests/fixtures/cassettes/style-library/（新）
**Read first:** spec「画风库」「How it is built · 画风库存储」；research 第 3、5、6、7 轮与 Settled 中画风库细节；decisions「2026-12-06 - 应用级画风库，不内置第三方作品图」
**Check:** `pnpm exec vitest run tests/unit/style-library.test.ts && pnpm typecheck` → 通过 (on base: 文件尚不存在)

- [ ] 存储 `<userData>/styles/<id>/`：`style.json`（名称、用户描述、生成描述、状态 `analyzing | review | ready | needs_attention`、参考模式 `samples | originals`、版本号）、`originals/`、`samples/`、`trials/`；每张参考图记 `assetType`、`tags`、`color`、`origin`（与 01 的 schema 同名同值）。持久目录，不受缓存清理影响。
- [ ] 分析四步，每步结果落盘、可停止、失败只补没完成的部分：1 视觉模型分类（类型、性别、年龄段、彩色/黑白；黑白不作画风参考）；2 按固定项写画风描述（线条、上色、阴影、眼睛、头发、衣服、整体、不要什么；用户描述优先；禁用“低对比、粉彩、半透明、白皙”一类词，颜色按看到的写）；3 只从原图生成样本，每个性别多个不同角色，发色覆盖深、浅、鲜艳，场景和 CG 各几张，样本进入待确认；4 固定一男一女测试角色各试画一张。
- [ ] 命令：列表、新建、上传/删除参考、改分类、改描述、开始/停止/继续分析、确认样本、重画试画、确认入库、切换参考模式、删除画风；事件：分析进度与状态变化。新代码放新文件；`runtime.ts` 和 contract 入口只加注册行（避免和正在收尾的 bible-ui-craft 冲突）。
- [ ] 单元测试用合成录制覆盖：四步顺序、停止后继续只补缺的步骤、用户改分类后挑参考、黑白图不进画风参考、导出给作品的读取接口（描述 + 当前模式下的参考列表）。
- [ ] 真实运行一次：用所有者的柚子社立绘（`/home/shizuku/tmp/out/stand/` 下 和奏、めぐる、寧々、七緒、太一、秀明 的 `制服/d1/01.png` 或 `私服/d1/01.png`；只在本地，不进仓库）在临时 `HOME` 下建一个画风跑完四步，产物和用量存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task04/`；地址和 Key 从 `/home/shizuku/Project/Novelive/.env.local` 读。
