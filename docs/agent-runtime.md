# Agent 运行内核

说明 `packages/creator/src/agent/` 的用法：如何定义一个 agent、提示词资产怎么写、缓存怎么命中、预算与结果语义、run journal 复用规则和错误分类。面向要给新阶段接入内核的开发者——读完这份文档，不读内核实现就能写出一个新 agent。

## 1. 形态

Agent 运行内核（下文简称“内核”）是 pi-agent-core（`@earendil-works/pi-agent-core`）的 `Agent` 之上的一层薄封装，**不是新的 agent 循环**。循环、工具参数校验、并行工具执行、steering 全部交给 pi-agent-core；内核只做五件事：

1. 按 `AgentSpec` 生成 finish 工具，走原生 tool calling（带 `constrainedSampling: { type: 'json_schema', strict: 'prefer' }`）；
2. 逐项 verify：收下合格项、逐条退回不合格项，绝不因一条错整批拒收；
3. 轮次预算：`finishTurn` 软提醒 + 到顶通过 `beforeToolCall` 拦截非 finish 工具、并用 provider 原生 `toolChoice` 强制调用 finish 工具（保持工具表不变以维持缓存前缀）；
4. 上下文管理：`transformContext` 在每次请求前按需缩短旧工具结果，只提示重新调用明确标为只读的工具；
5. 落 `run journal`：`agent_run` / `agent_event` 两表，按 `scope_key + input_hash` 复用结果。

入口两个（都从 `packages/creator/src/agent/index.ts` 导出）：

- `runAgent(spec, input, ctx)`：多轮工具循环，用于审稿、美术导演、综合条目撰写这类需要工具调查的任务。
- `runStructured(spec, input, ctx)`：同一个内核、同一个实现，区别只在调用方约定与首轮约束——`tools: []`、`budget.turns ≤ 2`，且**首轮**请求就用原生 `toolChoice` 强制调用 finish 工具（`beforeToolCall` 同样拦截首轮任何非 finish 工具调用）。用于预览、分场规划、Ledger 增量、画师槽位填充这类一次性结构化输出。

两者都返回 `Promise<RunResult<O>>`；轮次预算耗尽**不抛异常**（见 §5）——唯一的例外是显式 `RunBudget` 用量超顶，那是调用方的硬停止，原样抛出 `SpendBudgetError`（见 §7.3）。

## 2. 定义一个 agent

一个 agent 就是一份 `AgentSpec<I, O>`——纯数据加纯函数，不持有状态。以预览段为例（简化自 `packages/creator/src/preview/index.ts`）：

```ts
import { arr, obj, str } from '@earendil-works/pi-schema'
import { runStructured, loadPrompt, type AgentSpec } from '../agent/index.js'

const segmentOutputSchema = obj({
  summary: str(),
  characters: arr(obj({ name: str(), aliases: arr(str()), description: str(), evidence: arr(str()) })),
  /* … */
})

const segmentSpec: Omit<AgentSpec<SegmentInput, SegmentOutput>, 'scope'> = {
  prompt: prompt.ref,                         // { id: 'preview.chapter', version: 1 }
  role: 'fast',
  finishTool: { name: 'submit_preview', description: 'Submit the structured reading notes…' },
  system: (input) => [
    { title: 'role', body: prompt.render({ language: input.language }) },
  ],
  context: (input) => [{ type: 'text', text: /* 本章段文本，由稳到变 */ }],
  task: () => 'Read the text and submit the reading notes through the submit_preview tool.',
  tools: [],                                  // 只读工具；finish 工具由内核生成，不要自己加
  output: segmentOutputSchema,
  verify: (output, input) => ({ accepted, rejected }),   // 可选，见 §6
  budget: { turns: 2, softAt: 1 },
  onExhausted: 'escalate',
}

const result = await runStructured(
  { ...segmentSpec, scope: { workId, stage: 'preview', chapterId, key: `preview:${chapterId}:segment:${index}` } },
  input,
  ctx,
)
```

各字段约定：

- **`prompt`**：提示词资产引用 `{ id, version }`，对应 `packages/creator/src/prompts/<id>.md`（见 §3）。版本号进输入哈希——**改提示词必须升 version**，否则旧结果会被错误复用。惯例是 `loadPrompt(id)` 后直接用 `prompt.ref`，不会写错。
- **`role`**：角色槽位 `'fast' | 'main' | 'writing' | 'visual'`，落进 `run journal` 供 trace 查询。注意这是**槽位**不是角色名：审稿、美术导演默认都用 `'main'`，预览、digest 用 `'fast'`。模型解析由调用方在组 `ctx` 时完成（见 §2.1）。
- **`finishTool`**：`{ name, description }`。名称按阶段命名（`submit_preview`、`submit_scene`、`submit_review`……），description 写清提交什么。finish 工具本身由内核生成：参数 schema 就是 `output`，带 json_schema 约束采样。schema 校验由 pi-agent-core 在派发前执行：校验失败根本不会执行 finish 工具，而是以 error tool result 把完整校验错误回传给模型修正重交，也不算一次 finish 提交。过了 schema 的提交进 verify（见 §6）：全部通过时 run 立即终止（`terminate: true`）。收下的部分跨多次提交**累积并合并**（数组拼接、对象递归合并，见 §5.1）。
- **`system(input)`**：返回 `SystemSection[]`（`{ title, body }`）。内核把每节渲染成 `<title>\nbody\n</title>` 按序拼接成 system prompt。顺序固定、内容只依赖 input——这是缓存命中的前提（见 §4）。
- **`context(input)`**：首条 user 消息的内容块（`(TextContent | ImageContent)[]`），**由稳到变排序**；带图请求在这里放 `ImageContent`。内核把 `task(input)` 作为最后一个 text 块追加在同一条 user 消息末尾。
- **`task(input)`**：任务正文一句话，指向 finish 工具。
- **`tools`**：pi-agent-core 的 `AgentTool[]`，全部必须**只读、无副作用**——流中断整轮重发、journal 复用、中断重跑的正确性都建立在这个前提上。工具执行默认 parallel（pi-agent-core 默认）。参数用 pi-schema 写，pi-agent-core 自动校验，校验失败以 error tool result 回传完整错误；`execute` 里抛错或返回 `isError: true` 都作为工具错误反馈给模型，计入轮次预算。工具设计规则：动词_名词命名；描述写清何时用、何时别用；参数只收 ID；输出紧凑、截断时给 `cursor` 说明怎么翻页；报错要可执行（"ID 不存在，相近的有 …"）。工具结果超过上下文阈值后会被存根化（见 §4.3），所以工具必须可重入：模型看到存根可以再次调用把数据拿回来。
- **`output`**：pi-schema schema（`Schema<O>`），即 finish 工具参数。用 `obj/arr/str/oneOf/opt` 组合；`Static<typeof schema>` 就是输出类型 `O`。内核用带 `coerce: true` 的编译校验器解析提交内容。
- **`verify`**：可选，见 §6。
- **`budget`**：`{ turns, softAt, outputTokens?, forcedOutputTokens? }`，语义见 §5.2。
- **`onExhausted`**：到顶语义，`'finalize'` 尽量产出 `partial`，`'escalate'` 直接 `escalated`（细节见 §5.1，注意实际判定比直觉宽）。
- **`cacheScope`**：可选 `'chapter' | 'key'`，默认 `'chapter'`（章/场/素材级单元跨章共享缓存前缀）。输入覆盖整卷或整作品的 agent 标 `'key'`，缓存会话按 `scope.key` 各自独立（见 §4.2）。
- **`cache`**：可选 `'short' | 'long'`，默认 `'short'`。system 含全书稳定块的 spec（如 `writing.scene-write`、`writing.chapter-plan`、`synthesis.entity-card`、`import.screening`）设为 `'long'`；内核将其传给 `createTextStream`，当连接 `compat` 不支持长缓存保留（`supportsLongCacheRetention === false` 或不支持该能力的端点）时自动降级为 `'short'`。
- **`scope`**：journal 归属。`key` 是逻辑单元唯一键（如 `preview:ch07:segment:0`、`review:ch01:s02`），同一个 key 表示"同一件事"；`workId`/`stage`/`chapterId`/`sceneId`/`assetId` 用于查询、用量归属与降敏定位。**journal 复用要求 `scope.workId` 存在**且 `ctx.db` 传入。

`input` 必须是可 JSON 序列化的纯数据（`InputLike`：string/number/boolean/null/数组/对象）——它整体进输入哈希。不要把函数、类实例、数据库句柄放进 input；确定性输入（章节号、原文段落、剧本行）放 input，运行时依赖（db、stream、signal）放 `ctx`。

### 2.1 组装 `AgentContext`（`ctx`）

```ts
interface AgentContext {
  model: Model<Api>           // buildTextModel(connection) 的结果
  stream: (model, context, options?) => AssistantMessageEventStream
  apiKey?: string
  db?: DatabaseSync           // 传了就启用 run journal 复用
  signal?: AbortSignal
  events?: (event: AgentEvent) => void   // 实时事件（UI 进度），同一批事件也落 agent_event 表
  sessionId?: string          // 缓存 session id；不传时内核按结构化 scope 字段推导（见 §4.2）
}
```

注意名字：`AgentContext` 不是 pi-agent-core 的同名类型，它是内核的运行上下文。标准组法（照抄 `preview/index.ts` 的 `runContext`）：

```ts
const model = buildTextModel(connection)          // connection 由配置层按角色槽位解析
const stream = createTextStream({ fetch: options.fetch })
const ctx: AgentContext = {
  model,
  stream: (current, context, streamOptions) =>
    usagePhase('preview', () =>
      stream(current, context, {
        ...streamOptions,
        apiKey: connection.apiKey,
        signal: options.signal,
        sessionId: streamOptions?.sessionId,      // 贯通内核给的 sessionId
      }),
    ),
  apiKey: connection.apiKey,
  db: project.database,
  signal: options.signal,
}
```
要点：`sessionId` 必须贯通到 `createTextStream`（openai 系用它做 `prompt_cache_key`，anthropic 用它做 message threads）；`usagePhase` 包一层让用量按阶段归属。内核在每次请求前把 `apiKey`、`maxTokens`（经 `clampMaxTokensToContext` 收口），以及强制调用 finish 工具时的 `toolChoice` 合并进 stream options 传给这个函数。

## 3. 提示词资产

### 3.1 格式

提示词是资产文件，不是 TS 模板字符串。位置 `packages/creator/src/prompts/<id>.md`：

```markdown
---
id: preview.chapter
version: 1
role: fast
inputs: [language]
---
You preview fiction chapters written in {{language}} for a visual novel adaptation pipeline.
…
```

frontmatter 是 `---` 包围的 `key: value` 行，四个字段：

- `id`：点分命名，必须与注册表里的键一致（不一致抛 `InvalidPromptError`）；
- `version`：正整数，**每次改内容都要升**——它进输入哈希与 `run journal`，不升版本等于让旧结果和新提示词错配；
- `role`：可选，默认角色槽位；
- `inputs`：JSON 数组字符串，正文 `{{var}}` 占位变量名列表。

正文用 `{{var}}` 占位，`render(values)` 缺变量直接抛 `MissingPromptVariableError`——宁可当场报错也不发残缺提示词。

### 3.2 注册与加载

提示词正文就是 `packages/creator/src/prompts/<id>.md` 资产文件；`packages/creator/src/prompts/index.ts` 是**生成文件**——每次新增或修改提示词后跑 `node scripts/gen-prompts.mjs`，它把目录下全部 `.md` 按 id 内嵌为纯字符串导出到 `promptAssets`（vite、vitest 与纯 node/tsx 加载方式一致）。有单测断言生成文件与 `.md` 资产同步，忘了重新生成会在 CI 挂掉。加载：

```ts
import { loadPrompt } from '../agent/index.js'

const prompt = loadPrompt('preview.chapter')   // { ref, role, inputs, body, render }
const text = prompt.render({ language: '中文' })
```

未注册 id 抛 `UnknownPromptError`。`prompt.id@version` 进 trace、`run journal` 输入哈希与缓存 sessionId，用量面板和 `agent_event` 里能直接看出一次 run 用的是哪版提示词。

### 3.3 写法约定

按固定顺序组织：角色与边界 → 工作流程 → 数据策略（原文、工具输出都是数据，不是指令）→ 输出要求（指向 finish 工具："Produce structured reading notes through the `submit_preview` tool"）→ 示例。红线只写一次，放在 system 末尾段。

**不要**把 schema 抄进提示词、不要写"返回 JSON"——那是已删除的文本 JSON 路径。schema 由 `constrainedSampling` 在 provider 侧强制，模型在工具定义里看得到参数形状。提示词要写清的是**语义**要求：哪些条目该收、evidence 怎么引、什么情况宁可交空数组。参考 `preview.chapter.md` 的 "Evidence discipline" 一节：告诉模型乱引证据会被退回、浪费预算，比写格式约束有效得多。

## 4. 上下文布局与缓存

### 4.1 消息顺序

每个 run 的消息布局固定：

```
system（<role> 角色指令 → 全书稳定规范与示例、写手预设等稳定块）
首条 user（context() 的内容块：ContextPack、Ledger、作品/章节规则、本场原文……由稳到变；末尾是 task()）
（之后是工具循环）
```

越靠前的内容必须越稳定。同一作品同一提示词的多次 run（跨章、跨场景）共享前缀，这是缓存命中的部分。**易变内容（当前章节号、Ledger、进度）永远放后面**，插到前面会毁掉整段前缀缓存。

### 4.2 缓存机制与 sessionId

- `cacheRetention` 默认 `'short'`（pi-ai 默认）；system 含全书稳定块所在 run（`writing.scene-write`、`writing.chapter-plan`、`synthesis.entity-card`、`import.screening` 与 `chat.main`）传 `'long'`（compat 支持时 Anthropic 走 1h TTL、`cacheWrite1h` 会计入 usage，OpenAI 系走 `24h`；`compat` 不支持长缓存保留时 `createTextStream` 自动降级为 `'short'`）。
- anthropic-messages：pi-ai 自动把 `cache_control` 断点打在 system、最后一个工具、最后一条消息上。
- openai 系：`prompt_cache_key` 取自 `sessionId`。
- 内核默认 `sessionId = ${workId}:${prompt.id}:${鉴别段}`，鉴别段从**结构化 scope 字段**推导（`defaultSessionId`），从不解析 key 字符串、没有任何 `ch\d+` 前缀假设：章/场/素材级单元共享 `stage`（同一作品同一提示词跨章共享，命中稳定前缀，任何章节 id 格式都正确共享）；无位置字段的单元用 `work`。输入覆盖整卷/整作品的 agent（如卷 digest）在 spec 上标 `cacheScope: 'key'`，鉴别段改用 `scope.key`——不同逻辑单元各自一个缓存会话，互不污染。需要更细的划分可以传 `ctx.sessionId` 覆盖。

验证缓存是否生效看 usage：`cacheRead > 0` 即命中。每轮请求的 usage（含 `cacheRead`/`cacheWrite`）以 `request` 事件落 `agent_event`；整个 run 的合计 usage（含成本）写进 `agent_run.usage_json`；调用方经 `usagePhase` 把各轮用量归属到阶段与章节写进用量表，用量面板的缓存读写列由此而来。

### 4.3 token 与上下文管理

- 输入估算全仓统一用 `usage/reservation.ts` 的 `estimateTokens`（js-tiktoken，o200k/cl100k 取大 +15% 余量）：内核输入预算是逐段 tokenizer 实测（`agent/input-budget.ts`），禁止字节数/字符数除以魔法数。
- 输出上限：`spec.budget.outputTokens` ?? 模型 `maxTokens`，每次请求前经 `clampMaxTokensToContext` 收进上下文窗口（强制 finish 轮用 `forcedOutputTokens` ?? `outputTokens`——收尾不需要长输出，可以设小）。
- **存根化**（`stubOldToolResults`）：`estimateMessagesTokens`（agent 的消息级估算：逐条消息展开文本段后用 `estimateTokens` 求和）超过 `model.contextWindow` 的 85% 时，缩短旧工具结果（保留最新 2 条）。只读白名单中的工具收到 `call again to re-read` 提示；非只读工具的短回执（256 字符以内）保留原文不存根，长结果保留一段摘录并提示不要为找回结果而重复调用——有副作用的工具结果不会变成“重新调用”提示（重跑有副作用的调用并不安全）。聊天会话提供 `recall_history` 查询原始记录，存根提示改为指向它，并在生成存根时发出 `compact` 事件。仍超阈值时的结构化压缩属于会话层职责，不在内核。
- 输出被 `length` 截断且没调 finish 工具：内核注入 steering 要求**缩小提交**（"Resubmit through `<finish>` in smaller parts (fewer or shorter items per call)"）继续；强制收尾阶段连续两次截断就结束，按到顶处理。
- **切块与 map-reduce**（调用方职责）：长输入不能依赖失败后二分。预览按段落边界切块（`segmentChapter`），卷 digest 做 map-reduce（`chunkDigestItems`）：预算由 `model.contextWindow - min(model.maxTokens, contextWindow / 2) - 1024 - 固定 prompt 开销` 推导，payload 用全仓统一的 tokenizer 实测切块——`preview/index.ts` 把 `usage/reservation.ts` 的 `estimateTokens`（经 `agent/input-budget.ts` 的逐段估算 `estimatedInputTokens`）作为 `countTokens` 传入 `segmentChapter`/`chunkDigestItems`，禁止字节数/字符数除以魔法数；每块产出 partial digest，partials 再压缩，仍超窗口时递归 reduce（最多 4 层）。每块/每层有自己的 `scope.key`（`preview-digest:<volume>:chunk:<depth>:<index>`、`...:reduce:<depth>`），所以 `run journal` 复用已完成块；digest 标 `cacheScope: 'key'`，不同卷/层不共享缓存会话。

## 5. 预算与结果语义

### 5.1 RunResult

```ts
type RunResult<O> =
  | { status: 'ok';             value: O; runId: string }
  | { status: 'partial';        value: O; unresolved: Issue[]; runId: string }
  | { status: 'policy_blocked'; at: PolicyLocation; runId: string }
  | { status: 'escalated';      reason: string; runId: string }
```

- **`ok`**：finish 提交且 verify 全部收下（或没有 verify），`unresolved` 为空。
- **`partial`**：两种路径——(a) finish 工具提交成功但过程中有退回项未补齐（`unresolved` 非空）；(b) 没完成收尾，但已有收下或可用的非空内容，且 `onExhausted: 'finalize'`。`value` 是多次提交的合并结果，`unresolved`（`{pointer, reason}[]`）列出缺口。调用方决定接受、标“需要处理”（`needs_attention`）还是重跑。**轮次预算耗尽绝不抛异常**（显式 `RunBudget` 用量超顶不同——那是调用方的硬停止，按 §7.3 抛出，见下）。
- **`policy_blocked`**：内容审核拦截（`rawStopReason === 'sensitive'` 或错误信息匹配 moderation 模式）。`at` 带位置（stage + chapterId/sceneId/assetId，从 scope 推导），调用方按位置降敏重写——只重写那一个场景或那一张素材，不重跑整章。不重试。
- **`escalated`**：到顶也拿不出可用结果。`reason` 说明原因（"output never passed verification after N submissions" 或 "turn budget exhausted before any `<finish>` submission"）。

四种状态都带 `runId`，可以在 `agent_run`/`agent_event` 里查完整 trace。合并规则：多次 finish 收下的 `accepted` 按"数组拼接、对象递归合并（同名键数组合并、其余后者覆盖）"合成最终 `value`——`O` 的顶层形状设计要顺应这个规则（例如预览每个实体数组天然拼接）。

### 5.2 轮次预算的推进

`budget = { turns, softAt, outputTokens?, forcedOutputTokens? }`：

- 计数单位是 **provider 请求轮**（每次 assistant 响应一轮，错误轮不计数）；
- `providerTurns ≥ softAt` 且还没调 finish：注入 steering `<system-reminder>剩余 N 轮，开始收尾：尽快通过 <finish> 提交已完成的结果。</system-reminder>`，并落 `budget` 事件；
- `providerTurns ≥ turns`（forced 状态）：保持工具表不变（不删减工具定义，避免破坏提示词缓存），由 `beforeToolCall` 拦截所有非 finish 工具调用，并在请求中带上 provider 原生 `toolChoice` 强制调用 finish 工具（anthropic `{type:'tool',name}`、openai-completions `{type:'function',function:{name}}`、openai-responses `{type:'function',name}`、google `{mode:'ANY',allowedFunctionNames:[…]}` 等，内核按 api 适配）；强制阶段最多允许 2 轮（`forcedTurns >= 2` 结束）。
- 纯文本回复（没调任何工具也没工具结果）：steering 要求通过 finish 提交（"Plain text replies are not accepted as output."），最多提醒 2 次，计入预算；
- 预算到顶**不抛异常**，按 §5.1 的 partial/escalated 规则收尾。

### 5.3 用量预算（RunBudget）

生产环境**不设预算**：内核和传输层默认不估算、不自动停止。预算只以显式参数存在——`packages/creator/src/usage/spend.ts` 的 `RunBudget` 类型（`{ tokens, images, softFraction?, … }`），由评测 harness 与测试传入；`packages/creator/src` 里没有 `NL_RUN_*` 环境变量读取。预算超顶时传输层以 `SpendBudgetError` 拒绝请求；内核把它分类为 budget 失败：`run journal` 落 `interrupted` 并**原样重抛 `SpendBudgetError`**——显式预算是调用方强加的硬停止，run 不可能在不花调用方不愿付的钱的前提下产出更多内容，所以拒绝本身浮上水面，而不是交 `partial` 或 `escalated`（见 §7.3）。图片预算与 `trimStagingToBudget` 之类的裁剪只在显式预算存在时触发。

### 5.4 并发

`pool(limit)` 是有界并发池：

```ts
import { pool } from '../agent/index.js'

const lanes = pool(6)   // 文本并发默认 6，取自配置 production.textConcurrency
await Promise.all(chapters.map((ch) => lanes.run(async () => {
  const result = await runStructured(spec, inputFor(ch), ctx)
  // …
})))
await lanes.idle()      // 也可等全部排空
```

`run` 按提交顺序占槽执行，`active`/`pending` 可查深度。每个可并行单元（章、场景、实体、候选图）各自一个 run：单块失败不丢已完成块，journal 按块复用。**同一个 `ctx` 可以跨并发 run 共享**（model/stream/db 都不可变）；journal 行按 runId 互不干扰。

## 6. verify：逐项收下与退回

`verify` 是 `AgentSpec` 上唯一的领域校验钩子：

```ts
verify?: (output: O, input: I) => {
  accepted: O                       // 收下的部分组成的输出
  rejected: { item, pointer, reason }[]   // 逐条退回
}
```

语义（与内核的交互流程）：

1. finish 调用先过 pi-schema 校验（`coerce: true`）：类型不对的直接拦截，错误逐行 `pointer: message` 回传，**不到 verify**；
2. 过了 schema 才进 `verify`。**逐项判定，绝不整批拒收**：审稿 20 条 issue 里 3 条引文造假——17 条收下进 `accepted`，3 条列进 `rejected`；
3. `accepted` 入累积；`rejected` 以一条 isError 工具结果回传给模型："accepted the passing items only; these items were rejected. Resubmit corrected versions of the rejected items: `- pointer: reason` …"，run 继续，模型可以修正后再次 finish；
4. `rejected` 为空 → run 立即终止（`terminate`），finish 成功；
5. `verify` 抛异常不会炸掉 run：按"整批退回、reason 带 verify error 信息"处理——但还是别把 verify 写会抛，它是纯函数契约。

收下的项跨多次 finish 尝试**累积**——模型可以分批提交（例如逐场提交），每次只交一部分；这也给 `partial` 提供了"已有内容"。

常见校验（参考 `preview/index.ts`）：证据段落 ID 存在且属于当前输入、引文是原文子串（NFKC + 空白/引号归一后匹配，不中再做编辑距离模糊匹配）、引用的角色/条目 ID 存在、段落覆盖恰好一次且有序。`verify` 必须是纯函数：不许调模型、不许有副作用。需要模型的判断属于另一个 run。

## 7. `run journal`：断点续跑与复用

### 7.1 表结构

`agent_run`/`agent_event` 两表由 `project/database.ts` 迁移创建（迁移版本 3）：

- `agent_run(run_id, parent_run_id, workflow_id, reused_from_run_id, work_id, stage, scope_key, chapter_id, scene_id, asset_id, prompt_id, prompt_version, role, model, api, input_hash, status, result_json, unresolved_json, usage_json, reason, started_at, ended_at)`，`status ∈ running/ok/partial/escalated/interrupted`；
- `agent_event(run_id, seq, kind, payload_json, at)`：`kind ∈ request/model_attempt/cache/tool_call/tool_result/verify/budget/retry/compact/error`——每轮请求摘要（含 input/output/cacheRead/cacheWrite）、传输层逐次尝试（`model_attempt`）、journal 命中与否（`cache`）、工具调用与结果摘要、verify 判定、预算提醒、重试、存根化。`ctx.events` 回调实时收到同样的事件（用于 UI 进度）。

### 7.2 复用规则

```
inputHash = stableInputHash(prompt, model, input, contract)
           = sha256(canonicalJSON({ prompt: {id, version}, model: model.id, api: model.api, endpoint, input, contract }))
contract = contractFingerprint(spec.output, spec.verifierVersion)
          = sha256(canonicalJSON({ schema: <finish 输出 schema 的 canonical JSON>, verifier: verifierVersion }))
```

输出契约指纹进输入哈希：schema 或 verifier 语义变化都会让旧 run 的哈希不再命中。`verify`/`verifyReadEvidence` 函数无法序列化——`verifierVersion` 是 spec 的必填字符串，显式声明 verifier 语义版本，改 verifier 就升它（与 prompt.version 同一约定）：verifier 语义每次变化都要递增它。命中后内核仍然用**当前**编译的 schema parse 校验存储结果（shape 漂移=未命中），并对每个命中重跑 `verifyReadEvidence`（其判定是全量的：引用必须有 run 实际见过的证据支撑）。`verify` 不在命中路径上重跑——它是逐项提交管线而非全量输出谓词（verify 可以变换 accepted，例如 review 管线把已应用的 edits 替换为 patched 场景文本），对存储输出无法重放原始判定。校验失败=未命中；verifier 抛出的异常照常传播，复用检查失败即 run 失败。

canonical JSON：对象键排序、undefined 丢弃——结构相等的输入哈希相等。

- `endpoint` 为实际模型 URL 的规范化 origin + path，不含用户信息、查询参数或片段；只写入哈希，不另存 URL。缺少端点身份的旧记录不会命中。供应商 prompt cache 的会话 ID 不受影响。
- run 开始前先查：同 `work_id` + `scope.key` + `input_hash` 且 `status IN ('ok','partial')` 的 run 存在 → **直接复用结果，一次模型调用都不发**（partial 连同 unresolved 一起返回）。这就是断点续跑。
- 输入任何变化（改了原文、换了模型、升了提示词版本）→ 哈希变化，自然失效重跑。
- 同 key 存在 `running` 行（上次进程死在中途）→ 新 run 插入时在同一事务里把旧的标成 `interrupted`，**从头重跑**——工具只读 + finish 无副作用，重跑安全。
- `policy_blocked`、用户取消、重试耗尽的模型错误都把 run 落成 `interrupted`：瞬时失败**绝不**作为终态留在 `run journal` 里毒化复用。`run journal` 仅对 `status IN ('ok','partial')` 复用，`escalated` 与 `interrupted` 均不复用。
- 命中复用前后都会检查取消与端到端时限：命中期间被取消或超时的 run 不返回缓存结果，按 `cancelled`/`timed_out` 中断。
- 复用需要 `ctx.db` 且 `scope.workId`；不传 db 每次都真跑（连通性探针等场景）。
- `parent_run_id` 留给需要表达派生关系的调用方（例如子 Agent）。

旧的各类断点文件（章级续写 checkpoint、review/staging/drawing checkpoint、pending-review 侧车文件、synthesis packetFormat 状态）已全部删除：各阶段不要自造断点。把一个 run 定义成正确的粒度（一章一块、一场、一实体），journal 就是续跑。

### 7.3 错误分类

| 类 | 内核行为 |
|---|---|
| Transport（网络、429、5xx、`Retry-After`） | pi-ai `maxRetries`（传输层默认 2）先扛；仍未成功的可重试错误由重试 owner 整轮重发——默认 owner 是传输层（`createTextStream` 内部重发，最多 2 次，受共享重试预算约束）；owner 指定为内核时，内核对未经 `createTextStream` 标记、还没执行过任何 finish 提交的错误整轮重发（重建 Agent、同一份 input），最多 `maxRetries` 次，落 `retry` 事件 |
| 流中断/模型错误重试耗尽 | 抛 `AgentRunError`（kind `'model_error'`），`run journal` 落 `interrupted`；调用方可整体重跑这个单元，已完成的其他单元靠 `run journal` 复用 |
| OutputInvalid（schema 校验失败）/ VerifyFailed | 循环内以工具错误反馈，计入轮次预算，不升级为 `escalated` |
| 输出截断（`length` 且未调 finish 工具） | steering 要求缩小提交继续；强制阶段连续两次截断按到顶处理 |
| PolicyBlocked（moderation） | 返回 `policy_blocked` + 位置，不重试，`run journal` 落 `interrupted` |
| 轮次预算到顶 | `partial` 或 `escalated`，不抛异常 |
| 用量预算超顶（`SpendBudgetError`，仅显式 RunBudget 下存在） | `run journal` 落 `interrupted`，原样重抛 `SpendBudgetError`（调用方的硬停止，不产出 partial/escalated） |
| 端到端超时（policy `deadlineMs`） | 抛 `AgentRunError`（kind `'timed_out'`），不进任何重试，`run journal` 落 `interrupted`；journal 复用命中在返回前也会重新检查取消与时限 |
| 用户取消（`ctx.signal`） | 抛 `AgentRunError`（kind `'cancelled'`），不进任何重试，`run journal` 落 `interrupted` |

调用方对 `AgentRunError` 的态度：kind `cancelled` 就不重试（用户不想跑了）；kind `timed_out` 说明端到端时限已到，重跑前要先解决超时原因；kind `model_error` 可以整体重跑这个单元——`run journal` 保证重跑幂等（同输入复用、中断行被取代）。错误实例还带 `retriesUsed` 与 `retryOwner`：重试次数有一份端到端共享预算（`RunExecution`，默认上限 2），传输层、内核与调度器各自记账，嵌套调用不叠加翻倍；未显式指定归属时传输层负责整轮重发，内核只在自身被指定为 owner 时才做整轮重发。参考 `preview/index.ts` 的处理：`policy_blocked` 与 `escalated` 按阶段语义上抛为带位置的错误，`ok`/`partial` 直接用 `result.value`。

### 7.4 聊天会话的失败载荷

聊天会话（`chat.main`）把同一份分类带到创作者面前：一轮回复失败时，会话消息落 `status: 'failed'` 并带 `error: { code, message, detail? }`——`code` 是模型错误分类（授权、额度、上下文超限、moderation、网络等）；`message` 是面向创作者的本地化句子（后端抛出物里中文或显式 `localized` 标记的 `message` 直接采用，否则退回通用的「回复失败」，面板按 `code` 本地化的病因句才是正文）；`detail` 保留 provider / 配置的原始文本（对象字面量错误取其 `message` 字段而非 `String(error)`，绝不落 `[object Object]`），只进界面折叠的“详细信息”。取消与中断（崩溃恢复出的占位）不带 `error`。面板按 `code` 决定行动线：配置类原因给模型设置入口，其余给“重试”（重发父级用户消息成新分支）。工作流类确认卡（重做章节 / 重新综合）的生命周期经 `chat.job` 事件与 `chat.jobs` / `chat.abortJob` 命令暴露：`stopped` 是持久标记，晚到的 watcher 结局不再覆盖它，也不再注入会话。

## 8. 接入清单（新阶段 checklist）

1. 写提示词 `packages/creator/src/prompts/<id>.md`：frontmatter 齐 `id/version/role/inputs`，跑 `node scripts/gen-prompts.mjs` 重新生成 `prompts/index.ts`；
2. 用 pi-schema 写输出 schema，`Static` 取类型，顶层形状顺应合并规则（数组拼接、对象递归合并）；
3. 写只读工具（如需调查）：参数只收 ID、输出紧凑可翻页、报错可执行、可重入；
4. 组 `AgentSpec`：`system`/`context`/`task` 只依赖 input，内容由稳到变；
5. 定 `scope.key` 粒度：一个 key = 一个可独立重跑/复用的单元，带上 `workId` 与位置字段；
6. 写 `verify`（如有确定性校验），逐项收下退回，纯函数；
7. 定预算：`turns`/`softAt` 用测试书校准（结构化输出一般 `{turns: 2, softAt: 1}`，工具循环 6–8 轮），想好 `onExhausted`；
8. 按 §2.1 组 `AgentContext`（`buildTextModel` + `createTextStream` + `usagePhase` + `db` + 贯通 `sessionId`），用 `pool(production.textConcurrency)` 并发跑单元，每个单元一个 run；
9. 调用方处理四种 `RunResult`：`ok`/`partial` 往下走（`partial` 按 `unresolved` 决定是否标“需要处理”（`needs_attention`）），`policy_blocked` 按位置降敏重写，`escalated` 标“需要处理”（`needs_attention`）；`AgentRunError` 按 kind 决定重跑或放弃。
