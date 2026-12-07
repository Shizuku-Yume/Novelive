# 04: 画风库存储与分析流程（后台）

**Effort:** visual-direction
**Blocked by:** None
**Covers:** W1
**Delivers:** 画风库 IPC 命令与事件（07、09 使用），画风读取接口（05 使用）
**Files:** packages/creator/src/style-library/（新目录）, packages/creator/src/prompts/style.*.md（新）, packages/creator/src/contract/style-library.ts（新）与 contract 入口注册, packages/creator/src/runtime.ts（只加注册）, tests/unit/style-library.test.ts（新）, tests/fixtures/cassettes/style-library/（新）
**Read first:** spec「画风库」「How it is built · 画风库存储」；research 第 3、5、6、7 轮与 Settled 中画风库细节；decisions「2026-12-06 - 应用级画风库，不内置第三方作品图」
**Check:** `pnpm exec vitest run tests/unit/style-library.test.ts && pnpm typecheck` → 通过 (on base: 文件尚不存在)

- [x] 存储 `<userData>/styles/<id>/`：`style.json`（名称、用户描述、生成描述、状态 `analyzing | review | ready | needs_attention`、参考模式 `samples | originals`、版本号）、`originals/`、`samples/`、`trials/`；每张参考图记 `assetType`、`tags`、`color`、`origin`（与 01 的 schema 同名同值）。持久目录，不受缓存清理影响。
- [x] 分析四步，每步结果落盘、可停止、失败只补没完成的部分：1 视觉模型分类（类型、性别、年龄段、彩色/黑白；黑白不作画风参考）；2 按固定项写画风描述（线条、上色、阴影、眼睛、头发、衣服、整体、不要什么；用户描述优先；禁用“低对比、粉彩、半透明、白皙”一类词，颜色按看到的写）；3 只从原图生成样本，每个性别多个不同角色，发色覆盖深、浅、鲜艳，场景和 CG 各几张，样本进入待确认；4 固定一男一女测试角色各试画一张。
- [x] 命令：列表、新建、上传/删除参考、改分类、改描述、开始/停止/继续分析、确认样本、重画试画、确认入库、切换参考模式、删除画风；事件：分析进度与状态变化。新代码放新文件；`runtime.ts` 和 contract 入口只加注册行（避免和正在收尾的 bible-ui-craft 冲突）。
- [x] 单元测试用合成录制覆盖：四步顺序、停止后继续只补缺的步骤、用户改分类后挑参考、黑白图不进画风参考、导出给作品的读取接口（描述 + 当前模式下的参考列表）。
- [x] 真实运行一次：用所有者的柚子社立绘（`/home/shizuku/tmp/out/stand/` 下 和奏、めぐる、寧々、七緒、太一、秀明 的 `制服/d1/01.png` 或 `私服/d1/01.png`；只在本地，不进仓库）在临时 `HOME` 下建一个画风跑完四步，产物和用量存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task04/`；地址和 Key 从 `/home/shizuku/Project/Novelive/.env.local` 读。

## Progress

**Base commit:** ccdb786529192197f18eabd57eda20d083675fa8（分支起点；实现提交 f0258ca9 在其上，随后 merge visual-direction/integration（02 已归档）为 8aebb73a）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task04/`：

- `landing-task-check.log` — 合并后任务 Check：`pnpm exec vitest run tests/unit/style-library.test.ts`（17 过，合并带入 2 个新用例）+ `pnpm typecheck` 均退出 0
- `landing-pnpm-check.log` — `NL_REPLAY=strict pnpm check` 退出 0（168 文件 2145 过 2 跳过；packages/ui 的 26 条 lint warning 为既有，非本任务引入）。首轮曾红：ui-trace-stages 要求画风库新阶段/操作在运行记录页有本地化标签——`51414112` 补 traceText 的 stageName/operationName 与四 locale 的 runs.json 后复跑全绿（评审通过后除合并冲突解决外唯一的代码改动）
- `landing-e2e-m1b.log` — `pnpm build`（退出 0）+ headless Playwright `m1b-gate.spec.ts m1b-creation-ui.spec.ts`（6 过）
- `check-command.log`、`unit-test-final.log`、`typecheck.log` — 评审前基线（1 文件 15 过 + typecheck 退出 0）
- `real-run/` — 真实运行：所有者柚子社立绘 6 张参考上传后四步全 done（`style.json` steps 全 `done`、状态 `analyzing` 待人工确认入库）；`samples/` 6 张按发色覆盖男女样本、`trials/` 男女试画各 1 张、`classification.json`、`generated-description.txt`、`export-for-work.json`、`progress-log.json`、`usage.jsonl`（真实用量，模型 gemini-3.5-flash-lite / gpt-image 系）、`real-run-output.log`（306.4s 跑完，退出 0）；原图只在本地不进仓库
- `landing2-task-check.log` — 二次落地复核：`pnpm exec vitest run tests/unit/style-library.test.ts`（17 过）+ `pnpm typecheck` 退出 0
- `landing2-strict-test.log` — `NL_REPLAY=strict pnpm exec vitest run tests/unit/style-library.test.ts` 退出 0（17 过；integration 端同文件曾 6/17 红，根因为 task-01 改 `pipeline/art` 提示词组装后磁带键失配 `Missing strict replay cassette`，`e5e94a41` 重录磁带修复，README 已补重录说明）
- `landing2-pnpm-check.log` — `NL_REPLAY=strict pnpm check` 跑到底退出 0（181 文件 2274 过 2 跳过，一轮即绿，无需复跑 flake）
- `landing2-build.log`、`landing2-e2e-m1b.log` — `pnpm build` 退出 0 + headless Playwright `m1b-gate.spec.ts m1b-creation-ui.spec.ts` 6 过退出 0
**Review:** pass (base ccdb786529192197f18eabd57eda20d083675fa8, reviewer vd04-reviewer)

### Rework round 1（04-a deriveStyleStatus 共享化 + review 不再以样本确认为门；04-b 结构化失败细节 + 简短中文摘要）

**Base commit:** 5cdda3ba7c94b3717085ea140601cc656f8382d7（rework 提交：共享 `status.ts` deriveStyleStatus、`StyleStepError` 结构化 details、`confirmTrial` 入库前置守卫；含评审三项 minor 修复——`stepFailureSummary` 识别 plain-object 契约错误的 message、confirmTrial 守卫单元测试、contract.md 补 `details[].index` 非参考图单元语义行）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task04/rework-r1/`：

- `task-check.log` — 任务 Check：`pnpm exec vitest run tests/unit/style-library.test.ts`（24 过，新增 4 个 rework 用例：deriveStyleStatus/收敛、classify 失败摘要、confirmTrial 三态守卫、stepFailureSummary plain-object）+ `pnpm typecheck` 均退出 0
- `pnpm-check.log` — `NL_REPLAY=strict pnpm check` 退出 1（2422 过 / 1 失败 / 2 跳过）：唯一失败 `tests/integration/m1b-offline-dry-run.test.ts › concurrent-sunburst`——打回反馈钉死的 rework 项 **06-b**（并发 8 档位快照时序 race，归任务 06 修复），与本任务 diff 零交集（`git diff integration...HEAD` 仅 style-library 模块）
- `m1b-offline-dry-run-rerun.log` — 该失败文件在本分支单跑复现退出 1（确定性 race，非负载 flake）
- `m1b-offline-dry-run-integration-base.log` — 同一文件在 integration 基座 `2fdea524`（不含 vd-04 任何内容）单跑同样失败退出 1：证实为 06-b 钉死的既有 race，非本 rework 引入；其余全部测试两跑全绿
- `build.log`、`e2e.log` — `pnpm build` 退出 0 + headless Playwright `style-library.spec.ts style-library.screenshots.spec.ts m1b-gate.spec.ts m1b-creation-ui.spec.ts` 10 过退出 0

**Review:** pass (base 5cdda3ba7c94b3717085ea140601cc656f8382d7, reviewer vd04-review) — 评审三项 minor 已修复：`stepFailureSummary` 对 `{code,message}` plain-object 取中文 message（proper type narrowing，无 `as any`）+ 单元测试；confirmTrial 守卫三个单元测试（samples 无确认样本拒「还没有确认任何样本」/步未跑完拒「分析还没有跑完」/originals 四步 done 入库成功）；contract.md 补非参考图单元 `details[].index` 为 1-based 生成顺序位次、`unit` 为中文标识标签的语义行。

### Rework round 2（M2：invalid_state 等门槛码正式入册跨 IPC + 「确认入库」前置禁用提示）

**Base commit:**（rework 提交见本分支 git log：stateErrorCodes 入册 contract/errors、wire schema 派生吸纳、workbenchFail 类型共用、humanizeError 门禁文案优先、StyleDetailPage 禁用 + 提示行 + Tooltip、四 locale 补全、单元/e2e 断言）

**Check after:** 证据在 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task04/rework-r2/`：

- `task-check.log` — 任务 Check：`pnpm exec vitest run tests/unit/style-library.test.ts`（27 过，新增 IPC 边界用例：两道 confirmTrial 门槛经真实 `creatorCommandError` 后 code 保持 `invalid_state`、message 原文保留；visual_style_not_final / visual_busy 同断；未在册码对照仍抹 internal）+ `tests/unit/ui-style-confirm-gate.test.ts`（4 过：无确认样本禁用+提示/确认后启用/originals 无门槛/步未跑完报分析）+ `tests/unit/ui-format.test.ts`（52 过，新增 stateErrorCodes 全码本地化覆盖与门禁中文 message 优先用例）+ `pnpm typecheck` 均退出 0
- `pnpm-check.log` — `NL_REPLAY=strict pnpm check` 退出 0（194 文件 2451 过 2 跳过，一轮即绿；无 m1b-art/agent-workflows 超时，无需 flake 复跑）
- `build.log`、`e2e-style-library.log` — `pnpm build` 退出 0 + headless Playwright `tests/e2e/style-library.spec.ts` 3 过退出 0（新增断言：样本未确认时 `style-confirm-library` disabled 且 `style-confirm-hint` 可见含「样本」；确认样本后 enabled 且提示消失）
- `e2e-full.log` — 全量 e2e（124 测试 8 workers）：119 过 / 3 跳过 / 2 失败——`m4-single-instance`（215 行 reload 表面化）与 `m4-window-state`（95 行最大化持久化，打回反馈点名的已知负载 flake）均为负载型抖动，与本 diff 零交集（m4 模块，不触 style-library/visual/workbench）
- `e2e-flake-rerun.log` — 两失败 spec 单跑 6/6 全过退出 0，证实负载 flake 非回归

**Review:** pass (base 461c870f, reviewer vd04-rework-reviewer)
