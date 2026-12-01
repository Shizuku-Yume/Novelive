# 评测 harness（`tools/eval/`）

真实模型评测 harness，设计依据 agent-runtime spec §5。之后每个窗口与 gate 都用它证明改动没有让管线变差。

## 用法

```sh
# 只读加载 relay 凭据（不写入任何文件）
set -a; source /home/shizuku/Project/Novelive/.env.local; set +a

# 跑一次评测
pnpm eval run --label baseline --out <输出目录> \
  [--samples yesou,fusheng,botchan] [--chapters 2] \
  [--stages preview,synthesis,writing,review,art] \
  [--image-cap 30] [--token-cap 15000000] \
  [--source-chapters 6] [--baseline]

# 对比两次运行（读两边的 report.json 与产物副本）
pnpm eval compare <baseline目录> <candidate目录> --out <输出目录>
```

```sh
# 把若干按样本分开跑的部分运行合并成一次完整运行的目录
pnpm eval merge --label baseline --out <输出目录> <部分运行目录>…
```

- `--samples`：`tools/eval/samples.json` 里的样本 id，逗号分隔；默认全部。
- `--chapters`：每个样本进入生产的章数。
- `--stages`：截断流水线；缺省跑全部五个阶段。
- `--image-cap` / `--token-cap`：本次运行的显式上限。硬上限（spec §5）：文本 1500 万 token、图片 30 张，不得超过。上限通过显式 `RunBudget` 传入运行时，不用环境变量。
- `--source-chapters`：只导入原文前 N 章（长篇抽样）。
- `--baseline`：把本次运行标记为未改动基线（写入 report 的 `source.baseline`，默认 false）。官方基线运行应带上该标志。

## merge（合并部分运行）

真实评测一次跑几个小时，容易被中断；基线因此常按样本分开跑（`pnpm eval run --samples X --out parts/X`），再用 merge 合成一份完整 report：

```sh
pnpm eval merge --label baseline --out runs/baseline parts/yesou parts/fusheng parts/botchan
```

合并语义：

- 各部分的 report.json 必须一致：`formatVersion`、`chaptersPerSample`、`stagesRequested`、模型清单、`source.commit` 有任何不同即拒绝（否则合成报告没有意义）；样本 id 不得重复。
- `samples` 取各部分并集；`total` / `totalCostUsd` / `wallClockMs` 用与单次运行相同的聚合（`mergeTotalMetrics`）从合并后的样本重算：计数器求和、可空 agent 比率先合并各桶的分子/分母计数再算比率（formatVersion 2 起每桶携带 `agentRateCounts`；v1 报告没有计数，合并会直接报错而不是按桶平均出错误的比率）、墙钟为各样本 run 墙钟之和。
- **caps 为各部分之和**：每个部分运行各自在上限下执行，合并报告代表的工作总量消耗的预算是各部分预算之和。这只是记账约定——合并报告上的 caps 从未作为单一预算被执行过。任一部分 uncapped（null）则合并后该项为 null。
- `startedAt` 取各部分最早值，`finishedAt` 取最晚值；`source.baseline` 仅当所有部分都是基线时为 true；`label` 取命令行给定值。
- 各部分 report 引用的产物文件（剧本、previews、bible 副本与 manifest、asset registry 副本与 manifest，包括 manifest 里列出的每个文件）按原相对路径复制进合并目录。样本 id 不重复因此不会碰撞；同路径同字节视为共享，同路径不同字节直接报错。写完后校验合并 report 引用的每个产物路径在合并目录里真实存在。

## 已知限制：中断时的清理竞态（BUG-A）

样本被 watchdog 或失败中断时，harness 在删除临时工程目录前会 `await runtime.shutdown()`。但**旧管线的 shutdown 不保证在写管线 worker 真正停笔**（scheduler dispose 会提前清掉任务跟踪，`close()` 也不等 scheduler 排空）：中断瞬间仍在写的 worker 可能在目录被删后继续写入，留下半拉路径碎片并打出 ENOENT 噪音行。失败本身已作为数据记录，指标不受影响，但日志里出现的 ENOENT 失败行可能来自这个竞态而不是样本本身。

harness 侧的保证只有：shutdown 本身抛错时**不删任何目录**并打印保留路径（陈旧临时目录可恢复，半删除的工程不可恢复）。真正的修复属于旧管线 shutdown 语义（scheduler dispose/close 排空 in-flight 任务），归 agent kernel/run 生命周期（窗口 02）范围，harness 无法在自己一侧绕过。跑基线时如需规避：按样本分开跑再 merge，且不要并行启动多个 harness 进程（首次中断的事后分析见 `/tmp/agrt-01-base/DIAGNOSIS.md`）。

## 模型配置

**模型白名单（维护者硬性规定）**：只允许 `gpt-image-2.6-sunburst`、`devin-swe-2-1`、`deepseek-v4.1-flash`、`gemini-3.8-flash`。其他模型（claude、gpt-6、gemini-4 家族以及 `devin-swe-2-1` 以外的 devin 型号等）一律不得出现在代码、脚本、测试、评测与冒烟中。harness 启动时校验配置里的模型全部在白名单内，否则拒绝运行。

基线与之后所有运行必须一致，经 `.env.local` 的 relay（anthropic-messages 用根地址，openai 格式加 `/v1`）：

| 角色       | 模型                     | API                          |
| ---------- | ------------------------ | ---------------------------- |
| main       | `devin-swe-2-1`          | openai-responses（`/v1`）    |
| writing    | `devin-swe-2-1`          | openai-completions（`/v1`）  |
| fast       | `deepseek-v4.1-flash`    | anthropic-messages（根地址） |
| visual     | `gemini-3.8-flash`       | openai-completions（`/v1`）  |
| image      | `gpt-image-2.6-sunburst` | —                            |
| judge 主评 | `devin-swe-2-1`          | openai-responses（`/v1`）    |
| judge 副评 | `gemini-3.8-flash`       | openai-completions（`/v1`）  |

## 样本

`tools/eval/samples.json` 记录每个样本的 `id`、`path`、`url`、`sha256`、`language`、`targetLanguage`：

- `yesou` — `~/novelive-testbooks/yesou-puyan.txt`（长篇，`--source-chapters 6` 抽样；设定召回对照 `tests/fixtures/m1a-owner-book/`）
- `fusheng` — `~/novelive-testbooks/fusheng-liuji.txt`（第一人称散文体）
- `botchan` — 青空文库公版『坊っちゃん』（夏目漱石，UTF-8），目标语言 zh-CN（跨语言）

## 输出目录布局

```
<out>/report.json
<out>/<sampleId>/artifacts/scripts/<chapterId>.nvs   # 每章剧本（全部场景拼接）
<out>/<sampleId>/artifacts/previews/<chapterId>.json
<out>/<sampleId>/artifacts/bible/…                   # 三个作用域（series/volume/work）的设定集与术语表
<out>/<sampleId>/artifacts/bible-manifest.json       # 已复制的设定文件清单
<out>/<sampleId>/artifacts/assets/…                  # asset-registry.json 副本
<out>/<sampleId>/artifacts/asset-manifest.json
```

report.json 内的产物路径全部相对于 `<out>`，整个目录可以整体移动。剧本产物优先拼接该章的全部场景文件；staging 尚未写出场景文件时（例如管线在写作阶段失败或中断），metrics 改用原文侧的 `source/production/<chapterId>/draft.nvs` 替补，draft 也不存在或为空时该章的 `scripts[<chapterId>]` 记为 null。

## report.json schema

```
formatVersion: 2
label, startedAt, finishedAt: string
source: { commit: string | null, baseline: boolean }
chaptersPerSample: number
stagesRequested: EvalStage[]
caps: { tokenCap: number | null, imageCap: number | null }
models: [{ role, model, provider }]
samples: { [sampleId]: SampleMetrics }
total: StageMetrics
totalCostUsd: number | null
wallClockMs: number
```

说明：

- **测量范围**：对多卷且未用 `--source-chapters` 截断的样本，harness 只测量第一卷（v0001 的 work）；其余卷不参与指标与产物副本。
- `source.baseline` 由驱动器根据 `pnpm eval run` 的裸 `--baseline` 标志写入（默认 false）；官方基线运行应带上该标志。注意：第一次基线运行（label `baseline`，commit `4785e07`）早于该标志，报告中为 false；识别它请靠 `--label` 与 `source.commit`，不要依赖这个布尔值。

`SampleMetrics`：

```
sampleId, title, status: 'ok' | 'partial' | 'failed'
stageOutcomes: [{ stage, status: 'ok'|'failed'|'skipped', error }]
chapterIds: string[]
total: StageMetrics
byStage: { [stage]: StageMetrics }         # stage ∈ import|preview|synthesis|writing|review|art
byChapter: [{ chapterId, stagesCompleted, stagesFailed, total, byStage }]
assets: AssetMetrics
artifacts: QualityArtifacts                # 产物副本相对路径；缺失为 null
runWallClockMs: number
```

## 指标定义（`StageMetrics`）

用量指标（来自工程 SQLite `usage` 表，按 `purpose` 归阶段）：

| 字段                                   | 定义                                                                                                                                                           |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inputTokens` / `outputTokens`         | 文本请求输入/输出 token 总和                                                                                                                                   |
| `cacheReadTokens` / `cacheWriteTokens` | 提供商提示缓存读/写 token                                                                                                                                      |
| `textRequests` / `imageRequests`       | 文本/图片请求数                                                                                                                                                |
| `images`                               | 生成图片总张数（`image_count` 求和）                                                                                                                           |
| `wallClockMs`                          | 该桶首条到末条 usage 记录的时间跨度；少于两行记 0                                                                                                              |
| `costUsd`                              | 有定价行（`cost_priced=1`）的金额总和；**一行定价都没有时为 null**（区分"未知"与"免费"）。relay 不回报价格，通常为 null，参考金额由对比/检查环节按模型价目估算 |
| `cacheHitRate`                         | `cacheRead / (cacheRead + input)`；无输入 token 时为 null                                                                                                      |

Agent 指标（来自 `agent_run`/`agent_event` 表；**旧管线没有这两张表，全部为 null**，null 表示"该管线产不出此指标"，不是 0）：

| 字段                       | 定义                                                                                  | 来源事件                      |
| -------------------------- | ------------------------------------------------------------------------------------- | ----------------------------- |
| `firstPassRate`            | 首次提交即被接受的 finish / 全部 finish 提交                                          | `finish {ok, first}`          |
| `verifyRejectionRate`      | verify 退回项 / 全部 verify 判定项                                                    | `verify {accepted, rejected}` |
| `repairTurnsMean`          | 每 run 平均修复轮数（schema 无效或 verify 退回的重提交）                              | `repair`                      |
| `reviewIssuesBySeverity`   | 审稿问题数 `{blocker, major, minor}`                                                  | `review_issue {severity}`     |
| `revisionFixRate`          | 复核判 `fixed` / 进入复核的返修项                                                     | `verify_fix {verdict}`        |
| `reviewRoundsMean`         | 每 run 平均复核轮数；无任何 `review_round` 事件时为 null（表示未发生复核，而非 0 轮） | `review_round`                |
| `visualAuditFirstPassRate` | 视觉审核首轮通过 / 全部首轮审核                                                       | `visual_audit {firstPass}`    |

未知的 event kind 被忽略，schema 向前兼容。

**跨桶聚合（formatVersion 2）**：每个桶同时携带 `agentRateCounts`——上表所有比率/均值的原始分子分母计数（`firstPassRuns`/`finishRuns`、`verifyAccepted`/`verifyRejected`、`repairTurns`/`runs` 等）。阶段→章节→样本→跨样本的每一层汇总都**先求和这些计数，再从合并后的计数算比率**；一个桶在汇总比率中的权重就是它实际代表的 run 数、判定数或审核数，而不再是桶数。v1 报告没有计数字段，其比率无法精确汇总：`merge` 遇到带比率的 v1 桶会直接报错，不会按桶平均出错误的比率。

资源指标（`AssetMetrics`，来自 `asset`/`task` 表）：

| 字段                                         | 定义                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------- |
| `total` / `placeholder` / `failed` / `stale` | 各状态素材数                                                          |
| `placeholderRate`                            | `placeholder / total`；无素材时 null（不是满分）                      |
| `needsAttention`                             | 结束时 `needs_attention` 状态的任务总数（spec 的 needs_attention 数） |
| `assetsNeedingAttention`                     | 其中 kind=image 的任务数                                              |

## 阶段归属与章节归属

- 阶段：`usage.purpose` 映射（`preview→preview`、`synthesize→synthesis`、`write→writing`、`review→review`、`stage`/`draw→art`、其余→`import`）。
- 章节：`usage` 表没有章节列。写作/审稿/美术阶段的行通过 `run` 表归属：`run.ref` 是章节 id，`started_at`/`ended_at` 给出区间；usage 时间戳落在哪个章节 run 区间就归哪章。图片行优先归 image run，文本行优先归 chapter run。预览/综合/导入不属于任何章节，只进样本级汇总。
- 样本总览的 `byStage` 覆盖所有章节；`byChapter` 是每章分解。跨样本汇总在 report 顶层 `total`。

## 费用记录方式

管线把每次文本/图片调用写进 `usage` 表（token、缓存读写、图片张数）；relay 不回报单价时 `cost_priced=0`、`costUsd` 为 null。评测报告的金额因此是**参考金额**：compare 按样本的模型价目（每百万 token 输入/输出/缓存读/缓存写单价、每张图片单价）从 token 用量估算。每次运行的实际 token、图片张数与参考金额写进 `progress-01.md`。

## compare 输出

`pnpm eval compare A B` 产出：

- `compare.json` / `compare.md` — 指标差异表（上表所有指标按阶段并排）
- 剧本成对评审：主评 `devin-swe-2-1`、副评 `gemini-3.8-flash` 双 judge 各自对同一章的新旧两份剧本 + 原文按忠实度/可读性/演出三维打分，A/B 位置随机化，每对评两次交换顺序；输出两个 judge 的各自结果与一致率（主评与写手同模型，新旧两边对称偏差可抵消，副评用于交叉校验）。每个维度的胜率旁边都标注参评章节数；**少于 6 章（`MIN_JUDGED_CHAPTERS`）时胜率标记为"样本不足"**——一两章的胜率只是噪声，不得作为验收证据。验收时样本规模必须足够：默认 3 样本 × `--chapters 2` 恰好 6 章，刚好踩线；跑更多章或更多样本时取实际参评数。
- 设定召回分：复用 `tests/acceptance/bible-patch-score.ts`，限定在抽样章节出现的条目

## 验收线（spec §5）

缓存命中率 > 0；墙钟与每章成本不高于基线；成对评审新管线胜率 ≥ 50% 且忠实度不低于基线；设定召回不低于基线；占位图率不高于基线。

## 测试

`tests/unit/eval-metrics.test.ts` 用合成 SQLite 与临时工程目录测指标计算（含 `orchestration` 编排健康指标：成功/partial/escalated/interrupted 比例、P50/P95 延迟、重试次数、重复 scope 运行数与每章参考成本），`tests/unit/eval-merge.test.ts` 用合成部分运行目录测 merge 的汇总、产物复制与兼容性拒绝，`tests/unit/eval-compare.test.ts` 测成对评审与 diff 逻辑，`tests/unit/eval-budget.test.ts` 用离线假传输测显式 `RunBudget` 上限与 `--stages` 阶段隔离，`tests/unit/eval-orchestration-failures.test.ts` 覆盖 7 类编排层故障注入用例（资料更新与强制重试、verify 抛错补交与升级、同 scope 双发、重启提交边界、流中断/取消与重放缺口隔离、并行专家部分失败、轮次与显式预算耗尽）。均不碰真实模型，`NL_REPLAY=strict` 下可跑，并作为独立门禁接入 Linux CI：

```sh
NL_REPLAY=strict pnpm test:orchestration
NL_REPLAY=strict pnpm exec vitest run tests/unit/eval-metrics.test.ts tests/unit/eval-merge.test.ts tests/unit/eval-compare.test.ts tests/unit/eval-budget.test.ts
```
