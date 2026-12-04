# 系统架构

说明 Novelive 桌面应用的架构边界、进程通信、模块依赖、开发模式与技术选型。

## 运行形态与通信

- **桌面宿主**：Novelive 是基于 Electron 的桌面应用，支持 Windows、macOS、Linux。正式版只提供 Electron 桌面应用，不做网页播放器。
- **IPC 与自定义资源协议**：界面与后台之间通过 IPC 传递命令和事件；图片等资源通过自定义协议直接从 `.novelive` 作品包或工程文件夹读取。**不起本地 HTTP 服务。**
- **模型接入与凭据**：文本模型通过 Agent 底座 pi（`@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`）接入，pi 作为库直接嵌在创作端进程里；会话存储、上下文维护、子 Agent 和按角色选模型由我们在 pi 之上实现。图片模型只接 OpenAI 兼容的图片接口，支持自定义地址，用 `openai` 官方 SDK 调用。API Key 用信封加密存在应用的配置文件里，方便备份和迁移：主进程持有一个随机 32 字节数据密钥，用 Electron `safeStorage` 加密后存进用户数据目录（`secrets.key`），密钥文件不存在（ENOENT）时首次生成；已存在的密钥 blob 无法解密或长度非法时同样重新生成（旧密文走 decrypt_failed 路径），其余读取错误直接传播、绝不覆盖原密钥；创作端 utility process 启动时经 `parentPort` 收到数据密钥（不走环境变量、命令行或明文文件），配置存取用它做 AES-256-GCM（密文带 `v2:` 前缀），数据密钥只存在于内存。旧格式（程序内硬编码密钥）只在 `config/legacy-secrets.ts` 中用于一次性迁移：首次加载即解开并用新密钥重新加密、原子写回，配置备份同样重写，之后不再存在旧密文。系统钥匙串不可用（Linux `basic_text`）时照常工作，但此时密钥仅被混淆，设置页"模型/供应商"区域明确提示（配置快照的 `secretStorage.protected`）；数据密钥解不开时走现有 `decrypt_failed` 路径，界面提示重新填写 Key，不崩溃、不静默丢配置。界面不持有明文 Key：配置查询返回掩码哨兵，发回哨兵或空串时保留旧值。
  - **传输层**（`packages/creator/src/models/text`）：所有文本请求经 `createTextStream` 收口。模型能力取 pi-ai 内置 catalog——上下文窗口、输出上限、推理支持、`thinkingLevelMap` 与完整 `compat`（strict 模式、prompt cache key、思考格式、`maxTokens` 字段名）按配置的 wire format 继承，自定义与中转端点不因 provider 不匹配丢失能力；推理能力只来自 catalog，不做硬编码名单。供应商模型的 `vision` 标志从配置层贯通到解析后的连接，`visual` / `reviewer-visual` / `illustration-screening` 角色在配置解析时校验 `vision`，不支持图片的连接在配置层直接报错，请求时不强行伪造模态；对话若带图而连接不支持，则走“此连接看不到图”文本路径。
  - **缓存默认开启**：`cacheRetention` 默认 `'short'`（pi-ai 默认），全书稳定块所在 run（`writing.scene-write`、`writing.chapter-plan`、`synthesis.entity-card`、`import.screening`、`chat.main`）传 `'long'`（连接 `compat` 不支持长缓存保留时由 `createTextStream` 自动降级为 `'short'`）；每个 run 传稳定 `sessionId`（`workId:promptId:scopeKey`），anthropic 走 `cache_control` 断点与 message threads，openai 系走 `prompt_cache_key`。唯一例外是连通性探针（32 token，无可复用前缀）。
  - **Token 与输出长度**：输入估算全仓统一用 `usage/reservation.ts` 的 `estimateTokens`（js-tiktoken，o200k/cl100k 取大 +15% 余量，逐段实测），溢出判定用 `isContextOverflow`；输出上限取 catalog/连接 `maxOutputTokens`，由 pi-ai `clampMaxTokensToContext` 收入上下文窗口。不再用字节数、字符数或窗口魔法除数充当 token 估算。
  - **重试**：重试次数有一份端到端共享预算（`RunExecution`，默认上限 2），传输层、内核与调度器各自记账、嵌套不叠加，归属由 retry owner 决定（默认传输层；制作任务的阶段重试归调度器）。header 阶段的传输重试交给 pi-ai（`maxRetries` 默认 2，尊重 `Retry-After`）；流中断、空闲看门狗（90 秒无事件）与空响应在本轮无副作用（未向调用方流出任何事件）时整轮重发，默认最多 2 次。推理模型只输出思考未输出答案时，在输出上限内加倍 `maxTokens` 重试一次。瞬时失败不写进 `run journal` 作为终态。审核拦截按 `moderation` 错误码上抛给调用方处理，不与普通重试混用。
  - **图片传输**：图片 SDK 用 `maxRetries: 2` 与 90 秒超时（带显式 `RunBudget` 计量时外层 SDK 超时放宽至 600 秒以覆盖准入排队，单次底层请求仍受 90 秒超时约束）；图片下载按错误类别重试（连接失败、超时、429、5xx 最多 3 次，其余状态为终态），与是否计量无关。
  - **并发**：文本并发上限由设置「高级」里的 `production.textConcurrency` 配置（默认 6），图片并发沿用图片模型连接的 `concurrency` 配置。
- **工程数据**：每个创作工程是一个独立文件夹，新建作品时由创作者选择位置（默认在 `文档/Novelive` 下），里面保存解包后的作品及创作专用数据（原文、任务记录、候选图、对话记录、用量记录）。作品内容是普通文件；任务状态、用量记录和对话记录存在工程里的一个 SQLite 数据库文件中，用 `node:sqlite` 在创作端 utility process 里读写（在 Electron 45.4.1 的 utility process 中 WAL 正常）。
- **Schema**：数据格式统一用 `@earendil-works/pi-schema`（pi-schema）定义，同一份定义用于加载作品包时的检查、代码类型和交给模型的输出格式与工具参数。剧本例外：剧本用文本剧本语言写，pi-schema 定义它解析后的结构（见[作品格式与工程](./work-format.md)）。

## 五块模块与依赖方向

系统按职责分为五块，保持播放器侧与创作侧解耦：

1. **作品格式与编译器**：定义单一语义化作品格式与读写能力，并在加载时将剧本现场编译为可执行演出数据。
2. **播放器**：负责播放推进、存档、回滚、已读与目录控制，**不依赖创作端**。不配置模型时也可独立导入 `.novelive` 作品包游玩。
3. **创作端**：负责原文导入、全书预览、按卷综合、改编与规则、Novelive Agent 编排、调度队列与出图队列、模型调用与导出。
4. **界面**：承载引导页、书库、导入向导、制作面板、对话面板、编辑器、播放器界面、设置与用量统计。
5. **Electron 宿主**：提供 Electron 桌面应用外壳，负责桌面窗口、托盘、系统通知、IPC 与自定义资源协议。

## 进程划分

- **创作端**单独运行在一个后台进程（Electron utility process）里。创作端卡住或崩溃时，窗口和托盘照常可用，创作端可以重新拉起。
- **放大与降噪**由一个放大程序（ncnn-vulkan 可执行文件 `upscayl-bin`，不依赖 CUDA，三平台都有预编译版）负责，由创作端启动；输入输出走临时文件，进度和结果通过标准输入输出传，不开网络端口。后处理默认“放大降噪”（用所选放大模型跑一遍），可选“双重放大降噪”（跑一遍、缩回原尺寸、再跑一遍）或关闭；放大模型三档：动漫（默认）/ 快速 / 保留细节（见[视觉管线](./visuals.md)）。背景和 CG 默认处理到 2560×1440（2K），作品设置可选 4K；立绘处理到宽约 2048 像素（见[视觉管线](./visuals.md)），差分和它的基准图用同一个放大模型和后处理档；透明立绘带透明通道整图送进模型，不拆通道。后处理关闭时不启动放大程序，由创作端用 sharp（Lanczos）缩放到目标尺寸、不降噪。
- **其他图片处理**（缩放、转 WebP（有损或无损）、缩略图、技术检查，以及后处理关闭时的目标尺寸缩放）在创作端进程里用 sharp 完成。

## 代码组织

用 pnpm workspaces，一块一个包。依赖方向由各包的 `package.json` 约束，不另写架构检查脚本。

| 目录 | 内容 | 可以依赖 |
| --- | --- | --- |
| `packages/format` | 作品格式与编译器：pi-schema 结构、剧本解析、作品包读写 | 无 |
| `packages/player` | 播放器 | `format` |
| `packages/creator` | 创作端 | `format` |
| `packages/ui` | 界面：页面、控件库、Tokens | `player`；`creator` 只能引用 `@novelive/creator/contract` 里的命令和事件类型 |
| `apps/desktop` | Electron 宿主：主进程、预加载、托盘、通知、自定义协议 | `ui`、`creator` |
| `bin/upscale/` | 放大程序：ncnn-vulkan 可执行文件和模型权重 | 无 |

## 技术选型

| 层 | 选型 |
| --- | --- |
| 运行时 | Electron 稳定版（当前 45.x，内置 Node 24）；全部 ESM；TypeScript 严格模式；开发机 Node 24 |
| 构建与打包 | electron-vite 构建主进程、预加载、界面和创作端入口（创作端入口 = main build 的第二个 rollup input，electron-vite 6 没有 `utility` 配置段）；electron-builder 打安装包，放大程序作为附带资源放进去 |
| 包管理 | pnpm |
| 界面 | React 19；React Router（hash 路由）；组件用 `useState` 加 `useEffect` 持有状态，在 effect 里用预加载暴露的 `window.novelive.on` 订阅创作端事件、返回退订函数（如 `AppShell` 与 `useProductionQueue`），不引全局状态库 |
| 样式 | CSS Modules 加 `tokens.css`；Stylelint 检查硬编码颜色（`tokens.css` 与播放器舞台除外） |
| 国际化 | i18next + react-i18next，简体中文为源语言，文案按页面分命名空间；开发期只写简体中文，M5 发布前用模型翻译成繁体中文、英文、日文，再人工抽查 |
| 字体 | fontsource 本地打包，离线可用 |
| Schema | `@earendil-works/pi-schema` |
| 数据库 | `node:sqlite`（Node 24 内置，在 utility process 中可用） |
| 图片处理 | sharp（libvips LGPL-3.0 动态加载，进 THIRD_PARTY_NOTICES；Electron/Linux 下解码会崩，见下「打包注意」）；图片模型用 `openai` 官方 SDK（多参考图编辑、透明底、生成预览流、识别审核拒绝） |
| 对话界面 | `assistant-ui`（无样式组件，接自己的数据源）加 `streamdown`（流式 Markdown） |
| 作品包与压缩包 | `.novelive` 作品包用 yauzl 读、yazl 写，按条目流式读取；EPUB / DOCX 导入用 `@zip.js/zip.js` 按条目流式读取 |
| 播放器舞台 | PixiJS 8，代码直接控制舞台（不用 `@pixi/react`）；对白等文本用 DOM 覆盖层显示 |
| 剧本编辑器 | CodeMirror 6 |
| 剧本解析 | `format` 里手写解析器 |
| 测试 | Vitest；Playwright 的 Electron 支持做少量冒烟用例；`registerFauxProvider` 假模型与 fetch 注入按录制文件回放流式响应和错误 |
| Lint 与格式化 | Biome；类型检查用 `tsc --noEmit` |
| CI | GitHub Actions，Linux 上跑类型检查、lint、单元测试；三平台打包到 M5 再加（M3 先在 Linux 上手动试打一次安装包） |
| 应用更新 | electron-updater 从显式配置的测试源检查（M5 默认不联网）；Windows NSIS 和 Linux AppImage 自动下载，用户确认后重启安装；未签名 macOS 包和 Linux deb 只提示手动下载 |

**进程通信细节**

- 主进程建好 MessagePort 通道后，把两端分别交给界面和创作端，之后消息直连，不经主进程转发。fork 创作端时主进程注入单调递增的 generation，命令和事件帧都带上，重连后界面丢弃 generation 不匹配的帧。
- 预加载脚本用 `contextBridge` 只暴露一个有类型的 `window.novelive`，界面拿不到 Node 能力。
- 消息分两类：命令（请求和响应）和事件（创作端主动推送），都用 pi-schema 定义，开发模式下在边界上校验。事件用统一 envelope `{seq, scope, scopeId, at, event}`，seq 由创作端运行时统一分配、单调递增；scope 词表最小集 `app`/`work`（M0 先用 `app`）。创作端在内存里按条数（256 条）与字节数（1MB）上限保留最近的事件供回放，`events.list` 命令让界面断线后补漏，响应为 `{events[], gap, snapshot?}`；缓冲溢出时返回 `gap` 加最新快照（`app` scope 快照含 `{ready, generation}`）。
- `production.snapshot` 事件的重复性契约：`production.get` 每次读取都把按活的库状态现算的快照重发为同名事件——会话内的 emit 只覆盖会话自己写入的变迁，而 `project.db` 是 WAL 共享状态（恢复、整包导入、跨连接的种子写入都经过它），读取是系统唯一必然重新观察全量状态的时机。事件消费者因此必须容忍重复/相同的快照（按内容行动、幂等更新），绝不能在收到 `production.snapshot` 时再调 `production.get` 回读（会形成读取→事件→读取的风暴）；缺失数据的消费者应直接以事件载荷为准。
- `config.changed` 是 app 域的「重读 `config.preflight`」信号：`config.update`/`config.reset` 落盘并刷新设置后广播，订阅者（如模型预检横幅）收到后重新拉取预检表，而不是在事件载荷里携带配置内容。
- 运行记录不只靠内存事件缓冲：`agent/workflows.ts`（支撑 `agentTrace.workflows` / `agentTrace.workflow` / `agentTrace.item`）直接从持久化在工程 `project.db` 里的 `agent_run` run journal 结合 `preparation_state` 与 `asset` 投影出工作流执行序列（准备制作、各章每次制作、Agent 对话与单图重绘），其中章节出图按该次章节制作的时间窗口归并入对应尝试；由于整套投影基于数据库重建，创作端或应用重启后记录照常可读。每轮出图与候选的渲染结果另外压缩为缩略图存放在应用缓存 `<cache>/trace/` 下，并在 `project.db` 的 `trace_image` 表登记映射，供运行记录回看往轮候选。
- 创作端给对话面板推送时，载荷是投影后的整条 assistant 消息快照加 headId（每次流式更新推一帧）；界面不自攒 delta，断线重放就是重放最近的快照帧。
- 主进程注册 `novelive://` 协议，读取应用缓存目录（M0 起）、工程文件夹（M1a 起）和作品包（M5 起）里的资源。
- 创作端基础设施失败（进程退出、端口握手失败）连续 3 次后不再自动拉起，转崩溃横幅加手动重启；业务命令的错误不计入。制作长跑期间宿主按“有活跃 run”启停 `powerSaveBlocker` 防系统休眠，退出时清理；活跃 run 包括制作队列与逐卷准备在册的任务，也包括对话 / Agent 工作流的在跑回合与在跟踪的工作流作业——创作端按会话上报忙碌计数，宿主取两类的并集。系统通知的标题和正文在主进程侧校验类型与长度并剥掉 HTML——通知文本来自模型输出；标题=事件，正文=作品名+章/阶段，正文长度上限 1000 字符。
- **桌面壳行为**：主窗口尺寸 / 位置 / 最大化状态防抖持久化到 `window-state.json`（关闭时再补写一次最终位置），启动时对当前显示器校验——整个窗口落在屏幕外则丢弃位置只恢复尺寸；尺寸本身也不会超过所落在的显示器，损坏的超大值被钳回屏幕内。界面语言除了 config 还在用户数据目录镜像一份 `locale` 文件（临时文件 + rename 原子写入，主进程模块加载时同步读入，早于任何托盘菜单或对话框建立），保证原生对话框语言与界面一致。缓存目录（`cache/`）内容寻址写入但本身不收缩：创作端每次启动做一次 LRU 清扫（`packages/creator/src/cache-sweep.ts`，默认上限 512MB / 30 天；新旧按 `max(mtime, atime)` 判定——缓存条目只写一次但每次经资源协议被展示都会刷新 atime，仍在显示的素材不会被龄期淘汰；编辑器 / 对话 / 制作会话的打开都等待清扫完成，预算超时或失败只降级不阻塞）。`cache/chat/` 是对话附件——用户数据的唯一副本、由 project.db 引用、随 `chat.delete` 显式删除——整棵子树不在清扫范围内。双击作品包的投递是状态驱动的：文件在 `takeOpenFile` 消费前一直在收集里，界面在非书库路由挂载 / 切回时主动拉取待办状态（`novelive:has-open-package`），在窗口加载或 React 挂载之前到达的打开不会落空，提示 Toast 最多只有一个。
- **卡死检测**：创作端就绪后每 2 秒向主进程上报一次心跳；主进程看门狗连续 30 秒收不到心跳，说明进程活着但事件循环已经卡死（死锁、同步死循环、被 SIGSTOP），按崩溃路径杀掉并自动拉起，同时界面收到“创作端响应异常缓慢”提示。卡死发生在就绪之后，不计入启动熔断的 3 次失败。心跳与命令处理共用创作端的事件循环，因此任何同步区段都不得连续阻塞远超几秒（不变量写在 `packages/creator/src/contract/slow.ts`），30 秒的静默容忍保证健康的慢（首次打开的 sqlite 迁移、候选图复制）不会误报。排空（drain）期间心跳继续——排空是活的工作，沉默才是卡死；排空完成后创作端发出生命周期最后一帧 `{type:'drained'}`（与启动的 `ready` 对称），进程宿主仍靠 exit 事件观察死亡，进程内嵌入方（测试、评估驱动）靠这一帧判断排空完成。与此并行，预加载（与开发桥）对只读本地状态的快读命令——`library.list`、`config.get`、`production.get`、`bible.get`、`usage.list` 等，白名单唯一维护在 `packages/creator/src/contract/slow.ts`——挂 15 秒软超时：超时后该次调用按 `creator_slow` 失败，界面挂出“创作端响应异常缓慢”横幅并给出“重新启动创作端”动作；生成、导入、模型探测等本来就慢的命令永远没有超时。
- 浏览器开发模式下由一个开发脚本把同一套命令和事件通过 WebSocket 暴露给界面，不进正式包。

界面和播放器统一用 lucide 图标，按需打包。

**打包注意**

- Electron 版本在 `package.json` 里写死（不带 `^`）；pnpm 用 `node-linker=hoisted` + `shamefully-hoist`，`onlyBuiltDependencies` 列 electron、esbuild、sharp。pnpm ≥12 时 `onlyBuiltDependencies` 和 `overrides` 写在 `pnpm-workspace.yaml` 里（`package.json` 的 `pnpm` 字段被忽略）。
- `sandbox:false` + `contextIsolation:true`：`sandbox:true` 下 preload 不能是 ESM（报 `Cannot use import statement`）；隔离靠 contextBridge 只暴露 `window.novelive`。
- `asarUnpack` 必须同时覆盖 `**/*.node` 和 `**/*.so*`（libvips-cpp.so 留在 asar 里 dlopen 失败），sharp 相关目录一并 unpack。
- sharp 在 Electron 的 Linux 版里一解码就崩（Electron#46323，glib 符号冲突，上游未修）：Linux 版用仓库里的补丁脚本（`tools/patch-sharp.mjs`）自己打——链接层隐藏 libvips 内嵌 glib 符号并强制加载同目录 `.so`；脚本是幂等的，已打过补丁就跳过，需要 patchelf 和 objcopy。sharp 每次升级重新打，跟踪 Electron#46323，上游修好后换回官方 sharp；其他平台用官方 sharp。CI 的 Linux 冒烟测试要实际启动 Electron 解码一张图，守住补丁和 sharp 升级。
- 打包产物自带 Electron `LICENSE` 和 `LICENSES.chromium.html`（含 FFmpeg LGPL-2.1 等组件通知），不删；`THIRD_PARTY_NOTICES` 由构建脚本生成。从上游拷贝或改写的文件，文件头保留版权行和原许可并指向 `THIRD_PARTY_NOTICES`。

**本地交付与更新复验**

- 在对应系统上运行 `pnpm --filter @novelive/desktop run package:linux`（x64 AppImage）、`package:windows`（x64 NSIS）或 `package:macos`（原生架构 DMG + ZIP）。打包命令打印 `apps/desktop/dist/` 下的交付目录，包含安装包、更新元数据、`BUILD.txt` 与 `SHA256SUMS`。GitHub Actions 的 **Native packages** 可手动构建三平台并保留同样的产物；不签名、不公证。
- 更新源：`apps/desktop/package.json` 的 `updateRepository`（`owner/repo`）是唯一配置。填了之后，打包出的应用从该仓库最新 Release 读取更新（`https://github.com/<owner/repo>/releases/latest/download/`）；留空则不检查更新。启动时传入 `NL_UPDATE_URL`（HTTPS；仅回环地址允许 HTTP）可覆盖为自建的通用更新源，用于本地复验。
- 发版：把 `apps/desktop/package.json` 的 `version` 改成新版本，提交后推送同名 tag `v<version>`。**Release** 工作流在三平台原生构建，然后直接在 `updateRepository` 发布 Release，附安装包、`.blockmap` 与 `latest.yml`（Windows）、`latest-linux.yml`（Linux x64）、`latest-mac.yml`（macOS）。`updateRepository` 不是当前仓库时，要在仓库 Secrets 里配置有该仓库 contents 写权限的 `NL_RELEASE_TOKEN`。
- 已安装的应用在启动时和设置「关于」点击「检查更新」时检查。Windows/AppImage 下载完成后须用户确认；DMG/deb 不下载或安装，提示打开元数据中对应的手动包链接，缺少对应文件时打开更新源目录。M5 不产出 deb。
- 设置「关于」提供版本号、源码和许可证入口。打包保留 Electron 原始许可并附应用的 AGPL 全文和第三方许可清单（包括 libvips 源码指引、放大侧车与模型权重）。

**版本锁定**（2026-11-21 定稿）：

| 包 | 版本 |
| --- | --- |
| electron | 45.4.1（内置 Node 24.22.3，`node:sqlite` 不需要开关） |
| electron-vite | 6.0.0 |
| vite | 7.2.7 |
| @vitejs/plugin-react | 5.1.1 |
| typescript | 5.9.3 |
| react | 19.3.1 |
| pnpm | 12.21.0 |
| pi-ai / pi-agent-core / pi-schema | 1.6.0 |
| sharp | 0.35.5 |
| openai | 7.62.0 |
| vitest | 5.1.1 |
| playwright | 1.65.1 |
| biome | 2.6.8 |
| stylelint | 18.1.0 |

不上 vite 8 和 plugin-react 6：plugin-react 6 强制要求 vite 8，electron-vite 6 还没在 vite 8 上验证过；TypeScript 7 发布过新，暂不升级。


## 开发模式与开发顺序

- **浏览器开发模式**：开发时可以在普通浏览器里通过开发桥接调试界面；正式分发只包含 Electron 应用。
- **开发顺序**：采用**界面先行**路线，先做界面设计，再从骨架开始搭建带界面的完整流程，边使用边调整质量。里程碑见[Novelive 产品概述](./product.md)。

相关文档：[Novelive 产品概述](./product.md)、[作品格式与工程](./work-format.md)、[播放器](./player.md)、[视觉管线](./visuals.md)。
