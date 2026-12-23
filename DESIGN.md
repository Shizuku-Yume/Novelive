# Novelive 界面设计指南

说明 Novelive 界面的视觉方向、版面体系、Design Tokens、控件库规格、样式分层与文案规范。产品与交互流程见 [Novelive 产品概述](./docs/product.md) 与 [界面与流程](./docs/ux.md)。

界面外观和操作层级以 [v8 交互原型](.workflow/research/prototype-v8/index.html) 和 [同尺寸参考图](.workflow/evidence/agent-crew/direction-2026-12-12/shots-v8/) 为准。真实数据决定哪些操作可用，不照搬演示数据。核对时先匹配操作状态，再比对分栏、标题、首屏可见内容和主操作位置。额外能力放在对应对象旁，不占据待办之前的独立一行。

**窗口尺度**：下文尺寸为常规窗口基准。宽度至少 1680px 且高度至少 960px 时，整窗通过同一组 Token 切换宽屏排版，路由与面板不能单独缩放。字号档名不等于实际像素：常规比档名小 1px，宽屏取档名，两档均不低于 12px。正文 13→14px；常规控件和页头图标按钮 34→36px、小控件 28→30px、分段项 26→28px、导航行 40→42px、列表行 52→56px、表单行 56→60px。图片、虚拟目录行和用户指定的游戏文字大小不跟随控件放大。窄窗优先换行、折列和区内滚动，不另起小字号。

## 视觉方向

整体采用**冷白（亮色）+ 黑曜石（暗色）**双主题，界面低饱和、不用浮雕（左上白光加右下阴影的凸起效果）。

- **亮色**：冷白画布（`--surface-canvas: #ffffff`），侧栏与工作台面板两翼下沉为浅冷灰（`--surface-sunken: #f4f5f7`），抬起卡片（`--surface-raised: #ffffff`）与浮层（`--surface-overlay: #ffffff`）依靠 `--glass-border` / `--hairline` 与微影区分层级。
- **暗色**：黑曜石不透明阶梯，从画布（`#0f0f12`）→ 下沉（`#131316`）→ 抬起（`#18181c`）→ 浮层（`#1f1f24`）逐级提亮，靠明度阶梯读出层级，不靠模糊或顶部高光线。
- **纹理、反光与阴影**：底纹与冷色反光由 `--page-texture` 定义（亮色保留极轻左上微光，暗色仅留左上方冷色径向反光）；分隔线用 `--hairline` / `--hairline-strong`，阴影按层级取 `--shadow-glass`、`--shadow-raised`、`--shadow-pop`、`--shadow-overlay`、`--shadow-inset`、`--shadow-chip`。
- **下沉面对比度**：`--surface-sunken` 上的 12px 次级小字使用高对比度文字颜色，亮暗双主题下均满足 WCAG AA（≥ 4.5:1）。
- **模糊边界**：`backdrop-filter` 仅用于真正叠在画面上的播放器覆盖层与灯箱；实底界面（侧栏、卡片、按钮、弹窗、抽屉、右侧会话面板）不使用模糊，避免无谓合成层与暗面发灰。
- **按钮与玻璃材质**：次要按钮（`Button variant="secondary"`）与卡片共用 `--surface-raised`、`--glass-border` 与 `--shadow-glass`；`ghost` 按钮与侧栏/列表交互项悬停时叠加 `--accent-wash`。
- **图标**：全界面与播放器统一使用 lucide 细线图标，线宽 1.8，不使用填充图标。
- **语义圆角与图片三档圆角**：所有圆角引用语义 Token，禁止在样式中写物理圆角阶梯或硬编码 `px`：
  - 界面五档：`--radius-shell`（20px，侧栏、工作台面板、会话面板、Modal、Drawer 前缘）、`--radius-card`（16px，Card、Banner、Popover、Toast、空态图标底框）、`--radius-inset`（12px，拖放区、嵌套子卡、导航项、列表行悬停、工作台内嵌区）、`--radius-control`（10px，按钮、输入框、分段容器、搜索框；容器内激活项使用同心内衬圆角 `--radius-control-inset: 7px`）、`--radius-tag`（6px，Chip、StatusTag、角标、kbd；16px 复选框使用方角 `calc(var(--radius-tag) / 2)` = 3px 以区分圆形单选框）。
  - 图片三档：`--radius-media-hero`（`var(--radius-card)`，16px，主图与大图预览）、`--radius-media-tile`（`var(--radius-inset)`，12px，固定图格、缩略图、立绘、场景与画风样张）、`--radius-media-thumb`（`var(--radius-tag)`，6px，书库与通知小封面、微缩图）。
  - `--radius-full` 仅用于开关/单选圆点、圆形头像与进度条，禁止用于文字标签或胶囊按钮。
- **图片呈现**：图片尺寸由容器固定比例决定，Tile 的 fit="contain" 档按原比例完整展示立绘或参考图，内部加 1px `--hairline` 内描边；图片说明写在图片下方，不在图片上贴字；选中态（如候选对比）使用高对比外圈描边与勾选标。正式全屏舞台按安全区铺满。
- **系列色**：用量图表等数据可视化使用 `--c1` 至 `--c6`，以 `oklch(from var(--stage-accent) ...)` 从主色派生（亮色 `--series-lightness: 0.58`，暗色提亮至 `0.72`），不使用灰阶。
- **输入框与焦点**：输入框、下拉与多行文本域聚焦时不使用生硬实线描边，改用 `--shadow-focus` 与轻度边框变色；所有可交互元素必须保留可见的键盘 `:focus-visible` 焦点环（宽/偏移/颜色取 `--focus-ring-width` / `--focus-ring-offset` / `--focus-ring-color`）。
- **空态与主操作**：列表有数据时主操作放在页头，列表为空时放到空态内（两者不同时出现）。`EmptyState` 的 `placement="page"` 在扣除页头、导航后的可用内容区水平居中，主体视觉中心约在可用高度的 45%，不叠加视口顶距。透明无大卡，使用 56×56（`--empty-icon-size`）圆角图标框，书库保留七位成员形象。列表、面板和浮层内的局部空态使用默认行内布局，仅留一组上下内边距。

## 导航与外壳

- **共用外壳**：创作与「只游玩」共用同一个 248px（`--sidebar-w`）悬浮侧栏（距边 12px，圆角 20px `--radius-shell`，材质 `--surface-sunken`）与画风库入口。不按首次欢迎选择隐藏功能；导入作品与工程的功能差异仅由作品来源（只读安装包 vs 可编辑工程）决定。
- **首次欢迎与书库入口**：先选语言，界面立即切换。第二步两张用途卡均不预选，点击「创作」或「只游玩」即进入书库，不再二次确认。无模型时创作入口引导到「设置 → 模型与供应商」，配好后带原有选择返回新建页。
- **侧栏结构**：
  - 顶部字标右侧放置唯一铃铛按钮，点击在侧栏右侧向右展开通知浮层（`placement="right-start"`），顶边对齐铃铛，左缘离侧栏右边 8px（`boundaryRef`）；主标题避让，不被浮层遮挡（宽 `380px` `--popover-notifications-w`、最高 `70vh` `--popover-notifications-max-h`、材质同侧栏，按作品分组展示 28px 封面、待确认数、24px 成员头像行与相对时间，已处理项折叠至组尾，底部提供「全部标为已读」），不在页头复制铃铛，不另设通知页面路由。
  - 全局导航依次为：书库、画风库、用量、设置。
  - 当前作品分区依次为：当前作品卡、制作台（展开真实成员工作行并显示当前动作；空闲成员合并为一行；点击成员打开右侧该成员真实会话）、设定集、剧本、试玩。
  - 底部固定全局制作槽状态卡（显示槽状态与占用作品，整卡直达制作队列）与亮色 / 暗色 / 跟随系统三等分图标切换，保留可访问名称和悬停提示。小窗收缩时仅成员列表使用 `ScrollArea` 滚动，字标、导航、当前作品卡与底部固定。
  - 对外壳子页面，父级随 Route 登记。返回按钮与 Esc 都走该父级，并恢复对应内容区滚动位置；已打开的覆盖层优先处理 Esc。
- **取消导航下拉**：导航对象一律使用列表或目录，禁止在导航中使用下拉菜单；制作台看板、剧本、目录审阅与回看、播放器章节选择共用统一目录组件 `ChapterNav`（卷标题、章序号/章名/状态词、当前章展开场次，不另算章序）。
- **右侧会话面板**：默认宽 392px（`--chat-width`），左缘可拖动或用方向键调宽。常规范围为 320–820px，窄窗不超过可用宽度。距边缘 12px（`--chat-gap`），圆角 20px（`--radius-shell`），与侧栏同底色。面板覆盖在主区域或舞台上方，不挤压内容、不缩小舞台，圆角外无遮罩；最大化后内容限宽居中，恢复时沿用调整过的宽度。
- **窗口顶栏**：Windows / Linux 由应用自绘 36px（`--titlebar-height`）透明可拖动标题栏，右侧窗口按钮宽 46px（`--window-btn-w`），macOS 保留系统红绿灯；弹窗、抽屉与通知从顶栏下方开始，全屏时顶栏隐藏。

## 播放器（T3 舞台）

- **舞台挂载面（StageSurface）**：放在 StageShell 内，绑定全屏画面和文字视口；字号、不透明度、柔边通栏和浅色纸笺样式直接作用于渲染器，外部菜单或制作组面板不参与舞台布局。

- **全屏舞台**：游玩与各章试玩沿用 0.2.0 全屏舞台外观（`T3`，`position: fixed; inset: 0`），按安全区铺满，正常播放时无顶栏、无遮罩。点「游玩」直接从上次进度进入，不做标题画面。
- **对话与控制栏**：沿用底部渐变对话区、角色名细下划线，以及右下角 16px 半透明白色分组图标栏（组间竖线分隔，悬停显示名称，图标旁不加文字）。对话正文默认 24px，设置与游玩菜单均可在 12–48px 之间调节，独立于界面的窗口尺度。
- **毛玻璃覆盖层**：系统菜单、存读档、回看、统一章节目录 `ChapterNav` 与设置在暂停画面上以毛玻璃覆盖层呈现，「‹ 播放」回到原位。默认样式沿用应用自身的界面风格与 Design Tokens，作品如需跟随自身基调可通过自定义 CSS 覆盖（见 [作品格式与工程](./docs/work-format.md)）。
- **工程每章协作**：工程的每一个可玩章右上角提供与右下角同风格的透明图标按钮「问制作组」与「去剧本」；遇到首章门禁时增加透明图标加文字的「确认本章」。
- **舞台图层定位**：在工程的每一个可玩章中，创作者可在舞台上选择实际可见图层（**背景、人物立绘、表情、剧情插图**）并进入制作组会话，附带该图层自身的真实资产与版本身份（按实际可见图层与资产版本定位，不以章节代替对象，也不借用背景、说话人、剧本或画风修订）。
- **会话与原地刷新**：在播放器中打开「问制作组」时，右侧不透明会话面板覆盖舞台而不缩小舞台、无遮罩；改动正式交付并切换可玩发布或正式资源时，舞台在当前位置原地刷新并提示「已更新」。
- **只读安装包**：导入的作品包仅提供游玩功能，不显示创作、编辑或图层修改入口；另存为工程后开放创作入口。
- **比例边界**：16:9 仅约束制作预览、场景图格与预览容器，不约束全屏游玩舞台。

## 版面与交互

全产品所有页面只能使用以下三种版面模板，尺寸必须取自设计 Token：

- **T1 标准页（`StandardPage`）**：适用书库、画风库、用量、制作队列、系列总览、导出与分享、新建作品。外壳从标题栏下缘开始，左、下各留 12px，侧栏和主区间隔 32px，右留 32px。标准页在主区两侧再留 16px，内容最大宽度 1280px（`--container-max`）居中；主标题 31px / 700（`--text-32`），二级页标题上方一行放 12px 单箭头「‹ 父级名」（`BackLink`），右上角至多一个主按钮与一个次按钮；卡片网格采用 `auto-fill` + 最小列宽（如书库横卡 `--library-card-min-w: 360px`、重画候选 `--compare-card-min-w: 440px`）。
- **T2 工作台页（`WorkbenchPage`）**：适用制作台、设定集、剧本、画风与审阅、素材出错、重画与候选、设置、作品设置、编剧预设、原文阅读器、回看。顶部为 64px（`--compact-head-h`）紧凑页头（`CompactHeader`）：二级页左侧「‹」图标按钮（34×34）紧邻 19px / 700 标题（`--text-20`）、12px 上下文辅助字、页内分段标签与右侧操作。下方是一整块悬浮工作台面板（`Panel`，圆角 20px `--radius-shell`、`--surface-sunken`、`--hairline` 边框、`--shadow-glass`），铺满剩余高度、底部留 12px。面板内部分列（`Pane`），列间以 1px `--hairline` 分隔、各自独立滚动：
  - 固定列宽取 Token：**240 / 260 / 280 / 300 / 320 / 340 / 420**（`--pane-w-240` 至 `--pane-w-420` 及其语义别名）。
  - 主列阅读宽度（`ReadingColumn`）取 Token：原文阅读器 720、剧本编辑器 820、画风审阅 880、看板 `--board-w: 1120px`。
  - 设置和作品设置共用 `form` 列，从导航右侧分隔线开始，四周留 24px，最大宽度 1280px；供应商列表与详情在同一边界内分列。标题到首组 16px，组间 24px，组内 8px，行左右 16px。单行使用 `--form-row-h`，多行、提示词和展开编辑按实际内容增高。换页不改变同级标题和行的起点。
  - 响应式断点：**1200px**（新建作品双列分栏断点，1280×800 下保持双列、主按钮在首屏内）、**1440px**（`collapseBelow={1440}`，工作台分栏断点）与 **1600px**（`collapseBelow={1600}`，剧本与设定集角色右列在 `< 1600px` 时收起，主列通过 `collapsedAside` + `collapsedAsideBelow` 在顶部回流展示）。1280×800、1440×900、1920×1080 下均不得溢出；素材出错、重画候选、画风审阅、角色详情等一屏内容在 1440×900 下不滚动。
- **T3 舞台（`StageShell`）**：适用游玩与各章试玩，默认 `position: fixed; inset: 0` 全屏无顶栏、无遮罩；`contained` 模式用于画廊与容器内预览。

交互与布局细则：

- **唯一选择型模态**：二级页通过换页展示而非弹窗，「加入已有系列」选择对话框是全产品唯一的选择型模态。
- **返回写法**：二级页返回仅有两种写法——T1 用「‹ 父级名」，T2 用「‹」图标按钮；无面包屑链与第二个箭头，Esc 与返回同效并恢复父页滚动位置。
- **页头搜索**：不设常驻大搜索框；条目超过 20 条的列表在页头提供 32px 搜索图标，点击或按 `Ctrl+F` / `Ctrl+K` 在原位展开为 240px（`--search-open-w`）无边框输入框；20 条及以下不放搜索。
- **分段与下拉**：2–5 个选项使用分段控件（`SegmentedTabs`，外高 34px `--control-h`，内部选项高 26px `--control-h-tab`）；下拉选择（`Select`，使用 `appearance: base-select` 玻璃浮层）仅用于模型、目标语言等长枚举表单；导航中禁止使用下拉。
- **固定图格与主图上限**：网格列数随窗口宽度增加，图格本身尺寸固定不放大；三种主图均使用 `object-fit: contain`：
  - 固定图格：表情 `120×120`（`--tile-expression`）、立绘 `180×240`（`--tile-portrait-w/h`）、场景/画风样张/插图画廊 `240×135`（`--tile-scene-w/h`）、造型 `90×120`（`--tile-look-w/h`）、画风选择格 `120×90`（`--tile-style-w/h`）、重画选择格 `160×120`（`--tile-redraw-w/h`）、本场画面条高 `64px`（`--tile-strip-h`）、小封面宽 `32px` / 通知 `28px`（`--tile-cover-w` / `--tile-cover-notice-w`）、头像 `24px / 32px`（`--tile-avatar-sm/md`）、比较卡图片高 `220px`（`--compare-image-h`）。
  - 三种主图上限：常规主图与对话预览大图最高 `min(420px, 45vh)`（`--image-max-h`），地点主图最高 `min(360px, 40vh)`（`--image-location-max-h`），素材出错大图按中列剩余空间容纳，最高 `calc(100vh - 360px)`（`--image-error-max-h`）。
- **系列分组**：书库「我的工程」按系列分组并按卷排列，卡片显示作品自身名称；「导入的作品」按独立安装身份平铺展示，只标版本号。
- **单控件覆盖**：作品设置中具有全局来源的字段统一使用 `FollowGlobalField` 单控件（三列固定栅格：标签、`[跟随全局 / 本作自定]` 与右侧当前全局值），选自定时展开具体控件，不并排放两个开关。
- **对话输入条**：常态为单行（34px），随输入增高至 `--composer-max-h`（168px）后内部滚动；点击展开按钮在会话面板内向上增长，最多占面板高度的 50%，不越界、不推移面板。
- **信息克制与悬停操作**：每页只放一个主操作按钮；默认不写说明副标题或字段下解释，必要背景放 ⓘ 提示；行内操作与图块操作（`TileActions`）平时隐藏，悬停或键盘聚焦时浮现。
- **「查看原文」入口范围**：「查看原文」入口仅保留在目录审阅与章节相关页面；主要角色、插图、画风等审阅与回看页不设该入口。

## 动效

纸墨克制原则：动效短、轻、有方向感，时长与曲线全部取 Tokens，并在 `styles/base.css` 保留全局唯一 `@media (prefers-reduced-motion: reduce)` 收敛块（时长 Token 归零、压平动画/过渡/平滑滚动、微扫光与不定态进度条降级为静态呈现）。

- **曲线与时长**：进场减速 `--ease-enter`、退场加速 `--ease-exit`、选中位移 `--ease-move`；按压 `--dur-press`（90ms）、退场 `--dur-exit`（140ms）、选中移动 `--dur-move`（220ms）、页面切换 `--dur-page`（240ms）、面板/抽屉 `--dur-sheet`（280ms）。
- **页面与审阅过渡**：通过 View Transitions 切换主区域，旧页 120ms 加速淡出、新页 240ms 减速淡入并上浮 6px；固定侧栏属于根快照，不参与交叉淡化。
- **选中指示**：侧栏导航与 `SegmentedTabs` 共用 `<SlidingIndicator>`，由 `ResizeObserver` 量出位置后以 `transform` 在 `--dur-move` / `--ease-move` 内滑动到位；`FlowRail` 当前步仅加粗字重，不使用滑动指示块。
- **列表进出与拖动让位**：列表增删项目使用淡入退场，消息气泡轻上浮；`SortableList`（场次、队列作品、提示块重排）拖动时提供明确落点与邻项平滑让位。
- **进度、卡片与折叠**：`ProgressMeter` 按真实进度推进，不确定进度时仅显示往复短段而不以满条冒充完成；卡片状态与决定状态平滑切换；详情折叠区统一使用 `<Collapse>`。
- **右侧覆盖面板与抽屉**：右侧会话面板与 `Drawer` 从视口边缘滑入（进场 `--dur-sheet` / `--ease-enter`，退场 `--dur-exit` / `--ease-exit`），禁止动画 `width` / `height`。
- **图片**：统一用 `FadeImage`，解码完淡入，缓存命中直接显示；可点的图格悬停时图片推近 3%，图框不动。透明底立绘的图格铺 `--stage-light`。
- **骨架屏与运行反馈**：页面数据使用 SWR 缓存（返回先展示旧数据、后台重验）；`Skeleton` 延迟 150ms、同比例占位。工具执行、生图等明确等待过程才用细线 `Spinner`，思考与流式输出使用文字微扫光（`.ink-shimmer`）与行内竖标（`.typing-caret`）。
- **禁止项**：禁止圆点呼吸灯/脉冲圆点指示状态、禁止卡片底边滑动线、禁止静态状态图标持续旋转、禁止 `transition: all`、禁止直接动画 `width` / `height` 或使用 `scale` 做宽高形变、禁止同一元素混用定位 `transform` 与入场位移动画。

## 排版与滚动

- **字号阶梯**：仅使用 `--text-10`、`--text-11`、`--text-12`、`--text-13`、`--text-14`、`--text-16`、`--text-18`、`--text-20`、`--text-22`、`--text-24`、`--text-28`、`--text-32` 整数步进。
- **固定标题层级**：T1 页面主标题 31px / 700（`--text-32`）、`.headline` 23px（`--text-24`）、T2 工作台标题与卡片标题 19px / 700（`--text-20`）、区块标题 17px（`--text-18`）。
- **正文、控件与长文**：正文、行标题与输入框 13px（`--text-14`），按钮、说明和操作标签 12px（`--text-13`），元数据、表格注脚与角标均为 12px；长文阅读 `.prose` 使用 13px / 1.75 倍行高 / 68ch。
- **同级文字同色**：表单字段名、开关名称、列表主名称使用主文字色 `--color-on-surface`、`--text-14`、500；当前值和正文同色、400。辅助说明使用 `--color-on-surface-variant`、`--text-13`、400。不要因行组件、表单范围或所在面板不同，把主标签降为灰字。未选项、禁用态、占位符与警示保留各自语义。
- **字体族与 CJK 真实字重**：展示标题用 `--font-display`（Manrope + Noto Sans SC/TC/JP），正文用 `--font-body`（Hanken Grotesk + Noto Sans SC/TC/JP），代码与原始数据用 `--font-mono`（文学台词与旁白禁用等宽字体）。中日文加载 400 / 500 / 700 三个真实字重，全局设置 `font-synthesis-weight: none`：**禁止浏览器合成假粗体，禁止使用 `font-weight: 600`**，中文不使用斜体。
- **小标签与数字**：分区小标题用 `SectionLabel`（12px、500 字重、0.02em 微距）。计数、进度、指标数字统一加 `.tabular-nums` 等宽对齐。
- **分区独立滚动与禁止系统滚动条**：全项目禁止出现系统默认滚动条。根窗口、侧栏、标题栏、页头固定，**仅内容分区独立滚动**（`<ScrollArea>` / `<Pane>`），通过 `overscroll-behavior: contain` 保证**滚轮不串区**；滚动容器上下边缘带 **16px 滚动渐隐**（`--scroll-fade-size: 16px`，动态计算 `--fade-top` / `--fade-bottom`）。键盘移焦避开渐隐区，列表行与图格的焦点环画在边界内，图格选框与焦点分层显示。多行输入框使用 `.nl-scroll-hidden` + `<OverlayScrollbar>`，播放器覆盖层同样屏蔽原生滚动条。

## 文案原则

- **四语同步、中文优先**：界面支持简体中文、繁体中文、英文、日文，各 feature 维护独立四语命名空间，以简体中文原文为键。严禁在界面展示原始 JSON、内部字段名、技术路径、未翻译错误码或模型原始推理。
- **只在需要时提示**：不重复按钮和选项的含义，不解释内部机制，也不预告假设的错误。必要背景放在可悬停或聚焦的 ⓘ 提示中。发生异常或操作受阻时，就地说明原因和下一步；删除、覆盖、可能重复计费等风险，在确认时说清对象和后果。
- **统一状态用词**（严格区分区块标题、槽、作品、章、素材与会话）：
  - **区块标题**：「需要你」只作为待确认/异常处理区块的标题。
  - **制作槽（全局）**：**空闲 / 制作中**。
  - **作品**：**待确认 / 制作中 / 排队中 / 已停止 / 已完成 / 尚未开始**（「排队中」用 12px `--color-outline` 纯文字无底色；「已停止」用于队列分组与停止态标记）。
  - **章节**：**已发布 / 制作中 / 等待**；**需要处理**为挂在章上的标记（可与已发布等状态并存）。
  - **设定集与素材**：**冲突 / 未核对 / 已确认 / 过期**。其中「未核对」为初抽未人工查看的条目，以灰底小标签或普通文字安静呈现，不作冲突；「过期」标明上游基准变化后的依赖失效。
  - **会话**：**运行 / 待确认 / 出错 / 中断 / 空闲 / 已完成**。
- **制作组称谓**：统一使用七个职务名称——**制片、资料员、编剧、审稿、导演、画师、美术监修**，头像采用 J 组哑光小生物占位，不设人名、昵称或七套界面色。
- **用量口径**：用量图表、明细与返工说明仅统计**调用次数、词元数（输入 / 输出 / 缓存读取）和图片张数**，不出现金额、单价、报价或预算停线。

## 控件库规格与样式分层

所有界面只能从 `packages/ui/src/kit/index.ts` 导入原语；旧 `components/` 整体迁入 `kit/` 后移除，涉及 IPC 的组件拆为纯展示原语加 feature 内数据逻辑。kit 组件保持纯展示，严禁调用 `window.novelive` 或导入 contract 命令。

### 1. Kit 分组概览

| 分组 | 原语 | 关键规格 |
| --- | --- | --- |
| `layout` | `StandardPage`（T1）、`WorkbenchPage`（T2）、`CompactHeader`、`BackLink`、`Panel`、`Pane`、`ReadingColumn`、`StageShell`（T3）、`StageSurface`、`ScrollArea`、`OverlayScrollbar` | T1 居中限宽 1280px；T2 页头 64px + 单块圆角 20px 面板分列（240–420px）独立滚动，阅读宽 720–880px，1440/1600 两断点收起右列；滚轮不串区 + 16px 上下渐隐 |
| `controls` | `Button`、`buttonClasses`、`IconButton`、`Spinner`、`SegmentedTabs`、`SlidingIndicator`、`ExpandableSearch`、`Field`、`TextInput`、`Textarea`、`NumberInput`、`Slider`、`ColorInput`、`Select`、`CompactSelect`、`Toggle`、`Checkbox`、`FileDrop`（需要真实路径时传 onPick 调宿主选择器，拖入仍走 onFiles）、`Stepper`、`FlowRail`、`FollowGlobalField` | `Button` `md` 34px / `sm` 28px；`IconButton` `md` 32px / `header` 34px / `sm` 28px；`SegmentedTabs` 容器 34px / 选项 26px；`Slider` 支持 `showReadout={false}`（与 `NumberInput` 组合时隐藏自带读数避免重复）；`Checkbox` 16px 方角（`calc(var(--radius-tag) / 2)` = 3px）；`Stepper` 24px 圆形编号（`--stepper-dot-size`）+ 纯文字，无灰底外框；`ExpandableSearch` >20 条出现，展开 240px 无边框；`FollowGlobalField` 单控件切换跟随/自定；`FlowRail` 步骤间以 `flex:1` `--hairline-strong` 横线连接，已完成步灰色 `circle-check`，当前步仅 700 字重无底色 |
| `content` | `Card`、`ListRow`、`KvRow`、`SectionLabel`、`StatusWord`、`StatusTag`、`Chip`、`ProgressMeter`、`EmptyState`、`MetaLine`、`Collapse` | `Card` 默认内边距 24px；`ListRow` 最小高 52px；`KvRow` 默认标签宽 88px（`wide` 140px）、最小高 44px；`ProgressMeter` 6px / 4px；`StatusWord` 与 `StatusTag` 分级使用（见下） |
| `media` | `Tile`（`expression / portrait / scene / look / style / redraw / strip / thumb / cover / avatar`）、`TileGrid`、`TileActions`、`ZoomImage`、`ImageLightbox`、`RoleAvatar`、`WorkCover`、`GradientCover` | 固定图格不随窗口放大；`TileActions` 仅悬停或键盘聚焦出现；`ZoomImage` 与 `ImageLightbox` 支持三种主图上限（420px/45vh、360px/40vh、剩余空间）与 `contain` |
| `data` | `ChapterNav`、`VolumeList`、`NeedGrid`、`KpiGrid`、`SeriesChart`、`DataTable`、`SortableList`（含 `SortableDragHandle`）、`SelectionToolbar`、`Citation` | `ChapterNav` 全产品唯一卷章场目录（看板/剧本/回看/播放器共用，支持 `divided` 行间 hairline 分隔）；`SortableList` 统一拖动让位；`SelectionToolbar` 选区/批量操作栏；`NeedGrid` 卡片网格单卡限宽 `--pane-w-420`；`SeriesChart` 系列仅用 `--c1…--c6`、图例为 2–3px 圆角方块 |
| `feedback` | `Toast`（`ToastProvider` / `useToast`）、`Banner`、`ModelPreflightBanner`、`Modal`（别名 `Dialog`）、`ConfirmDialog`、`Drawer`、`Popover`、`NoticeGroup`、`NoticeRow`、`Tooltip`、`Skeleton`、`LoadingState`、`Details`、`ErrorNotice`、`ButtonLink`、`ConfirmBar` | 系列选择 `Modal` 为全产品唯一选择型模态；`Toast` 短时纯通知同文案刷新计时、新通知原地替换旧短时通知避免叠放且不丢弃持久动作通知；`Popover` 承接 380×70vh 铃铛通知浮层与 400px 原文浮层，页头可挂关闭按钮、底栏可居中；`NoticeGroup`/`NoticeRow` 按作品分组的透明通知行（28px 封面 + 44px 行）；`Drawer` 共用覆盖/流内两态 |
| `chat` | `ChatPanel`、`MessageList`、`SessionListItem`、`Composer`、`ContextChips`、`DecisionCard`、`ActionCard`、`AttachmentStrip`、`FocusChip` | 右侧 392px 不透明覆盖、无遮罩、最大化同底色；`Composer` 面板内向上展开 ≤ 50%；`ActionCard` 纯展示文字差异或前后预览图 |
| `compare` | `CandidateCompare`、`ImpactList` | 候选比较卡 `minmax(440px, 1fr)`、图框随素材比例（3:4 / 1:1 / 16:9）限高 220px、选中外圈与勾标；`ImpactList` 展示 K4 影响范围与逐项处置 |

- **`StatusWord` 与 `StatusTag` 用途区分**：
  - `StatusWord`：行内安静状态词（12px / 500、无底色，按语气映射中性 / 强调 / 成功 / 警告 / 错误前景色）。用于「排队中」、列表行常规进度词、表格内状态、设定集「未核对」等无需抢占视觉注意力的位置。
  - `StatusTag`：带容器底色与 `--radius-tag` 圆角的标签。仅用于需要明确强调或引起注意的位置（如「待确认」「需要处理」「冲突」「过期」「已停止」或阻断性异常标记）。

- **`layout` 版面原语规格**：
  - `StandardPage`（T1）：居中限宽 `--container-max`（1280px），页顶 `--space-6`、页头下方 `--space-5`，页头含可选 `BackLink`（单左箭头 + 12px 父级名）、31px / 700 主标题与右侧操作，内容默认由 `ScrollArea` 承载独立滚动（`scroll={false}` 可交由子布局控制）。标题与首个分组、网格左边对齐，不在页面内再套一层边距。
  - `WorkbenchPage`（T2）：固定 64px `CompactHeader`（可选 34×34 返回图标按钮、19px / 700 标题、单行截断 `context`、分段 `tabs` 与右侧 `actions`）+ 可选流程轨 `rail` + 悬浮 `Panel`（`--radius-shell`、`--surface-sunken`、`--hairline`、`--shadow-glass`，底部默认留 `--space-3` 12px，`barePanel` 可跳过默认面板壳）。
  - `Pane`：支持主列 `'main'`（`flex: 1`，默认 `--surface-raised`，`tone="sunken"` 切换 `--surface-sunken`——重画候选等卡网格主列用它衬出卡片）及 7 档固定宽（`240 / 260 / 280 / 300 / 320 / 340 / 420` 与语义别名 `index / error-actions / nav / aside / inspector / export / form`，均映射到 `--pane-w-*`）；相邻列以 1px `--hairline` 分隔；内边距分 `default`（`--space-5`）/ `compact`（`--space-3`）/ `none`（`0`）；默认内置独立 `ScrollArea`（`scroll={false}` 用于调用方自组合内滚动与固定底栏）；支持 `collapseBelow={1440 | 1600}` 收起与 `collapsedAside` + `collapsedAsideBelow`（默认 `1600`）回流到主列顶部。
  - `ReadingColumn`：居中限宽 `720 / 760 / 820 / 880 / 'board'`，设置 `'form'` 从左侧起排、限宽 `--container-max`，整列空态使用全部可用区域；`fillHeight` 启用满高弹性列。
  - `StageShell`（T3）：默认全屏 `position: fixed; inset: 0`（`--stage-frame` / `--stage-text`），`contained` 切换为容器内相对定位 `100% × 100%`。
  - `ScrollArea`：隐藏原生滚动条并挂接 `OverlayScrollbar`，支持 `direction`（`vertical` / `horizontal` / `both`）；视口设置 `overscroll-behavior: contain` 杜绝滚轮串区，默认开启 `fade` 16px 动态上下渐隐（`--scroll-fade-size`、`--fade-top` / `--fade-bottom` 及 `data-fade-top` / `data-fade-bottom`）。
- **`media` 媒体原语规格**：
  - `Tile`：10 种固定尺寸变体，图框统一 1px `--hairline` 内描边并标 `data-tile-frame` / `data-tile-variant`，说明文字置于图框下方不贴图：`expression`（120×120）、`portrait`（180×240）、`scene`（240×135，16:9）、`look`（90×120）、`style`（120×90，说明文字居中、选中态加粗至 700 并提亮为 `--color-on-surface`）、`redraw`（160×120，4:3）、`strip`（高 64px，`stripAspect="scene" | "cast"`）、`thumb`（64×36，16:9，`--radius-media-thumb`，用于制作台章节缩略图）、`cover`（默认 32px / `notice` 28px，`--radius-media-thumb`）、`avatar`（`sm` 24px / `md` 32px，`--radius-full`）；支持 `selected` 高对比选中外圈与 `invalid` 失效态。
  - `TileGrid`：固定列宽自适应网格（`repeat(auto-fill, var(--tile-*))`），支持 `cell="expression | portrait | scene | look | style | redraw"` 与 `gap="sm | md | lg"`，窗口拉宽仅增加列数不拉伸单格。
  - `TileActions`：图框右下角浮动操作组，常态透明且不可点，仅在图格 `:hover` 或 `:focus-within` 时浮现。
  - `ZoomImage` 与 `ImageLightbox`：主图预览组件，使用 `object-fit: contain` 与 `--radius-media-hero` 圆角，支持三种上限 `cap="default"`（`--image-max-h`）、`location`（`--image-location-max-h`）、`remaining`（按自身内容排布、仅受 `--image-error-max-h` 限高，不撑满剩余空间居中），并标记 `data-zoom-cap` 与图片 `data-zoom-img`，`zoomable` 开启点击放大；`ImageLightbox` 供附件等独立入口复用全屏毛玻璃灯箱（Esc 或点击遮罩关闭）。
  - `RoleAvatar`：七个制作组职务（`producer / archivist / writer / reviewer / director / painter / art_supervisor`）到 J 组哑光小生物占位头像的静态纯展示映射，提供 `sm`（24px）/ `md`（32px）/ `lg` 三档圆形头像（`--radius-full`）。
- **`data` 数据原语规格**：
  - `ChapterNav`：全产品唯一卷/章/场三级目录（`volumes`、`activeChapterId`、`activeSceneId`、`expandedChapterIds`），`activeChapterId` 变化时自动滚入可见区并展开所属卷，支持可选卷折叠（`collapsibleVolumes`）、章节原样权威编号 `numberLabel`、不参与改编标记 `excluded`、多选（`selectable` / `selectedChapterIds`）、扩展槽（`renderExtra` / `renderActions` / `renderDetail`）、`divided` 章节行间 1px `--hairline` 分隔线与虚拟滚动窗口；卷标题 13px（`--text-13`）灰字，弱化文字（卷元信息、场次号/图标/元信息、排除行）一律 `--color-on-surface-variant`（≥4.5:1）、不叠透明度。
  - `VolumeList`：制作台左列分卷列表，每卷含发布进度（`publishedCount / totalCount`）、待确认数（`pendingCount`）与嵌套作品导航 `works`（仅在 `activeVolumeId` 命中且 `works.length > 1` 时展开）。
  - `NeedGrid`：「需要你」待处理事项网格，卡片组合 `RoleAvatar`、职务名与标题/说明，支持 `urgent` 错误色强调；多卡以 `auto-fit` 铺满整行，单卡限宽 `--pane-w-420` 避免宽屏拉成通栏。
  - `KpiGrid`：指标卡网格（`auto-fit` 列），每卡仅标签 / 数值 / 明细三层文字，无彩色顶条。用量图表直接点指标卡切换，选中态以描边和 `aria-pressed` 标明，不再并列选择框。
  - `SeriesChart`：多系列用量图表（`kind="bar | stacked-bar | line"`，全宽 × `--chart-h`），系列色按序严格映射 `--c1..--c6`，悬停预览桶位读数，点击/键盘聚焦钉住；图例色块为 2–3px 圆角方块（`calc(var(--radius-tag) / 2)`），不用正圆避免误读为状态圆点。
  - `DataTable`：通用数据表，支持 `align="start | end"`、`numeric` 等宽数字、客户端可排序表头（`sortable` / `sortValue` 与 `aria-sort`）以及窄口横向 `ScrollArea` 收纳。
  - `SortableList`（与 `SortableDragHandle`）：统一指针拖动与键盘排序列表，拖动让位并通过 `onReorder(nextItems, fromIndex, toIndex)` 回传新顺序。
  - `SelectionToolbar`：选区与多选操作栏，`mode="floating"` 为文本选区坐标浮条（`x / y` 视口边界避让），`mode="batch"` 为列表批量操作条（`count` / `onClear`）。
  - `Citation`：原文位置跳转引用按钮，可选附带一行静默摘录 `excerpt`。
- **`feedback` 反馈与浮层原语规格**：
  - `ModelPreflightBanner`：使用调用方给出的预检摘要、可选的折叠明细与设置操作。制作台按实际问题进入本作设置、对应职务或模型设置。
  - `LoadingState`：整页等待配置时使用带状态文案的加载指示，默认延迟 150ms，避免快速读取时闪烁。
  - `Modal`（导出别名 `Dialog`）：居中模态框，内置 `ScrollArea` 与进出场动画，提供 `confirm / compact / input / default / wide / picker` 六档语义宽度（`picker` 对应 `--modal-picker-w: 840px`，采用无内边距双列分栏壳以便左右列各自独立滚动），全产品仅用于系列选择等必须中断的模态场景。
  - `Drawer`：侧滑抽屉，支持 `mode="overlay"`（遮罩覆盖层，可选 `closeOnScrim`）与 `mode="inline"`（流内侧栏）共用同一套壳、标题栏与 `ScrollArea`。
  - `Popover`：锚点浮层（`anchorRef`、`placement="bottom-start | bottom-end | top-start | top-end | right-start"`），提供 `size="notifications"`（380px × ≤70vh 铃铛通知浮层）、`source`（400px 原文引用浮层）与 `auto` 三档；通知采用 `right-start`、`boundaryRef` 对齐侧栏右缘，顶边沿用锚点，正文默认由带内边距的 `ScrollArea` 承载；`closeLabel` 在页头右侧渲染关闭图标按钮，`footerAlign="center"` 居中底栏（如「全部标为已读」），暗色下浮层材质 `--surface-overlay`。
  - `NoticeGroup` 与 `NoticeRow`：铃铛通知浮层内按作品分组的通知列表——`NoticeGroup` 组头放 28px 封面、作品名与 `--color-error` 待处理数，组间以 1px `--hairline` 分隔，`resolvedLabel` + `resolvedChildren` 以 `<details>` 渲染「已处理」折叠区；`NoticeRow` 每行最小高 `--kv-row-h`（44px）透明底、悬停 `--accent-wash`，前置 24px `RoleAvatar` 或自定义 `leading`，标题最多两行且保留完整可访问名称，时间独立显示；`unread` 仅微调字重 500（无状态圆点），`resolved` 弱化。
  - `ConfirmBar`：页内横条确认控件（左 `message` / `detail`，右 `extra` + 取消/确认按钮，支持 `busy` 加载态与 `danger` 危险变体）。
- **`chat` 会话原语规格**：
  - `ChatPanel`：右侧不透明实底覆盖面板，支持左缘调宽、同底色最大化（正文限宽 `--chat-max-content` 居中，滚动条靠面板右缘）、内联预览和舞台顶距适配。左上头像悬停轻微放大，点击切换成员。右侧「切换会话」顶部提供「＋ 新建会话」，下面只列当前成员在本作中的独立会话，不混入单条发言。Esc 先关闭最上层菜单。
  - `MessageList`：模型回复为左侧纸面气泡，用户消息为右侧主色气泡。两侧均可选择和复制文字，流式与完成态使用同一套 Markdown 排版。表格、代码块独立横向滚动。连续思考、工具和常规进展合为无底色折叠组，组内按项查看；有公开思考摘要才可展开阅读，仅有用时不重复展示毫秒。交接行显示双方头像、动作和概述。仅决定、成果和需要处理的异常使用卡片。上翻时新消息不抢位置。
  - 工具详情：收起时只显示操作、对象和数量或状态，不摘录思考正文。分卷大纲以短概述和可展开的章名列表呈现；制作流程先列状态和确认要求，完整步骤与设置按需查看。长文在标题下方单栏通读，不塞进键值表。
  - `SessionListItem`：成员列表以头像、职务辨认成员；制作会话以任务和对象为标题，手动新建的会话按首次发言命名。按更新时间倒序，已完成会话仍可打开。`[data-active="true"]` 使用 `--color-surface-container-highest` 高亮底色、1px `--hairline` 内描边与 700 字重标题。
  - `Composer`：会话输入条，支持 `variant="default"`（面板卡片）与 `variant="dock"`（工作台底部一体式单行 `--surface-sunken` 输入条，可配 `leading` / `extraActions` / `showAttach`）；单行起自增长至 `--composer-max-h`（168px），`expanded` 在面板内向上展开 ≤ 50% 高且不推移面板边界；内置 `ContextChips`、`AttachmentStrip`、图片粘贴/选文件与 `OverlayScrollbar`，支持 `Enter` 发送、`Shift+Enter` 换行及输入法组合态保护。
  - `ContextChips` 与 `AttachmentStrip`：`ContextChips` 用 `FocusChip` 逐项渲染输入条上方可移除的定位标签（`--radius-tag`，可选 `kind` 分类前缀）；`AttachmentStrip` 为固定 64px（`--tile-strip-h`）方格缩略图条，悬停/键盘聚焦浮出移除按钮，支持 `onPreview` 点击预览。
  - `DecisionCard` 与 `ActionCard`：`DecisionCard` 为门禁/提案决策卡（`StatusTag` 按状态传 `statusTone` 区分着色 + 回执 `receipt` + 外部操作 `actions`）；`ActionCard` 为纯展示交付动作卡（`originLabel` + 文字前后差异 `beforeText / afterText` 或预览图 `beforeImage / afterImage`，单图模式自适应高度贴合 `--radius-media-tile` 圆角且上限 `--compare-image-h`），不含撤销/还原控件。
- **`compare` 比较与影响原语规格**：
  - `CandidateCompare`：重画候选对比卡片网格（`auto-fill` 最小列宽 `--compare-card-min-w` 440px，支持 `layout="single"` 单卡通栏详情态、`footer` 卡底扩展区与 `zoomable` 灯箱放大），图框跟随素材比例 `aspect="portrait | expression | scene"`（3:4 / 1:1 / 16:9）、限高 `--compare-image-h`（220px），当前图与候选图并排；单图失败态保持同档宽度不铺满卡宽，失败文字只显示一次；选中高对比外圈 + 右上勾标及图下标签（不叠图），键盘焦点在按钮层显示独立焦点环而不覆盖选中描边，含 `pending / running / failed` 状态与重试。
  - `ImpactList`：上游改动影响范围与逐项处置列表，支持 `tone="sunken | raised"`（置于 sunken 右列内采用 `raised` 防止沉中沉），展示受影响项标题、类别标签（`tone="neutral | warning | danger"`）、受影响数量，并通过 `SegmentedTabs` 切换逐项处置策略（`dispositions` / `onDispositionChange`）。

### 2. 样式三层分工与门禁

样式代码严格分三层，禁止跨层越权：

1. **`packages/ui/src/styles/`**（`tokens.css`、`base.css`、`shell.css`）：只放置 Design Tokens、字体声明、全局重置、原生滚动条屏蔽、`prefers-reduced-motion` 全局收敛与通用工具类。
2. **`packages/ui/src/kit/**/*.module.css`**：每个 kit 原语的独立 CSS Module，样式值全部取自 `tokens.css`。
3. **`packages/ui/src/features/**` 与 `shell/**`**：只编写局部排版（如文本流、表格内部对齐、组合间距），严禁重新定义版面模板或原语样式，严禁以 `:global` 或后代选择器覆盖 kit 原语内部结构，严禁在 JSX `style` 属性内写间距、颜色、字号或尺寸。

自动化样式与架构门禁（在现有颜色禁令、`radius-token-only`、`no-native-scrollbar`、`no-pill-radius-full`、`no-status-dot`、`no-solid-input-focus-outline`、`no-transition-all`、`no-raw-spacing-or-font-size-px`、`no-font-weight-600`、`no-native-ui-control`、`no-inline-ui-style` 基础上执行四条新门禁）：

1. **`novelive/no-literal-layout-dimension`**：`width`、`height`、`min-*`、`max-*`、`flex-basis`、`grid-template-columns`、`aspect-ratio` 中除 `0`、`100%`、`auto`、`fr`、`minmax(0,…)` 外的尺寸必须取自 Token（`repeat()`、`minmax()`、`calc()`、`min()` 内部数值同样取 Token）。
2. **`novelive/no-kit-style-override`**：禁止 `features/**`、`shell/**` 新增或重定义版面模板类与原语类，禁止覆盖 kit 内部选择器。
3. **`novelive/kit-import-only` 与 `novelive/no-kit-ipc`**：`features/**` 与 `shell/**` 只能从 `kit` 统一出口导入原语，禁止深层路径导入；`novelive/no-kit-ipc` 为永久不可豁免规则，禁止 kit 导入 `window.novelive` 或 `@novelive/creator/contract` 运行时命令。
4. **原语使用率与文件行数**：`kit/index.ts` 导出的原语必须在真实屏幕中直接或经组合原语使用，开发画廊、测试和未挂载的代码均不计入；单个源文件不超过 1500 行；门禁豁免清单保持为空。

### 3. 新增 Token 速查表（`styles/tokens.css`）

| 类别 | Token 名 | 值 | 用途 |
| --- | --- | --- | --- |
| 媒体圆角 | `--radius-media-hero` | `var(--radius-card)`（16px） | 主图、大图预览 |
| 媒体圆角 | `--radius-media-tile` | `var(--radius-inset)`（12px） | 固定图格、立绘、场景、画风样张 |
| 媒体圆角 | `--radius-media-thumb` | `var(--radius-tag)`（6px） | 小封面、微缩图 |
| 内衬圆角 | `--radius-control-inset` | `calc(var(--radius-control) - var(--space-px-3))`（7px） | 分段控件等 10px 容器内激活项 |
| 会话面板 | `--chat-width` / `--chat-gap` / `--chat-max-content` | `392px` / `var(--space-3)` / `820px` | 右侧覆盖面板宽、边距、消息最大宽 |
| 外壳与浮层 | `--sidebar-w` / `--popover-notifications-w` / `--popover-notifications-max-h` / `--search-open-w` | `248px` / `380px` / `70vh` / `240px` | 侧栏、铃铛浮层、页头展开搜索 |
| 选择弹窗 | `--modal-picker-w` | `840px` | 「加入已有系列」双列选择模态框宽 |
| 固定图格 | `--tile-expression` / `--tile-grid-cell` | `120px` / `120px` | 表情格、通用图格列基宽 |
| 固定图格 | `--tile-portrait-w` / `--tile-portrait-h` | `180px` / `240px` | 角色立绘 |
| 固定图格 | `--tile-scene-w` / `--tile-scene-h` | `240px` / `135px` | 场景、画风样张、插图画廊（16:9） |
| 固定图格 | `--tile-look-w` / `--tile-look-h` | `90px` / `120px` | 造型缩略图 |
| 固定图格 | `--tile-style-w` / `--tile-style-h` | `120px` / `90px` | 新建作品画风选择格 |
| 固定图格 | `--tile-redraw-w` / `--tile-redraw-h` | `160px` / `120px` | 重画范围选择格（4:3） |
| 固定图格 | `--tile-strip-h` / `--tile-cover-w` / `--tile-cover-notice-w` / `--tile-avatar-sm` / `--tile-avatar-md` | `64px` / `32px` / `28px` / `24px` / `32px` | 画面条、小封面、通知封面、成员头像 |
| 主图与对比 | `--image-max-h` / `--image-location-max-h` / `--image-error-max-h` | `min(420px, 45vh)` / `min(360px, 40vh)` / `calc(100vh - 360px)` | 常规主图、地点主图、出错大图 |
| 卡片网格 | `--library-card-min-w` / `--compare-card-min-w` / `--compare-image-h` | `360px` / `440px` / `220px` | 书库卡、重画候选比较卡与图高 |
| 工作台列宽 | `--pane-w-240` / `260` / `280` / `300` / `320` / `340` / `420` | `240px`–`420px` | 对应别名 `--pane-w-index` / `error-actions` / `nav` / `aside` / `inspector` / `export` / `form` |
| 阅读与看板 | `--reading-w-720` / `760` / `820` / `880`、`--board-w` | `720px` / `760px` / `820px` / `880px`、`1120px` | 原文、表单、剧本、画风阅读宽与看板宽 |
| 行高与控件 | `--row-h` / `--kv-row-h` / `--kv-label-w` / `--kv-label-w-wide` / `--chapter-row-h` / `--chapter-num-w` / `--compact-head-h` | `52px` / `44px` / `88px` / `140px` / `52px` / `22px` / `64px` | 列表行、标签值行、章节行、紧凑页头 |
| 控件尺寸 | `--control-h` / `--control-h-sm` / `--control-h-tab` / `--icon-btn-size` / `--icon-btn-header-size` / `--nav-row-h` | `34px` / `28px` / `26px` / `32px` / `34px` / `40px` | 按钮、分段项、图标按钮、导航行 |
| 表单与状态 | `--empty-icon-size` / `--progress-h` / `--progress-h-sm` / `--toggle-w` / `--toggle-h` / `--toggle-knob` / `--checkbox-size` / `--radio-size` / `--color-swatch-size` / `--slider-track-h` / `--stepper-dot-size` / `--stepper-line-h` / `--file-drop-min-h` | `56px` / `6px` / `4px` / `38px` / `22px` / `16px` / `16px` / `16px` / `20px` / `4px` / `24px` / `1px` / `120px` | 空态、进度条、开关、选框、滑杆、步骤条、流程轨、拖放区 |
| 剧本讨论 | `--script-discussion-directory-h` | `35%` | 小于 1440px 且讨论面板已打开时，目录改排到编辑区上方，占工作台可用高度的 35% |
| 图表与输入 | `--composer-max-h` / `--chart-h` / `--window-btn-w` | `168px` / `300px` / `46px` | 输入框自增长上限、用量图表高、窗口按钮宽 |
| 系列与渐隐 | `--c1`…`--c6`（`--series-lightness`）、`--scroll-fade-size`（`--fade-top` / `--fade-bottom`） | `0.58`（亮）/ `0.72`（暗）、`16px` | 图表系列色、滚动区上下渐隐 |

## 相关文档

界面交互流程见 [界面与流程](./docs/ux.md)，产品范围与定位见 [Novelive 产品概述](./docs/product.md)，作品格式与播放器自定义样式见 [作品格式与工程](./docs/work-format.md)。
