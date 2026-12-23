# Changelog · 更新日志

Each new release lists changes in English first, then in Simplified Chinese. Entries follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

每个新版本先列出英文说明，再列出简体中文说明。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

## [0.3.5] - 2026-12-23

### English

#### Step into the story

- Works with published chapters now have **Enter the story**. Play a character from the book, or write your own, and choose the scene to start from. Works installed from a `.novelive` package can be entered too. This needs a text model.
- The original plays until it is your turn. Keep the original line, or say and do something else, and the rest of the cast responds. The story remembers where you are, who is present, what each person thinks of you, what you carry and what was agreed.
- Go back to any line and take another path. Every storyline is kept.
- Use **Paint this moment** to draw the current scene. If the story reaches a place or a person the book has no picture of, you can have them drawn on the spot in the style of your book.

#### Work with the crew by talking

- The producer can edit lines and story bible entries, confirm or return waiting cards, rename a character across the whole book, and restage a chapter without touching its lines.
- Ask for a rewrite and the chapter goes through review, staging and pictures before it replaces the old version, which stays playable until then.
- Ask for a different art style and you get a sample first. Once you agree, the whole book is redrawn chapter by chapter.
- Attach a picture and say "draw her like this": it now goes to the image model. You can also change one detail of a picture and keep the rest.
- New drawings and script changes appear in the conversation, next to what they replace. You can restore any earlier picture.

#### Pictures

- The crew looks at the book's own illustrations. Portraits use the matching artwork as reference, and color illustrations set the style.
- Characters stand at their own height. Expressions, entrances and backgrounds change with the line being spoken instead of one line late. For existing books, ask the producer to restage the chapters.
- Minor characters get a look of their own, and a returning passer-by keeps the same portrait.
- The art supervisor only returns clearly wrong images. If a character look or key visual uses up its retries, you can choose from every candidate.

#### Fewer interruptions

- **Continue production** picks up the approved script and draws only what is missing. It no longer rewrites chapters or asks you to check image requests with your provider.
- Dropped connections, rate limits and gateway errors are retried for longer before you are asked to do anything. Errors name the cause, such as a removed model or an exhausted account.
- Chapters with unnamed speakers, a missing picture or a gap in the source labels can now be published and played.
- The outline, key visual, character looks and first-chapter playtest are confirmed once.
- The next chapter is written while the current one is being drawn. Expressions and style samples are drawn several at a time.

#### Books, sequels and export

- A sequel added to a series starts with the characters, places, translated names, style and pictures of the earlier volumes.
- Books in another language get translated titles and names. Copyright pages, blurbs and afterwords are left out by default.
- Adaptation requirements now reach the whole crew, so characters, places and pictures follow them too.
- **Open project folder** puts existing projects back in the library.
- **Export & Share** can export character cards and a lorebook for SillyTavern. Exported packages now include the story bible, so readers can step into the story.
- Adding a provider takes two steps: enter the endpoint and key, then tick the models.

#### Fixes

- Changing positions in a scene could delete the whole scene.
- Writer presets lost their other settings after a style tweak, and the reviewer undid replacement rules.
- **Continue this work** failed if the producer had said something in the meantime.
- In a short window, the studio and crew could not be reached from the sidebar.

### 简体中文

#### 进入故事

- 有已发布章节的作品都多了**进入故事**。可以扮演书里的人物，也可以自己写一个，再挑从哪一场开始。导入的 `.novelive` 作品包也能进。需要配置文字模型。
- 先照原作播放，轮到你时可以照原句说，也可以说别的、做别的，其他人会跟着反应。故事记得你在哪、谁在场、每个人怎么看你、你带着什么、约定过什么。
- 可以回到任意一句另走一条，走过的故事线都会留着。
- 点**画下这一幕**，把眼前这一刻画下来。走到书里没画过的地方，或遇到没有立绘的人，也能按这本书的画风当场画出来。

#### 跟制作组说一句就办

- 制片可以直接改台词和设定，替你确认或退回等着的卡片，给角色全书改名，也能只重排一章的演出、不动台词。
- 让它重写一章，会接着审稿、排演出、配图，做好才换上；在那之前旧版照常可玩。
- 想换画风，会先画一张样张给你看，你认可后再整本重画，做好一章换一章。
- 附一张图说“照这张画她”，图会直接交给绘图模型。也可以只改图上的一处，其余不动。
- 新画的图和改过的台词会摆在对话里，和原来的对照着看。以前的图随时能换回来。

#### 画面

- 制作组会看原书插图：立绘拿对应的原画当参考，彩色插图用来定画风。
- 人物按各自的身高站立。表情、登场和背景跟着台词同时变，不再晚一句。已经做好的书，让制片重排各章演出即可。
- 配角有自己的长相，路人再出场时沿用同一张立绘。
- 美术监修只退回明显画错的图。角色造型或主视觉退满次数后，全部候选都交给你挑。

#### 少停下来

- **继续制作**会沿用审过的剧本，只补缺的图，不再整章重写，也不再要求你去服务商那里核对请求。
- 断线、限流和网关错误会多重试一阵，仍然不行才来问你。报错会写明原因，例如模型已下架、账号额度用完。
- 有路人开口、缺一张图或段号有断档的章节，现在都能发布和播放。
- 目录、主视觉、角色造型和首章试玩各确认一次即可。
- 上一章画图时就开始写下一章；表情和画风样本几张同时画。

#### 新书、续作与导出

- 加入系列的续作会带上前几卷的人物、地点、译名、画风和画面。
- 外文书会译好书名、章节名和人名。版权页、简介、后记默认不参与改编。
- 改编要求会告诉制作组每个人，人物、地点和画面都照着来。
- **打开工程文件夹**可以把已有工程放回书库。
- **导出与分享**可以导出 SillyTavern 用的角色卡和世界书。导出的作品包带上了设定集，拿到包的人也能进入故事。
- 接入供应商只要两步：填地址和密钥，再勾选模型。

#### 修复

- 只调整一场戏的站位，却可能把整场戏删掉。
- 改一句文风会丢掉编剧预设里的其他设置，审稿会把替换规则换好的词改回去。
- 中断后制片又说过话时，**继续这次工作**会失败。
- 窗口较矮时，侧边栏里点不到制作台和制作组。

## [0.3.4] - 2026-12-18

### English

#### See every result and decide yourself

- Every drawing stays as a candidate. Images that fail the technical check or get sent back by the art supervisor are kept and labeled with the reason. You can open them full size, adopt one anyway, redraw with your own notes, or discard just that image. Previously adopted images stay in the list, so you can switch back to an earlier version.
- Conversation cards, the asset error page, the story bible and batch redraws now share the same candidate list and actions.
- Turn off **Review images automatically after generation** in the production workflow settings to have finished drawings go straight to you.
- Background, CG and key visual drawings are no longer rejected for not filling a fixed share of the frame. That check caused repeated failed key visuals.
- When the reviewer reaches the revision limit, a decision card lets you accept the current draft and continue, or request another round with your notes. A failed writer keeps the text it already produced, and the submitted script can be expanded in the conversation.

#### Recovery and error messages

- Temporary image service failures (timeouts, gateway errors, rate limits) resume in place without losing the selected style references or finished crew work. A retry approved after a failure is no longer refused as a duplicate.
- The studio shows the actual cause of a problem, including the HTTP status and how many attempts were sent, instead of a generic "Needs attention".

### 简体中文

#### 每个结果都看得到，由你决定

- 每次绘制的图都会留作候选。技术检查未过、被美术监修退回的图也会保留，并标出原因。你可以放大查看、直接采用、按自己的意见重画，或只放弃这一张。之前采用过的图也留在列表里，随时可以改回去。
- 对话卡片、素材出错页、设定集和批量重画使用同一份候选列表和操作。
- 在制作流程设置里关闭**生图后自动审核**后，画好的图会直接交给你挑选。
- 背景、CG 和主视觉不再因为“主体没有占满画面中央固定比例”而被拦下。主视觉反复绘制失败就是这项检查造成的。
- 审稿达到返修上限时会弹出裁决卡：可以接受现稿继续，也可以附上意见再改一轮。编剧中途失败时保留已写出的正文，提交的剧本稿可以在会话里展开查看。

#### 恢复与错误提示

- 图片服务临时故障（超时、网关错误、限流）会原地续接，保留已选的画风参考和已完成的协作结果。故障后获准的重试不再被当成重复请求拒绝。
- 制作台会写出问题的具体原因、HTTP 状态和已发送次数，不再只显示“需要处理”。

## [0.3.3] - 2026-12-18

### English

#### Resume interrupted work

- If a text reply stalls or the connection drops, Novelive retries just that request up to twice. If it still fails, continue in the same conversation or switch models without repeating completed work. Stopping a task cancels pending retries.
- Follow-up messages stay in order when you resume. The crew keeps completed research, tool results and the writer’s notes. The studio, queue and notifications point to the same action in the conversation.
- If an image was generated but the download failed, retry the download instead of paying to generate it again. If delivery is uncertain, Novelive asks before sending another drawing request.

#### Conversations, usage and library

- Select text in a conversation and right-click to quote it. Click artwork or an image attachment to open a larger preview.
- Total input now includes cached tokens. Requests still count when a provider omits token usage, and missing figures are distinct from a reported zero.
- Removing the open work closes its sidebar and conversation. **Remove from library** keeps the files. **Delete project permanently** deletes the entire project folder, including every volume in it, without using the recycle bin.
- If a save is damaged, open the work from the library or its chapter list to back up the original file and start with a new save. Unsaved script edits also survive a reconnection to the creator service.

### 简体中文

#### 从中断处继续

- 文字回复超时或断流时，Novelive 只自动重试当前请求，最多再试两次。仍未成功时，可以在原会话继续或切换模型，不必重跑整个环节。主动停止会取消等待中的重试。
- 恢复后按顺序处理插话，保留已完成的核读、工具结果和编剧备料。制作台、队列和通知指向同一条待处理消息。
- 画面已生成但下载失败时，只补下载，不重新绘图。无法确认是否已出图时，会先询问你，再决定是否重新发送绘图请求。

#### 会话、用量与书库

- 选中对话文字后，右键即可引用。点击画面或图片附件可放大预览。
- 总输入包含缓存读取的词元。供应商未返回用量时仍计入调用次数，缺失的统计不再显示为零。
- 移除当前作品时，侧栏和会话一起关闭。**从书库移除**会保留文件；**永久删除工程**会直接删除整个工程文件夹及其中的所有卷，不经过回收站。
- 存档损坏时，可从书库或章节目录进入播放器，备份原文件后重建存档。创作端重连时会保留尚未提交的剧本修改。

## [0.3.2] - 2026-12-17

### English

#### Production and review

- Interrupted revisions now resume from the latest saved script. The reviewer sees the current draft without carrying earlier drafts into each new round. The queue distinguishes a full context window, a cut-off reply, and a lost connection.
- Staging and artwork changes now go to the producer for approval instead of sending the script back to the writer. Once you approve, the crew can start the work without restarting the whole project. Apply the changes, then choose **Resume review**.
- Fixed approval cards disappearing while the crew edited the outline or while you reviewed several outfits. You can also approve a batch directly from the producer’s conversation.

#### Artwork and desktop

- When revising an outfit, the painter keeps the base portrait, your chosen candidate, and explicitly selected references before filling any remaining slots with style samples. If the model cannot fit the required images, Novelive tells you before sending the request.
- Parallel drawings can safely share the same reference images. Excluding a chapter from adaptation no longer hides its original illustrations.
- Restaging preserves camera moves and effects. If a move would lose the character it depends on, the original scene stays intact and the director gets a correction prompt.
- Improved long descriptions and character relationships in the story bible. Fixed clipped language choices in narrow windows and missed clicks at the top-right corner of a maximized window.

Thanks to @nihao95287 ([#5](https://github.com/Shizuku-Yume/Novelive/pull/5), [#6](https://github.com/Shizuku-Yume/Novelive/pull/6)) and @catYumor ([#8](https://github.com/Shizuku-Yume/Novelive/pull/8), [#9](https://github.com/Shizuku-Yume/Novelive/pull/9), [#10](https://github.com/Shizuku-Yume/Novelive/pull/10)) for their contributions.

### 简体中文

#### 制作与审稿

- 返修中断后可从已保存的最新剧本继续。复审只读现稿，不再反复带入旧稿。制作队列会区分上下文已满、回复被截断和连接中断。
- 站位、布景和画面问题交给制片确认，不再让编剧为此重写剧本。批准后，导演或画师即可开始返工，无需重启整部作品的制作。应用修改后，点**继续复审**即可。
- 修复制作组修改目录时确认卡消失、审核多套造型时其余卡片失效的问题。也可以直接在制片会话里批准整批返工。

#### 绘图与桌面界面

- 修改造型时，画师优先保留基准立绘、选中的候选图和明确指定的参考图，剩余名额再放画风样本。必选图片超出模型上限时，会在发送请求前提示。
- 修复并行绘图共用参考图时可能发生的写入冲突。将章节排除出改编范围后，仍能查看该章的原书插图。
- 整场重排时保留镜头和特效。如果重排会让移动指令找不到对应角色，系统会保留原稿并提示导演修正。
- 优化设定集长文和角色关系的排版。修复窄窗口下目标语言选项被截断，以及窗口最大化后点击右上角无法关闭的问题。

感谢 @nihao95287（[#5](https://github.com/Shizuku-Yume/Novelive/pull/5)、[#6](https://github.com/Shizuku-Yume/Novelive/pull/6)）和 @catYumor（[#8](https://github.com/Shizuku-Yume/Novelive/pull/8)、[#9](https://github.com/Shizuku-Yume/Novelive/pull/9)、[#10](https://github.com/Shizuku-Yume/Novelive/pull/10)）的贡献。

## [0.3.1] - 2026-12-17

### English

#### Crew conversations

- Click the avatar to switch crew members. Use **Switch conversations → New conversation** to start a separate discussion without interrupting production. The first message names the conversation, and each draft stays with its own thread.
- Drag the panel’s left edge to resize it. Replies support Markdown. Expand an activity to read the model’s available reasoning summary, inspect a tool result, or follow a handoff to the other member’s conversation.
- Volume outlines now open with a short overview and chapter titles. Production plans show which steps need your approval before you expand the full list.

#### Production and artwork

- **Needs you** opens the relevant decision card. Resolved or replaced requests leave the list. Returning a draft for revision passes along your feedback and keeps it on the original card.
- Crew members can delegate read-only research to subagents. Independent images can render in parallel. Opening an image now takes you to the right Painter and Art Supervisor conversations.
- Switching priority keeps the previous work in the queue. Revising the outline again now opens a current approval card instead of an expired one.
- Fixed misplaced source illustrations and improved recovery after interrupted requests. In style previews, attach a reference image to draft a prompt from it.

#### Editing and reading

- Right-click selected text to copy it. Fixed wrapped paragraph numbers in the source reader and overlapping long summaries in **Story bible → World & terms** ([#4](https://github.com/Shizuku-Yume/Novelive/pull/4), thanks @nihao95287).
- Reduced desktop text size slightly and fixed clipped controls. Writer presets no longer apply sampling overrides.

### 简体中文

#### 制作组会话

- 点击头像切换成员。想另谈一个问题，点**切换会话 → 新建会话**，不会打断制作。会话按首条发言自动命名，切换时各自保留草稿。
- 拖动左缘可调整会话窗宽度，回复支持 Markdown。展开过程行可查看模型提供的思考摘要和工具结果，点击交接记录中的头像可跳到对方的会话。
- 分卷大纲先显示概述和章名，点哪章读哪章。制作流程先列出需要手动确认的环节，完整步骤和设置按需展开。

#### 制作与绘图

- 从「需要你」直接跳到对应的确认卡，处理完或被替代的事项自动移出列表。退回时，负责成员会收到修改意见，原卡也会保留当时的决定和反馈。
- 制作组成员可委派子助手并行查阅资料，多张独立画面可同时绘制。从具体图片进入会话时，能找到负责该图的画师与美术监修。
- 切换优先制作的作品后，原作品仍留在队列里。再次修订目录时，不再打开已经失效的确认卡。
- 修复原书插图错位，改进请求中断后的提示和恢复操作。画风试画时，可上传参考图让 AI 根据图片写提示词。

#### 编辑与阅读

- 选中文字后可右键复制。修复原文多位段号换行，以及「设定集 → 世界与术语」中长摘要与后续条目重叠的问题（[#4](https://github.com/Shizuku-Yume/Novelive/pull/4)，感谢 @nihao95287）。
- 略微调小桌面界面字号，修复部分控件被截断的问题。编剧预设不再覆盖采样参数。

## [0.3.0] - 2026-12-16

### English

**Before you upgrade:** Novelive 0.3 uses a new project format and does not migrate 0.2.x projects. Back up your project folders and keep the previous app if you need to continue editing them. To start a new adaptation, import the original manuscript into 0.3.

#### Work with a production crew

- **Talk to the right person.** Open a conversation with the Producer, Archivist, Writer, Reviewer, Director, Painter, or Art Supervisor. Return to a previous conversation to see what changed or pick up where you left off.
- **Follow a chapter in the Studio.** See what’s running, what needs a decision, and which chapters are playable. Revisit the outline, illustrations, art style, or character designs and preview the impact of a change before applying it.
- **Playtest any published chapter.** Ask the crew about the current scene without leaving the player, or jump to the script, edit a line, and return to see the result.

#### Shape the adaptation

- **Set your own workflow.** Choose a preset, adjust stages and approval points, or override a single chapter. Each role can have its own model, reasoning level, tools, and system prompt.
- **Fine-tune the writing.** Writer presets bring prompts, style instructions, sampling settings, and find-and-replace rules together. Compare script edits with the current draft and trace passages back to the source.
- **Keep the artwork consistent.** Start with a saved style or develop one in the project. Review outfits, expressions, locations, and illustrations in the story bible. Select exactly which images to redraw and compare candidates before replacing anything.

#### Library, models, and sharing

- Choose **Just play** to skip model setup. You can configure providers later without switching modes. Notifications now group decisions and errors by work.
- Mix providers, review detected model capabilities, and set image sizes by model family. Usage charts break down requests, tokens, and images by work, chapter, model, or role.
- Preview which chapters are playable and which appear only in the table of contents. When installing a series update, choose which works to update. You can also import a package as a separate project.
- Fixed flicker when switching between the library and saved art styles. Text contrast, control sizes, and empty states are now consistent across window sizes.

### 简体中文

**升级前请先备份：** Novelive 0.3 采用新的工程格式，不会迁移 0.2.x 的创作工程。请备份工程目录；如果还要继续编辑旧工程，请保留旧版应用。想用新版重新改编时，可在 0.3 中导入原文新建作品。

#### 和制作组一起创作

- **直接找负责的成员聊。** 制片、资料员、编剧、审稿、导演、画师和美术监修各有自己的会话。打开之前的对话，就能查看处理结果，接着讨论和修改。
- **在制作台跟进每一章。** 哪一步正在进行、哪些事项等你确认、哪些章节已经能玩，都能直接看到。目录、插图、画风和角色造型可以随时回看，修改前先查看影响范围。
- **每个已发布章节都能试玩。** 在播放器里直接和制作组讨论当前场景，也可以跳到剧本改一句台词，再回到原处查看效果。

#### 按自己的方式改编

- **自定义制作流程。** 选用流程预设，调整步骤和确认节点，或只为某一章单独设置。每个职务都能配置模型、思考等级、可用工具和系统提示词。
- **细调编剧文风。** 编剧预设集中管理提示词、文风要求、采样参数和正则替换规则。编辑剧本时可以对照修改前后的差异，也能追溯到原文段落。
- **统一作品画风。** 可以套用画风库，也可以从作品本身出发自由创作。设定集集中展示角色造型、表情、地点和插画。重画时可逐张选择范围，对比候选图后再决定是否替换。

#### 书库、模型与分享

- 选择「只游玩」即可跳过模型配置，日后添加供应商就能开始创作。通知按作品归类，集中列出待确认事项和异常。
- 支持混用多家供应商，自动识别模型能力，并按图片模型类型设置分辨率。用量图表可按作品、章节、模型或职务查看请求次数、词元用量和图片张数。
- 导出前可预览哪些章节可游玩、哪些只保留目录。安装系列更新时可以只更新选中的作品，也可以把作品包另存为独立工程。
- 修复书库与画风库切换时的闪烁，统一不同窗口尺寸下的文字对比度、控件大小和空白页布局。

## [0.2.0] - 2026-12-09

### 新增

- **画风库**
  - 支持独立创建与管理可复用的画风资产：上传参考图后自动分类（区分立绘、场景、CG 与黑白图），干净立绘直接保留为样本，非立绘插画自动转为同人物立绘并经视觉审核把关与失败重画，生成精简的两栏画风描述。
  - 顶部新增独立「试画」页签，可自由输入提示词并附带人物参考图测试画风效果，也可跳过直接入库。
  - 确认入库的画风可绑定至任意作品，出图时按素材类型与人物标签自动带入对应参考图。
- **视觉设定工作台**
  - 全新视觉设定工作台取代原有「确认点 1」，支持风格卡与角色卡草稿编辑、自定义参考图、定稿与版本历史回看。
  - 新增插图人物自动裁切：自动为设定集中的所有已知角色裁出全身与脸部参考图，并看图生成更准确的角色外形卡。
  - 导入向导新增「视觉想法」步骤，作品设置新增对应确认点开关；定稿后的主视觉同步展示于书库封面、作品概览、侧边栏与导入作品，并自动提取默认界面主色。
- **全新的「运行记录」页面**
  - 以独立页面取代原有「运行追踪」面板与章节抽屉，按工作流执行（准备制作、章节制作与重做、Agent 对话、画风库分析、单图重绘）组织记录，耗时按活跃运行区间合并计算。
  - 展示执行概览、流程节点与结果卡，检视侧栏支持查看各轮提示词、候选图、视觉审核判定与文本输出，并可直接发起停止/继续、前往确认、重做章节、重绘图片或跳转编辑器与设定集。
- **细分生产角色直选任意模型**
  - 「设置 → 模型角色」中的细分生产角色不再受限于核心角色槽，可直接选择任意已配置的供应商模型并支持实时预检提示。
- **创作工具与工程体验增强**
  - 编辑器支持行级台词编辑、差异对比视图、撤销与修改历史、制作中只读锁及常用快捷键；支持在系统文件管理器中定位工程文件。
  - 设定集支持在准备阶段实时查看生成进度、行内编辑条目与保留过期素材；支持跨卷定位与原文浮层预览、点击参考图直接查看。
  - Agent 对话面板支持失败回合重试与后台任务进度卡；单图重生成统一支持替换、多选候选、附加指令与下游连带过期提示。
  - 导入向导支持中途取消与断点继续；模型设置支持切换 API Key 显示/隐藏。

### 变更

- **全站界面与交互重构**
  - 全面重构设定集（档案化布局与行内冲突审阅）、编辑器与运行记录页面，优化宽窄屏排版与信息层次。
  - 统一全站同心圆角阶梯、排版字重、深浅色表面层级、弹层背景与交互焦点样式。
  - 精简用量统计页面，移除估算参考金额，仅保留准确的 token 用量统计。
- **生图管线与视觉审核升级**
  - 画风描述与分类参考图统一接入角色、场景与 CG 出图，视觉审核改为按画风细项逐项对比。
  - 优化立绘构图留边说明，放行零星发丝触边，仅拦截真正被裁断的主体；永久性失败的造型候选重开后不再自动重画。
  - 导出 `.novelive` 作品包时不再打包上传的本地原图参考。

### 修复

- **语言模型图片压缩与传输层总量兜底**
  - 全流程发往语言/视觉模型的图片（画风库分类/描述/样本审核/试画、生产视觉审核、EPUB 插图筛选、插图裁切、设定集卡片与对话看图）统一等比缩放并压缩，同时在传输层增加单次请求图片总量兜底，避免高分辨率多图请求触发上游体积超限（429）；落盘原图与生图模型参考图仍保持原分辨率。
- **删除作品联动清理**
  - 从书库删除作品后同步清理制作队列中的残留条目与运行状态。
- **缩短设定集与编辑器打开等待时间**
  - 优化设定集定位原文时的索引查询，消除打开设定集与编辑器时的数秒同步阻塞。
- **画风库与界面细节修复**
  - 修复画风库中手动修正素材分类后，样本生成未按新分类转换/直用的问题。
  - 修复编辑器在窄屏或打开 Agent 面板时剧本/原文栏不可见、角色/背景重绘菜单点击无响应及页头控件重叠的问题。
  - 修复多条目模态框（如写手预设）内容超出视口无法滚动点击保存、底部下拉菜单被窗口裁切，以及配置变更后 Agent 对话栏未实时刷新的问题。
  - 修复切换浅色/深色主题偶发保存失败提示、空白页图标对齐偏差、无作品时游玩项悬停高亮异常、高级设置二级展开层缺少背景、暗色选中态边框异常与弹层焦点阴影裁切等问题。
  - 修复多处窗口状态持久化、应用卡顿检测与单实例唤醒稳定性问题。

## [0.1.0] - 2026-12-01

首个公开发布版本，支持将小说改编为视觉小说并离线游玩 `.novelive` 作品包。

### 新增

- **离线游玩 `.novelive` 作品包**
  - 无需配置 API Key，支持双击 `.novelive` 文件或在应用内导入作品包游玩，导入后在本地保留独立副本。
  - 支持背景、角色立绘、CG、前景、镜头运镜、粒子、遮罩与滤镜演出，以及对白、内心独白、旁白、字幕四种文本样式和自定义文本标记、注音、句中停顿与文字变速。
  - 支持自动播放、跳过已读、历史回溯与跳回、隐藏界面、字号与语速调节、快存与普通存档、跨章回滚和章节目录重看；导入新版作品包时按 ID 自动迁移存档并将旧版移入回收站。
- **Novelive Agent 小说改编**
  - 支持导入 TXT、EPUB、Markdown、DOCX 与可提取文字的 PDF 原著；工程按「系列 → 卷 → 作品 → 章节」组织，续作可加入已有系列沿用设定。
  - 自动逐章预览全书并按卷生成设定集与术语表，在「确认点 1（主视觉与主要角色造型）」与「确认点 2（第一章试玩）」暂停确认，确认后在后台按卷制作其余章节。
  - 支持多作品排队、章节优先、立即停止、崩溃恢复、系统托盘后台运行与制作期间防休眠。
  - 内置本地图像放大降噪（默认 2K、可选 4K，提供动漫、快速、保留细节三档模型）与本地抠图功能。
  - 提供剧本编辑器与 Agent 对话面板，可修改台词、旁白、表情与文本标记，保存创作规则并对照原文双向跳转；支持撤销与修改历史、单场景重写（支持差异勾选）、单图重绘与设定集修改。
  - 支持按单部、整卷或整个系列导出 `.novelive` 作品包（默认不含原文，可选附带），也可将已导出的 `.novelive` 重新导入为工程继续编辑。
- **多供应商模型与用量统计**
  - 支持添加多个模型供应商，兼容 OpenAI 兼容、OpenAI Responses 与 Anthropic Messages 接口，支持拉取模型列表、匹配 OpenRouter 目录与单模型连通性测试。
  - 支持为 5 个核心角色（快速、主模型、写作、视觉、图片）与 10 个细分生产角色指派模型；API Key 仅在本机加密保存并在界面掩码展示。
  - 提供用量统计面板，按作品、制作阶段和模型统计 token 消耗与参考金额。
- **多语言与主题**
  - 界面支持简体中文、繁體中文、English 与日本語，提供浅色与深色两套主题。
- **桌面平台与版本更新**
  - 提供 Windows（x64）、macOS（Apple Silicon）与 Linux（x64）桌面客户端。
  - Windows 与 Linux 支持在应用内下载新版本并重启安装，macOS 在检测到新版本时提示前往下载页手动更新。
