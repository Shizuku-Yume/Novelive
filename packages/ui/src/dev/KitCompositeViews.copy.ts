import type { CrewRoleId } from '../kit'

/**
 * KitCompositeViews 共享结构数据 + 四语文案（zh-CN / zh-TW / en / ja）：
 * 全部取材自「雾港来信」小说改编语境，不含内部字段名、错误码、工具名或货币单位。
 */

export type GalleryLang = 'zh-CN' | 'zh-TW' | 'en' | 'ja'

export const CHART_DAYS = [
	'06-08',
	'06-09',
	'06-10',
	'06-11',
	'06-12',
	'06-13',
	'06-14',
] as const

export const NOTICE_GROUPS_SPEC = [
	{
		workKey: 'fogport' as const,
		pending: [
			{ id: 'n1', role: 'painter' as CrewRoleId },
			{ id: 'n2', role: 'writer' as CrewRoleId },
		],
		resolved: [
			{ id: 'r1', role: 'director' as CrewRoleId },
			{ id: 'r2', role: 'art_supervisor' as CrewRoleId },
		],
	},
	{
		workKey: 'northshore' as const,
		pending: [{ id: 'n3', role: 'archivist' as CrewRoleId }],
		resolved: [{ id: 'r3', role: 'reviewer' as CrewRoleId }],
	},
] as const

export const VOLUME_SPECS = [
	{
		volumeId: 'vol-1',
		publishedCount: 4,
		totalCount: 6,
		pendingCount: 2,
		workIds: ['w-main', 'w-pilot'] as const,
	},
	{
		volumeId: 'vol-2',
		publishedCount: 1,
		totalCount: 6,
		pendingCount: 1,
		workIds: ['w-vol2-draft', 'w-vol2-art'] as const,
	},
] as const

export const NEED_SPECS: readonly {
	id: string
	role: CrewRoleId
	urgent?: boolean
}[] = [
	{ id: 'need-1', role: 'painter', urgent: true },
	{ id: 'need-2', role: 'writer' },
	{ id: 'need-3', role: 'art_supervisor' },
]

export const CHAPTER_SPECS = [
	{
		chapterId: 'ch-1',
		volIndex: 0 as const,
		numberLabel: '01',
		statusTone: 'success' as const,
		sceneIds: ['sc-1-1', 'sc-1-2', 'sc-1-3'] as const,
	},
	{
		chapterId: 'ch-2',
		volIndex: 0 as const,
		numberLabel: '02',
		statusTone: 'danger' as const,
		sceneIds: ['sc-2-1', 'sc-2-2'] as const,
	},
	{
		chapterId: 'ch-3',
		volIndex: 0 as const,
		numberLabel: '03',
		statusTone: 'neutral' as const,
		sceneIds: [] as const,
	},
	{
		chapterId: 'ch-4',
		volIndex: 1 as const,
		numberLabel: '04',
		statusTone: 'accent' as const,
		sceneIds: ['sc-4-1', 'sc-4-2'] as const,
	},
	{
		chapterId: 'ch-5',
		volIndex: 1 as const,
		numberLabel: '05',
		statusTone: 'neutral' as const,
		sceneIds: ['sc-5-1', 'sc-5-2'] as const,
	},
] as const

export const SORTABLE_SPECS = [
	{ id: 'sort-1', code: '01' },
	{ id: 'sort-2', code: '02' },
	{ id: 'sort-3', code: '03' },
	{ id: 'sort-4', code: '04' },
] as const

export const KPI_SPECS = [
	{ id: 'calls', value: '1,284', accentIndex: 1 as const },
	{ id: 'input', value: '3.42M', accentIndex: 2 as const },
	{ id: 'output', value: '896K', accentIndex: 3 as const },
	{ id: 'cache', value: '2.18M', accentIndex: 4 as const },
	{ id: 'images', value: '412', accentIndex: 5 as const },
] as const

export const CHART_SERIES_SPECS = [
	{ id: 'script', values: [42, 58, 51, 67, 74, 63, 79] },
	{ id: 'portrait', values: [24, 31, 29, 38, 44, 36, 48] },
	{ id: 'scene', values: [18, 22, 26, 30, 28, 34, 39] },
	{ id: 'review', values: [15, 19, 24, 21, 29, 27, 33] },
] as const

export const TABLE_ROW_SPECS = [
	{
		id: 'r1',
		calls: 434,
		input: 1280000,
		output: 392000,
		cache: 860000,
		images: 0,
	},
	{
		id: 'r2',
		calls: 250,
		input: 640000,
		output: 118000,
		cache: 420000,
		images: 248,
	},
	{
		id: 'r3',
		calls: 197,
		input: 590000,
		output: 96000,
		cache: 370000,
		images: 164,
	},
	{
		id: 'r4',
		calls: 221,
		input: 540000,
		output: 174000,
		cache: 310000,
		images: 0,
	},
	{
		id: 'r5',
		calls: 182,
		input: 370000,
		output: 116000,
		cache: 220000,
		images: 0,
	},
] as const

export const COMPARE_SPECS = [
	{ id: 'lin-portrait', aspect: 'portrait' as const },
	{ id: 'harbor-scene', aspect: 'scene' as const },
	{ id: 'lin-expr', aspect: 'expression' as const },
	{ id: 'pier-redraw', aspect: 'scene' as const },
] as const

export const IMPACT_SPECS = [
	{ id: 'imp-1', tone: 'warning' as const, defaultDisposition: 'redraw' },
	{ id: 'imp-2', tone: 'neutral' as const, defaultDisposition: 'keep' },
	{ id: 'imp-3', tone: 'danger' as const, defaultDisposition: 'redraw' },
] as const

export interface CompositeViewsCopy {
	data: {
		workTitle: string
		pageTitle: string
		pageContext: string
		tabDirectory: string
		tabNarrow280: string
		tabScale500: string
		bellLabel: string
		openDialog: string
		openDrawer: string
		showToast: string
		toastMessage: string
		popoverTitle: string
		popoverClose: string
		markAllRead: string
		pendingCount: (n: number) => string
		resolvedLabel: (n: number) => string
		noticeWorks: readonly [string, string]
		noticeItems: Readonly<
			Record<string, readonly [title: string, time: string]>
		>
		toggleSelectMode: string
		doneSelectMode: string
		scriptPreviewHeading: string
		scriptPreviewLines: readonly string[]
		dialogTitle: string
		dialogBody: string
		dialogHint: string
		dialogCancel: string
		dialogConfirm: string
		dialogConfirmed: string
		drawerTitle: string
		drawerSubtitle: string
		drawerKvs: readonly [label: string, value: string][]
		drawerNote: string
		drawerClose: string
		volumesHeading: string
		volumeTitles: readonly string[]
		volumeWorks: readonly (readonly string[])[]
		needHeading: string
		needs: readonly [title: string, detail: string][]
		needSelected: (title: string) => string
		chapterNavHeading: string
		toggleFloating: string
		floatingPolish: string
		floatingAnnotate: string
		floatingClose: string
		batchQueue: string
		batchExclude: string
		splitChapter: string
		toggleExclude: string
		excludedStatus: string
		volMetas: readonly string[]
		chapters: readonly [
			title: string,
			status: string,
			detailNote: string,
			scenes: readonly [title: string, meta: string][],
		][]
		sortableHeading: string
		sortableHint: string
		sortableHandle: string
		sortableScenes: readonly [title: string, meta: string][]
		citationHeading: string
		citationLabel: string
		citationExcerpt: string
		citationIdle: string
		citationJumped: (count: number) => string
		scaleSummary: string
		scaleVolumeTitle: (volIndex: number) => string
		scaleVolumeMeta: string
		scaleChapterTitle: (n: number) => string
		scaleStatusPublished: string
		scaleStatusDraft: string
	}
	usage: {
		pageTitle: string
		parentLabel: string
		chartBar: string
		chartStacked: string
		chartLine: string
		kpis: readonly [label: string, detail: string][]
		chartHeading: string
		seriesLabels: readonly string[]
		tableHeading: string
		cols: readonly [string, string, string, string, string, string]
		rowStages: readonly string[]
		feedbackHeading: string
		bannerWarning: string
		bannerNeutral: string
		confirmMessage: string
		confirmDetail: string
		confirmApply: string
		confirmCancel: string
		confirmIdle: string
		confirmDone: string
		confirmCancelled: string
		loadingHeading: string
		loadingText: string
	}
	compare: {
		pageTitle: string
		pageContext: string
		applySelected: string
		appliedFeedback: (count: number) => string
		currentLabel: string
		candidateLabel: string
		detailLabel: string
		failedStatus: string
		retryLabel: string
		retryingStatus: string
		items: readonly [label: string, meta: string][]
		impactHeading: string
		impactSummary: string
		dispositions: readonly [redraw: string, keep: string, skip: string]
		impacts: readonly [
			title: string,
			kind: string,
			detail: string,
			affected: string,
		][]
	}
	chat: {
		pageTitle: string
		pageContext: string
		openPanel: string
		closePanel: string
		underlayChapter: string
		underlayScene: string
		underlaySpeaker: string
		underlayLine: string
		underlayHint: string
		panelTitle: string
		panelSubtitle: string
		userQuote: string
		userMessage: string
		writerAuthor: string
		writerOrigin: string
		writerStreaming: string
		decisionAuthor: string
		decisionTitle: string
		decisionDetail: string
		decisionPending: string
		decisionApproved: string
		decisionReceipt: string
		decisionApprove: string
		decisionDefer: string
		diffTitle: string
		diffOrigin: string
		diffBeforeLabel: string
		diffAfterLabel: string
		diffBeforeText: string
		diffAfterText: string
		diffSummary: string
		imgTitle: string
		imgOrigin: string
		imgBeforeLabel: string
		imgAfterLabel: string
		imgSummary: string
		failedAuthor: string
		failedText: string
		failedRetried: string
		composerPlaceholder: string
		contextItems: readonly [id: string, kind: string, label: string][]
		initialAttachmentName: string
		previewTitle: string
	}
}

export const COMPOSITE_COPY: Record<GalleryLang, CompositeViewsCopy> = {
	'zh-CN': {
		data: {
			workTitle: '雾港来信',
			pageTitle: '雾港来信 · 制作台',
			pageContext: '第一卷进行中 · 共 12 章',
			tabDirectory: '章节目录',
			tabNarrow280: '剧本目录',
			tabScale500: '500 章性能',
			bellLabel: '通知中心',
			openDialog: '发布确认',
			openDrawer: '章节详情',
			showToast: '发送提示',
			toastMessage: '已保存第一卷章节排期与批注',
			popoverTitle: '通知',
			popoverClose: '关闭通知',
			markAllRead: '全部标为已读',
			pendingCount: (n) => `${n} 待处理`,
			resolvedLabel: (n) => `已处理 · ${n}`,
			noticeWorks: ['雾港来信', '北岸旧信'],
			noticeItems: {
				n1: ['林雾雨夜立绘重画候选已就绪', '3 分钟前'],
				n2: ['第 02 章尾声对白待审阅', '18 分钟前'],
				r1: ['第 01 章三场演出排演完成', '1 小时前'],
				r2: ['灯塔雨夜色板已确认', '3 小时前'],
				n3: ['第 04 章人物关系表已更新', '42 分钟前'],
				r3: ['序章文风核对已通过', '昨天'],
			},
			toggleSelectMode: '批量选择',
			doneSelectMode: '完成选择',
			scriptPreviewHeading: '第 01 章 · 第 02 场 · 灯塔门廊拆信',
			scriptPreviewLines: [
				'海雾漫过门廊石阶，一盏暖灯照亮桌角那枚洇开墨迹的旧信封。',
				'林雾停在门框边听完一声远处的雾笛，才把信纸从封口慢慢抽出。',
				'左列保持 280px 固定宽与非多选态，只展示卷标题、章号、状态词与当前章场次。',
			],
			dialogTitle: '确认发布第一卷试映稿',
			dialogBody:
				'将当前已定稿的章节与对应立绘、场景素材打包为可播放版本。未参与改编的序言与番外会自动跳过。',
			dialogHint: '发布后仍可随时在制作台调整单场演出并重新导出。',
			dialogCancel: '先不发布',
			dialogConfirm: '确认打包',
			dialogConfirmed: '已提交第一卷试映稿打包任务',
			drawerTitle: '第 01 章 · 潮汐与来信',
			drawerSubtitle: '第一卷 · 雾起灯塔 · 共 3 场',
			drawerKvs: [
				['主要角色', '林雾、沈青舟'],
				['灯光基调', '海雾蓝灰配暖灯点缀'],
				['当前场次', '灯塔门廊拆信 · 已定稿'],
			],
			drawerNote:
				'本章承担开篇悬念铺垫：信纸上的旧港邮戳需要特写停留，切入码头回忆前保留半拍雾笛空白。',
			drawerClose: '关闭详情',
			volumesHeading: '分卷目录',
			volumeTitles: ['第一卷 · 雾起灯塔', '第二卷 · 旧港回声'],
			volumeWorks: [
				['正篇剧场版', '首章试映稿'],
				['分场初稿', '场景设定集'],
			],
			needHeading: '需要你',
			needs: [
				['确认林雾灯塔回眸候选图', '重画完成 2 组方案，等你选定最终版本'],
				['审阅第 02 章邮差对白修订', '微调了 4 处语气，更贴合海港夜谈氛围'],
				['核对礁石海岸色板一致性', '黄昏与雨夜两套背景已对齐明暗层级'],
			],
			needSelected: (title) => `正在查看待处理项：${title}`,
			chapterNavHeading: '卷章与场次目录',
			toggleFloating: '选区浮条预览',
			floatingPolish: '交给编剧润色',
			floatingAnnotate: '记入审阅批注',
			floatingClose: '收起',
			batchQueue: '加入制作队列',
			batchExclude: '标记仅参考',
			splitChapter: '拆分章节',
			toggleExclude: '切换是否参与改编',
			excludedStatus: '不参与改编',
			volMetas: ['3 章 · 5 场', '2 章 · 4 场'],
			chapters: [
				[
					'潮汐与来信',
					'已发布',
					'编剧与导演已合稿，保留信封特写镜头。',
					[
						['雾中码头泊船', '外景 · 夜'],
						['灯塔门廊拆信', '内景 · 暖灯'],
						['旧港地图比对', '特写 · 道具'],
					],
				],
				[
					'夜航船票',
					'待确认',
					'待确认售票厅人物站位与台词停顿。',
					[
						['港口售票窗', '内景 · 细雨'],
						['长堤告别', '外景 · 雾夜'],
					],
				],
				[
					'作者后记 · 旧港地理考',
					'不参与改编',
					'仅供资料员参考背景年份，不生成演出场次。',
					[],
				],
				[
					'礁石钟楼',
					'制作中',
					'画师正在细化钟楼远景海雾层次。',
					[
						['退潮石阶', '外景 · 晨雾'],
						['钟楼残页', '内景 · 逆光'],
					],
				],
				[
					'回信未寄',
					'草稿',
					'等待上一章定稿后衔接情感弧线。',
					[
						['旧书店窗边', '内景 · 阴天'],
						['海面微光', '外景 · 黎明'],
					],
				],
			],
			sortableHeading: '场次顺序调整',
			sortableHint: '支持拖动手柄或聚焦手柄后按 Alt 加方向键重排。',
			sortableHandle: '调整场次顺序',
			sortableScenes: [
				['雾中码头泊船', '外景 · 18 秒'],
				['灯塔门廊拆信', '内景 · 32 秒'],
				['旧港地图比对', '特写 · 14 秒'],
				['雾笛声中远眺', '尾镜 · 12 秒'],
			],
			citationHeading: '原文出处跳转',
			citationLabel: '原文 · 第 01 章 第 14 段',
			citationExcerpt:
				'信封边角带着海盐潮气，旧灯塔邮戳的墨迹早已洇开在米白纸页上。',
			citationIdle: '点击上方引用卡片定位原文章节段落',
			citationJumped: (count) =>
				`已定位至原文第 01 章 第 14 段（第 ${count} 次跳转）`,
			scaleSummary: '共 5 卷 · 500 章（虚拟滚动窗口化渲染）',
			scaleVolumeTitle: (v) => `第 ${v} 卷 · 雾港长卷`,
			scaleVolumeMeta: '100 章',
			scaleChapterTitle: (n) =>
				`第 ${String(n).padStart(3, '0')} 章 · 潮信与旧港纪事`,
			scaleStatusPublished: '已发布',
			scaleStatusDraft: '待制作',
		},
		usage: {
			pageTitle: '模型用量',
			parentLabel: '返回制作台',
			chartBar: '分组柱状',
			chartStacked: '堆叠柱状',
			chartLine: '趋势折线',
			kpis: [
				['调用次数', '近 7 天累计'],
				['输入词元', '含上下文与设定集'],
				['输出词元', '剧本与审校文本'],
				['缓存读取', '命中率 64%'],
				['生成图片', '立绘、表情与背景'],
			],
			chartHeading: '近 7 日各制作环节调用分布',
			seriesLabels: ['编剧脚本', '角色立绘', '场景重绘', '审校润色'],
			tableHeading: '分环节用量明细',
			cols: [
				'制作环节',
				'调用次数',
				'输入词元',
				'输出词元',
				'缓存读取',
				'图片张数',
			],
			rowStages: [
				'编剧 · 分场与对白',
				'画师 · 角色立绘与表情',
				'画师 · 场景与氛围重绘',
				'审阅 · 连贯性核对',
				'资料员 · 世界观摘录',
			],
			feedbackHeading: '提示横幅、确认条与加载占位',
			bannerWarning:
				'画师并发队列接近上限，建议优先确认已生成的重画候选再启动下一批。',
			bannerNeutral: '所有统计仅计量调用次数、词元与图片张数，不包含计费估算。',
			confirmMessage: '应用本次风格校准到第一卷剩余 4 个未定稿场景',
			confirmDetail: '已发布的第 01 章不会被改动，确认后立即加入队列。',
			confirmApply: '确认应用',
			confirmCancel: '暂不应用',
			confirmIdle: '等待确认风格校准操作',
			confirmDone: '已确认应用风格校准',
			confirmCancelled: '已取消本次风格校准',
			loadingHeading: '加载占位示例',
			loadingText: '正在同步最新章节用量明细…',
		},
		compare: {
			pageTitle: '重画候选比较',
			pageContext: '雾港来信 · 4 项素材待核对',
			applySelected: '采用已选方案',
			appliedFeedback: (count) => `已选定 ${count} 项候选方案`,
			currentLabel: '当前版本',
			candidateLabel: '新生成候选',
			detailLabel: '查看设定',
			failedStatus: '本次重绘连接中断',
			retryLabel: '重新生成',
			retryingStatus: '已重新加入重绘队列…',
			items: [
				['林雾 · 雨夜风衣立绘', '立绘 · 3:4'],
				['雾港码头 · 暮色长堤', '场景 · 16:9'],
				['林雾 · 读信微怔表情', '表情 · 1:1'],
				['礁石灯塔 · 暴风夜远景', '场景 · 16:9'],
			],
			impactHeading: '联动影响预览',
			impactSummary: '共影响 3 处已关联资产，请逐项决定处置方式',
			dispositions: ['同步重绘', '保留现版', '暂缓处理'],
			impacts: [
				[
					'第 01 章 · 灯塔门廊拆信',
					'演出场景',
					'引用了林雾雨夜风衣立绘作为主镜头人物',
					'涉及 3 场',
				],
				[
					'第 02 章 · 长堤告别',
					'背景复用',
					'复用雾港码头暮色长堤夜景底图',
					'涉及 2 场',
				],
				[
					'第一卷 · 试映封面图',
					'关键封面',
					'直接裁切自林雾主立绘与灯塔远景',
					'涉及 1 项',
				],
			],
		},
		chat: {
			pageTitle: '演出舞台 · 会话协作',
			pageContext: '雾港来信 · 第 01 章 第 02 场',
			openPanel: '打开制片会话',
			closePanel: '收起制片会话',
			underlayChapter: '第一卷 · 第 01 章 · 灯塔门廊拆信',
			underlayScene: '外景转内景 · 暖灯照亮潮湿信封',
			underlaySpeaker: '林雾',
			underlayLine:
				'这枚旧灯塔邮戳比我离开港口那年还要早三个冬天，寄信人却没有留下署名。',
			underlayHint: '右侧悬浮会话面板覆盖其上，不挤压舞台内容宽度。',
			panelTitle: '制片人',
			panelSubtitle: '协助调度编剧与画师处理本章改动',
			userQuote: '灯塔门廊的雾气再浓一点，保留林雾侧脸轮廓',
			userMessage: '帮我把第二场的开场描写收紧两句，再重绘一版灯塔远景氛围。',
			writerAuthor: '编剧',
			writerOrigin: '流程派发',
			writerStreaming: '正在收紧门廊拆信时的环境停顿，保留雾笛声作为转场节拍…',
			decisionAuthor: '制片人',
			decisionTitle: '确认将灯塔夜景改为主暖辅冷配色',
			decisionDetail: '确认后会同步通知画师更新第 01 章与第 02 章共享底图。',
			decisionPending: '待确认',
			decisionApproved: '已同意',
			decisionReceipt: '已执行 · 2 项场景设定已更新',
			decisionApprove: '同意方案',
			decisionDefer: '稍后再定',
			diffTitle: '第 01 章第 02 场开场旁白已修订',
			diffOrigin: '制片介入',
			diffBeforeLabel: '修改前',
			diffAfterLabel: '修改后',
			diffBeforeText:
				'门廊外的海雾缓缓飘进屋里，灯光照在桌上的信封上，显得有些昏暗。',
			diffAfterText:
				'海雾漫过门廊石阶，一盏暖灯只照亮桌角那枚洇开墨迹的旧信封。',
			diffSummary: '精简了重复修饰词，突出信封与旧邮戳视觉焦点。',
			imgTitle: '灯塔远景氛围重绘已完成',
			imgOrigin: '画师交付',
			imgBeforeLabel: '重绘前',
			imgAfterLabel: '重绘后',
			imgSummary: '抬高海面反光与雾层纵深，保留建筑轮廓比例不变。',
			failedAuthor: '画师',
			failedText: '礁石海岸特写图生成超时，点击下方按钮可继续重试。',
			failedRetried: '已重新提交礁石海岸特写图生成任务。',
			composerPlaceholder: '告诉制片人想调整的剧情或画面，可直接粘贴参考图…',
			contextItems: [
				['ctx-ch', '章节', '第 01 章 · 潮汐与来信'],
				['ctx-art', '立绘', '林雾 · 雨夜风衣'],
			],
			initialAttachmentName: '灯塔构图参考图',
			previewTitle: '参考图片预览',
		},
	},
	'zh-TW': {
		data: {
			workTitle: '霧港來信',
			pageTitle: '霧港來信 · 製作台',
			pageContext: '第一卷進行中 · 共 12 章',
			tabDirectory: '章節目錄',
			tabNarrow280: '劇本目錄',
			tabScale500: '500 章效能',
			bellLabel: '通知中心',
			openDialog: '發布確認',
			openDrawer: '章節詳情',
			showToast: '發送提示',
			toastMessage: '已儲存第一卷章節排期與批註',
			popoverTitle: '通知',
			popoverClose: '關閉通知',
			markAllRead: '全部標為已讀',
			pendingCount: (n) => `${n} 待處理`,
			resolvedLabel: (n) => `已處理 · ${n}`,
			noticeWorks: ['霧港來信', '北岸舊信'],
			noticeItems: {
				n1: ['林霧雨夜立繪重畫候選已就緒', '3 分鐘前'],
				n2: ['第 02 章尾聲對白待審閱', '18 分鐘前'],
				r1: ['第 01 章三場演出排演完成', '1 小時前'],
				r2: ['燈塔雨夜色板已確認', '3 小時前'],
				n3: ['第 04 章人物關係表已更新', '42 分鐘前'],
				r3: ['序章文風核對已通過', '昨天'],
			},
			toggleSelectMode: '批次選擇',
			doneSelectMode: '完成選擇',
			scriptPreviewHeading: '第 01 章 · 第 02 場 · 燈塔門廊拆信',
			scriptPreviewLines: [
				'海霧漫過門廊石階，一盞暖燈照亮桌角那枚洇開墨跡的舊信封。',
				'林霧停在門框邊聽完一聲遠處的霧笛，才把信紙從封口慢慢抽出。',
				'左列維持 280px 固定寬與非多選態，僅展示卷標題、章號、狀態詞與目前章場次。',
			],
			dialogTitle: '確認發布第一卷試映稿',
			dialogBody:
				'將目前已定稿的章節與對應立繪、場景素材打包為可播放版本。未參與改編的序言與番外會自動略過。',
			dialogHint: '發布後仍可隨時在製作台調整單場演出並重新匯出。',
			dialogCancel: '先不發布',
			dialogConfirm: '確認打包',
			dialogConfirmed: '已提交第一卷試映稿打包任務',
			drawerTitle: '第 01 章 · 潮汐與來信',
			drawerSubtitle: '第一卷 · 霧起燈塔 · 共 3 場',
			drawerKvs: [
				['主要角色', '林霧、沈青舟'],
				['燈光基調', '海霧藍灰配暖燈點綴'],
				['目前場次', '燈塔門廊拆信 · 已定稿'],
			],
			drawerNote:
				'本章承擔開篇懸念鋪墊：信紙上的舊港郵戳需要特寫停留，切入碼頭回憶前保留半拍霧笛空白。',
			drawerClose: '關閉詳情',
			volumesHeading: '分卷目錄',
			volumeTitles: ['第一卷 · 霧起燈塔', '第二卷 · 舊港回聲'],
			volumeWorks: [
				['正篇劇場版', '首章試映稿'],
				['分場初稿', '場景設定集'],
			],
			needHeading: '需要你',
			needs: [
				['確認林霧燈塔回眸候選圖', '重畫完成 2 組方案，等你選定最終版本'],
				['審閱第 02 章郵差對白修訂', '微調了 4 處語氣，更貼合海港夜談氛圍'],
				['核對礁石海岸色板一致性', '黃昏與雨夜兩套背景已對齊明暗層級'],
			],
			needSelected: (title) => `正在檢視待處理項：${title}`,
			chapterNavHeading: '卷章與場次目錄',
			toggleFloating: '選區浮條預覽',
			floatingPolish: '交給編劇潤飾',
			floatingAnnotate: '記入審閱批註',
			floatingClose: '收合',
			batchQueue: '加入製作佇列',
			batchExclude: '標記僅參考',
			splitChapter: '拆分章節',
			toggleExclude: '切換是否參與改編',
			excludedStatus: '不參與改編',
			volMetas: ['3 章 · 5 場', '2 章 · 4 場'],
			chapters: [
				[
					'潮汐與來信',
					'已發布',
					'編劇與導演已合稿，保留信封特寫鏡頭。',
					[
						['霧中碼頭泊船', '外景 · 夜'],
						['燈塔門廊拆信', '內景 · 暖燈'],
						['舊港地圖比對', '特寫 · 道具'],
					],
				],
				[
					'夜航船票',
					'待確認',
					'待確認售票廳人物站位與台詞停頓。',
					[
						['港口售票窗', '內景 · 細雨'],
						['長堤告別', '外景 · 霧夜'],
					],
				],
				[
					'作者後記 · 舊港地理考',
					'不參與改編',
					'僅供資料員參考背景年份，不產生演出場次。',
					[],
				],
				[
					'礁石鐘樓',
					'製作中',
					'畫師正在細化鐘樓遠景海霧層次。',
					[
						['退潮石階', '外景 · 晨霧'],
						['鐘樓殘頁', '內景 · 逆光'],
					],
				],
				[
					'回信未寄',
					'草稿',
					'等待上一章定稿後銜接情感弧線。',
					[
						['舊書店窗邊', '內景 · 陰天'],
						['海面微光', '外景 · 黎明'],
					],
				],
			],
			sortableHeading: '場次順序調整',
			sortableHint: '支援拖動手柄或聚焦手柄後按 Alt 加方向鍵重排。',
			sortableHandle: '調整場次順序',
			sortableScenes: [
				['霧中碼頭泊船', '外景 · 18 秒'],
				['燈塔門廊拆信', '內景 · 32 秒'],
				['舊港地圖比對', '特寫 · 14 秒'],
				['霧笛聲中遠眺', '尾鏡 · 12 秒'],
			],
			citationHeading: '原文出處跳轉',
			citationLabel: '原文 · 第 01 章 第 14 段',
			citationExcerpt:
				'信封邊角帶著海鹽潮氣，舊燈塔郵戳的墨跡早已洇開在米白紙頁上。',
			citationIdle: '點擊上方引用卡片定位原文章節段落',
			citationJumped: (count) =>
				`已定位至原文第 01 章 第 14 段（第 ${count} 次跳轉）`,
			scaleSummary: '共 5 卷 · 500 章（虛擬捲動視窗化渲染）',
			scaleVolumeTitle: (v) => `第 ${v} 卷 · 霧港長卷`,
			scaleVolumeMeta: '100 章',
			scaleChapterTitle: (n) =>
				`第 ${String(n).padStart(3, '0')} 章 · 潮信與舊港紀事`,
			scaleStatusPublished: '已發布',
			scaleStatusDraft: '待製作',
		},
		usage: {
			pageTitle: '模型用量',
			parentLabel: '返回製作台',
			chartBar: '分組長條',
			chartStacked: '堆疊長條',
			chartLine: '趨勢折線',
			kpis: [
				['呼叫次數', '近 7 天累計'],
				['輸入詞元', '含上下文與設定集'],
				['輸出詞元', '劇本與審校文本'],
				['快取讀取', '命中率 64%'],
				['產生圖片', '立繪、表情與背景'],
			],
			chartHeading: '近 7 日各製作環節呼叫分佈',
			seriesLabels: ['編劇腳本', '角色立繪', '場景重繪', '審校潤飾'],
			tableHeading: '分環節用量明細',
			cols: [
				'製作環節',
				'呼叫次數',
				'輸入詞元',
				'輸出詞元',
				'快取讀取',
				'圖片張數',
			],
			rowStages: [
				'編劇 · 分場與對白',
				'畫師 · 角色立繪與表情',
				'畫師 · 場景與氛圍重繪',
				'審閱 · 連貫性核對',
				'資料員 · 世界觀摘錄',
			],
			feedbackHeading: '提示橫幅、確認條與載入佔位',
			bannerWarning:
				'畫師併發佇列接近上限，建議優先確認已產生的重畫候選再啟動下一批。',
			bannerNeutral: '所有統計僅計量呼叫次數、詞元與圖片張數，不包含計費估算。',
			confirmMessage: '套用本次風格校準到第一卷剩餘 4 個未定稿場景',
			confirmDetail: '已發布的第 01 章不會被改動，確認後立即加入佇列。',
			confirmApply: '確認套用',
			confirmCancel: '暫不套用',
			confirmIdle: '等待確認風格校準操作',
			confirmDone: '已確認套用風格校準',
			confirmCancelled: '已取消本次風格校準',
			loadingHeading: '載入佔位範例',
			loadingText: '正在同步最新章節用量明細…',
		},
		compare: {
			pageTitle: '重畫候選比較',
			pageContext: '霧港來信 · 4 項素材待核對',
			applySelected: '採用已選方案',
			appliedFeedback: (count) => `已選定 ${count} 項候選方案`,
			currentLabel: '目前版本',
			candidateLabel: '新產生候選',
			detailLabel: '檢視設定',
			failedStatus: '本次重繪連線中斷',
			retryLabel: '重新產生',
			retryingStatus: '已重新加入重繪佇列…',
			items: [
				['林霧 · 雨夜風衣立繪', '立繪 · 3:4'],
				['霧港碼頭 · 暮色長堤', '場景 · 16:9'],
				['林霧 · 讀信微怔表情', '表情 · 1:1'],
				['礁石燈塔 · 暴風夜遠景', '場景 · 16:9'],
			],
			impactHeading: '聯動影響預覽',
			impactSummary: '共影響 3 處已關聯資產，請逐項決定處置方式',
			dispositions: ['同步重繪', '保留現版', '暫緩處理'],
			impacts: [
				[
					'第 01 章 · 燈塔門廊拆信',
					'演出場景',
					'引用了林霧雨夜風衣立繪作為主鏡頭人物',
					'涉及 3 場',
				],
				[
					'第 02 章 · 長堤告別',
					'背景複用',
					'複用霧港碼頭暮色長堤夜景底圖',
					'涉及 2 場',
				],
				[
					'第一卷 · 試映封面圖',
					'關鍵封面',
					'直接裁切自林霧主立繪與燈塔遠景',
					'涉及 1 項',
				],
			],
		},
		chat: {
			pageTitle: '演出舞台 · 會話協作',
			pageContext: '霧港來信 · 第 01 章 第 02 場',
			openPanel: '開啟製片會話',
			closePanel: '收合製片會話',
			underlayChapter: '第一卷 · 第 01 章 · 燈塔門廊拆信',
			underlayScene: '外景轉內景 · 暖燈照亮潮濕信封',
			underlaySpeaker: '林霧',
			underlayLine:
				'這枚舊燈塔郵戳比我離開港口那年還要早三個冬天，寄信人卻沒有留下署名。',
			underlayHint: '右側懸浮會話面板覆蓋其上，不擠壓舞台內容寬度。',
			panelTitle: '製片人',
			panelSubtitle: '協助調度編劇與畫師處理本章改動',
			userQuote: '燈塔門廊的霧氣再濃一點，保留林霧側臉輪廓',
			userMessage: '幫我把第二場的開場描寫收緊兩句，再重繪一版燈塔遠景氛圍。',
			writerAuthor: '編劇',
			writerOrigin: '流程派發',
			writerStreaming: '正在收緊門廊拆信時的環境停頓，保留霧笛聲作為轉場節拍…',
			decisionAuthor: '製片人',
			decisionTitle: '確認將燈塔夜景改為主暖輔冷配色',
			decisionDetail: '確認後會同步通知畫師更新第 01 章與第 02 章共享底圖。',
			decisionPending: '待確認',
			decisionApproved: '已同意',
			decisionReceipt: '已執行 · 2 項場景設定已更新',
			decisionApprove: '同意方案',
			decisionDefer: '稍後再定',
			diffTitle: '第 01 章第 02 場開場旁白已修訂',
			diffOrigin: '製片介入',
			diffBeforeLabel: '修改前',
			diffAfterLabel: '修改後',
			diffBeforeText:
				'門廊外的海霧緩緩飄進屋裡，燈光照在桌上的信封上，顯得有些昏暗。',
			diffAfterText:
				'海霧漫過門廊石階，一盞暖燈只照亮桌角那枚洇開墨跡的舊信封。',
			diffSummary: '精簡了重複修飾詞，突出信封與舊郵戳視覺焦點。',
			imgTitle: '燈塔遠景氛圍重繪已完成',
			imgOrigin: '畫師交付',
			imgBeforeLabel: '重繪前',
			imgAfterLabel: '重繪後',
			imgSummary: '抬高海面反光與霧層縱深，保留建築輪廓比例不變。',
			failedAuthor: '畫師',
			failedText: '礁石海岸特寫圖產生逾時，點擊下方按鈕可繼續重試。',
			failedRetried: '已重新提交礁石海岸特寫圖產生任務。',
			composerPlaceholder: '告訴製片人想調整的劇情或畫面，可直接貼上參考圖…',
			contextItems: [
				['ctx-ch', '章節', '第 01 章 · 潮汐與來信'],
				['ctx-art', '立繪', '林霧 · 雨夜風衣'],
			],
			initialAttachmentName: '燈塔構圖參考圖',
			previewTitle: '參考圖片預覽',
		},
	},
	en: {
		data: {
			workTitle: 'Letters from Fog Harbor',
			pageTitle: 'Letters from Fog Harbor · Studio',
			pageContext: 'Volume 1 in progress · 12 chapters',
			tabDirectory: 'Chapters',
			tabNarrow280: 'Script nav',
			tabScale500: '500-Chapter Scale',
			bellLabel: 'Notifications',
			openDialog: 'Publish',
			openDrawer: 'Chapter Info',
			showToast: 'Show Toast',
			toastMessage: 'Saved Volume 1 chapter schedule and notes',
			popoverTitle: 'Notifications',
			popoverClose: 'Close notifications',
			markAllRead: 'Mark all read',
			pendingCount: (n) => `${n} pending`,
			resolvedLabel: (n) => `Resolved · ${n}`,
			noticeWorks: ['Letters from Fog Harbor', 'North Shore Post'],
			noticeItems: {
				n1: ['Rainy coat redraw candidates ready', '3m ago'],
				n2: ['Chapter 02 closing lines ready for review', '18m ago'],
				r1: ['Chapter 01 rehearsal finished', '1h ago'],
				r2: ['Lighthouse rain palette confirmed', '3h ago'],
				n3: ['Chapter 04 cast links updated', '42m ago'],
				r3: ['Prologue style check passed', 'Yesterday'],
			},
			toggleSelectMode: 'Batch select',
			doneSelectMode: 'Done selecting',
			scriptPreviewHeading: 'Chapter 01 · Scene 02 · Porch Letter',
			scriptPreviewLines: [
				'Sea mist spilled across the stone steps as one warm lamp caught the blurred postmark.',
				'Lin Wu paused by the doorway until the distant foghorn faded, then slid the letter free.',
				'The 280px left column stays non-selectable, showing volume headers, chapter rows, and active scenes.',
			],
			dialogTitle: 'Confirm Volume 1 preview build',
			dialogBody:
				'Package finalized chapters with their portraits and backgrounds into a playable build. Excluded chapters are skipped automatically.',
			dialogHint: 'You can refine any scene and re-export later.',
			dialogCancel: 'Not now',
			dialogConfirm: 'Confirm build',
			dialogConfirmed: 'Queued Volume 1 preview build',
			drawerTitle: 'Chapter 01 · Tides and Letters',
			drawerSubtitle: 'Volume 1 · Fog over the Lighthouse · 3 scenes',
			drawerKvs: [
				['Cast', 'Lin Wu, Shen Qingzhou'],
				['Lighting', 'Slate sea mist with warm lantern key'],
				['Current scene', 'Lighthouse Porch · Finalized'],
			],
			drawerNote:
				'Hold the close-up on the blurred harbor postmark before cutting into the pier flashback.',
			drawerClose: 'Close info',
			volumesHeading: 'Volumes',
			volumeTitles: [
				'Volume 1 · Fog over the Lighthouse',
				'Volume 2 · Old Harbor Echoes',
			],
			volumeWorks: [
				['Main Theater Cut', 'Opening Preview'],
				['Scene Drafts', 'Location Bible'],
			],
			needHeading: 'Needs You',
			needs: [
				[
					'Pick Lin Wu lantern portrait candidate',
					'2 redraw options finished and waiting',
				],
				[
					'Review Chapter 02 courier dialogue',
					'4 lines tightened for evening pier cadence',
				],
				[
					'Check rocky coast palette continuity',
					'Dusk and rain plates matched in contrast',
				],
			],
			needSelected: (title) => `Inspecting item: ${title}`,
			chapterNavHeading: 'Volumes and Scenes',
			toggleFloating: 'Floating Bar',
			floatingPolish: 'Send to Writer',
			floatingAnnotate: 'Add Note',
			floatingClose: 'Hide',
			batchQueue: 'Queue selected',
			batchExclude: 'Reference only',
			splitChapter: 'Split chapter',
			toggleExclude: 'Toggle adaptation status',
			excludedStatus: 'Excluded',
			volMetas: ['3 chapters · 5 scenes', '2 chapters · 4 scenes'],
			chapters: [
				[
					'Tides and Letters',
					'Published',
					'Script and staging locked with envelope insert.',
					[
						['Pier in Sea Mist', 'Ext · Night'],
						['Porch Letter', 'Int · Lantern'],
						['Old Harbor Map', 'Insert · Prop'],
					],
				],
				[
					'Night Ferry Ticket',
					'Pending',
					'Awaiting staging check for ticket hall pauses.',
					[
						['Ticket Window', 'Int · Drizzle'],
						['Breakwater Farewell', 'Ext · Fog'],
					],
				],
				[
					'Afterword · Harbor Notes',
					'Excluded',
					'Reference timeline only, omitted from staging.',
					[],
				],
				[
					'Reef Bell Tower',
					'Producing',
					'Refining mist depth behind the distant tower.',
					[
						['Low Tide Steps', 'Ext · Dawn'],
						['Torn Ledger', 'Int · Backlit'],
					],
				],
				[
					'Unsent Reply',
					'Draft',
					'Queued behind Chapter 04 emotional beat.',
					[
						['Bookshop Window', 'Int · Overcast'],
						['First Light', 'Ext · Morning'],
					],
				],
			],
			sortableHeading: 'Scene Order',
			sortableHint: 'Drag the handle or focus it and press Alt with arrows.',
			sortableHandle: 'Reorder scene',
			sortableScenes: [
				['Pier in Sea Mist', 'Ext · 18s'],
				['Porch Letter', 'Int · 32s'],
				['Old Harbor Map', 'Insert · 14s'],
				['Foghorn Horizon', 'Outro · 12s'],
			],
			citationHeading: 'Source Citation',
			citationLabel: 'Source · Chapter 01, Paragraph 14',
			citationExcerpt:
				'Salt damp clung to the corners of the envelope, softening the old harbor postmark.',
			citationIdle: 'Click the citation above to jump to the source passage',
			citationJumped: (count) => `Jumped to Chapter 01 Paragraph 14 (${count})`,
			scaleSummary: '5 volumes · 500 chapters (windowed virtual list)',
			scaleVolumeTitle: (v) => `Volume ${v} · Harbor Chronicle`,
			scaleVolumeMeta: '100 chapters',
			scaleChapterTitle: (n) =>
				`Chapter ${String(n).padStart(3, '0')} · Tide Ledger`,
			scaleStatusPublished: 'Published',
			scaleStatusDraft: 'Queued',
		},
		usage: {
			pageTitle: 'Model Usage',
			parentLabel: 'Back to Studio',
			chartBar: 'Grouped Bar',
			chartStacked: 'Stacked Bar',
			chartLine: 'Line',
			kpis: [
				['Calls', 'Last 7 days'],
				['Input Tokens', 'Context and bible'],
				['Output Tokens', 'Scripts and reviews'],
				['Cache Reads', '64% hit rate'],
				['Images', 'Portraits and scenes'],
			],
			chartHeading: 'Daily Calls by Production Stage',
			seriesLabels: ['Script', 'Portraits', 'Scenes', 'Review'],
			tableHeading: 'Breakdown by Stage',
			cols: ['Stage', 'Calls', 'Input', 'Output', 'Cache', 'Images'],
			rowStages: [
				'Writer · Scenes and Dialogue',
				'Painter · Portraits and Expressions',
				'Painter · Backgrounds and Mood',
				'Reviewer · Continuity Check',
				'Archivist · Lore Extraction',
			],
			feedbackHeading: 'Banners, Confirmation Bar and Placeholders',
			bannerWarning:
				'Painter queue is nearly full. Pick ready candidates before queuing another batch.',
			bannerNeutral:
				'Usage tracks calls, tokens, and generated images without billing estimates.',
			confirmMessage: 'Apply style calibration to 4 remaining draft scenes',
			confirmDetail: 'Published Chapter 01 stays untouched.',
			confirmApply: 'Apply now',
			confirmCancel: 'Cancel',
			confirmIdle: 'Awaiting confirmation',
			confirmDone: 'Style calibration applied',
			confirmCancelled: 'Calibration cancelled',
			loadingHeading: 'Loading Placeholders',
			loadingText: 'Syncing latest chapter usage…',
		},
		compare: {
			pageTitle: 'Redraw Candidates',
			pageContext: 'Letters from Fog Harbor · 4 items to review',
			applySelected: 'Apply selection',
			appliedFeedback: (count) => `${count} selections confirmed`,
			currentLabel: 'Current',
			candidateLabel: 'Candidate',
			detailLabel: 'Details',
			failedStatus: 'Connection interrupted during redraw',
			retryLabel: 'Retry',
			retryingStatus: 'Re-queued redraw task…',
			items: [
				['Lin Wu · Raincoat Portrait', 'Portrait · 3:4'],
				['Fog Harbor · Dusk Pier', 'Scene · 16:9'],
				['Lin Wu · Reading Expression', 'Expression · 1:1'],
				['Reef Lighthouse · Storm Night', 'Scene · 16:9'],
			],
			impactHeading: 'Downstream Impact',
			impactSummary: '3 linked assets affected; choose how to handle each',
			dispositions: ['Redraw', 'Keep', 'Defer'],
			impacts: [
				[
					'Chapter 01 · Lighthouse Porch',
					'Scene',
					'Uses Lin Wu raincoat portrait as lead figure',
					'3 scenes',
				],
				[
					'Chapter 02 · Breakwater Farewell',
					'Background',
					'Reuses dusk pier plate for night exterior',
					'2 scenes',
				],
				[
					'Volume 1 · Preview Cover',
					'Cover',
					'Cropped directly from portrait and lighthouse plate',
					'1 cover',
				],
			],
		},
		chat: {
			pageTitle: 'Stage · Crew Chat',
			pageContext: 'Letters from Fog Harbor · Chapter 01 Scene 02',
			openPanel: 'Open Chat',
			closePanel: 'Hide Chat',
			underlayChapter: 'Volume 1 · Chapter 01 · Lighthouse Porch',
			underlayScene: 'Exterior to interior · Warm lantern on damp letter',
			underlaySpeaker: 'Lin Wu',
			underlayLine:
				'This harbor postmark predates my departure by three winters, yet the envelope carries no signature.',
			underlayHint:
				'Floating chat overlays the right edge without squeezing the stage.',
			panelTitle: 'Producer',
			panelSubtitle: 'Coordinating script and art updates for this chapter',
			userQuote: 'Thicken the porch mist while keeping Lin Wu profile crisp',
			userMessage:
				'Tighten the opening narration of scene two and paint a deeper mist pass for the lighthouse.',
			writerAuthor: 'Writer',
			writerOrigin: 'Dispatched',
			writerStreaming:
				'Trimming opening porch description and keeping the foghorn beat before the cut…',
			decisionAuthor: 'Producer',
			decisionTitle: 'Approve warm key and cool mist palette shift',
			decisionDetail: 'Updates shared plates across Chapters 01 and 02.',
			decisionPending: 'Pending',
			decisionApproved: 'Approved',
			decisionReceipt: 'Applied · 2 scene palettes updated',
			decisionApprove: 'Approve',
			decisionDefer: 'Later',
			diffTitle: 'Chapter 01 Scene 02 opening narration revised',
			diffOrigin: 'Producer Edit',
			diffBeforeLabel: 'Before',
			diffAfterLabel: 'After',
			diffBeforeText:
				'Sea mist drifted slowly past the porch while dim lamplight rested on the envelope.',
			diffAfterText:
				'Sea mist spilled across the stone steps as one warm lamp caught the blurred postmark.',
			diffSummary: 'Cut redundant adjectives to anchor the visual focus.',
			imgTitle: 'Lighthouse mist redraw delivered',
			imgOrigin: 'Painter Delivery',
			imgBeforeLabel: 'Before',
			imgAfterLabel: 'After',
			imgSummary: 'Lifted sea reflection and layered mist depth cleanly.',
			failedAuthor: 'Painter',
			failedText: 'Reef coast close-up timed out. Retry to resume.',
			failedRetried: 'Re-queued reef coast close-up.',
			composerPlaceholder:
				'Describe a script or visual tweak, or paste a reference image…',
			contextItems: [
				['ctx-ch', 'Chapter', 'Ch 01 · Tides and Letters'],
				['ctx-art', 'Portrait', 'Lin Wu · Raincoat'],
			],
			initialAttachmentName: 'Lighthouse composition reference',
			previewTitle: 'Attachment Preview',
		},
	},
	ja: {
		data: {
			workTitle: '霧港からの手紙',
			pageTitle: '霧港からの手紙 · 制作スタジオ',
			pageContext: '第一巻 進行中 · 全 12 章',
			tabDirectory: '章一覧',
			tabNarrow280: '脚本目次',
			tabScale500: '500 章検証',
			bellLabel: '通知センター',
			openDialog: '公開確認',
			openDrawer: '章の詳細',
			showToast: 'トースト表示',
			toastMessage: '第一巻の進行メモを保存しました',
			popoverTitle: '通知',
			popoverClose: '通知を閉じる',
			markAllRead: 'すべて既読にする',
			pendingCount: (n) => `未対応 ${n}`,
			resolvedLabel: (n) => `対応済み · ${n}`,
			noticeWorks: ['霧港からの手紙', '北岸の旧便り'],
			noticeItems: {
				n1: ['林霧の雨夜立ち絵候補が揃いました', '3 分前'],
				n2: ['第 02 章終盤の台詞案を確認待ち', '18 分前'],
				r1: ['第 01 章の演出リハーサル完了', '1 時間前'],
				r2: ['灯台の雨夜配色を確認済み', '3 時間前'],
				n3: ['第 04 章の人物相関を更新', '42 分前'],
				r3: ['序章の文体チェック通過', '昨日'],
			},
			toggleSelectMode: '一括選択',
			doneSelectMode: '選択を終了',
			scriptPreviewHeading: '第 01 章 · 第 02 場 · 灯台ポーチでの開封',
			scriptPreviewLines: [
				'海霧が石段を越えて流れ込み、ひとつの暖灯が滲んだ消印だけを浮かび上がらせた。',
				'林霧は遠い霧笛が消えるのを待ってから、封筒の口から便箋を引き抜いた。',
				'左列は幅 280px の非複数選択モードで、巻見出し・章行・現在章の場面のみを静かに並べます。',
			],
			dialogTitle: '第一巻テスト版の書き出し確認',
			dialogBody:
				'定稿済みの章と立ち絵・背景素材をまとめて再生版を作成します。脚色対象外の章は自動で除外されます。',
			dialogHint: '公開後も制作スタジオから場面単位で再調整できます。',
			dialogCancel: 'あとにする',
			dialogConfirm: '書き出す',
			dialogConfirmed: '第一巻テスト版の書き出しを開始しました',
			drawerTitle: '第 01 章 · 潮騒と手紙',
			drawerSubtitle: '第一巻 · 霧立つ灯台 · 全 3 場面',
			drawerKvs: [
				['主な登場人物', '林霧、沈青舟'],
				['照明トーン', '青灰色の海霧に暖色の灯り'],
				['現在の場面', '灯台ポーチでの開封 · 定稿済み'],
			],
			drawerNote:
				'旧港の消印を寄りで見せたあと、半拍の霧笛を挟んで埠頭の回想へ切り替えます。',
			drawerClose: '詳細を閉じる',
			volumesHeading: '巻一覧',
			volumeTitles: ['第一巻 · 霧立つ灯台', '第二巻 · 旧港の残響'],
			volumeWorks: [
				['本編シアター版', '第 1 章プレビュー'],
				['場面初稿', '舞台設定集'],
			],
			needHeading: '確認待ち',
			needs: [
				['林霧の灯台振り返り候補を選ぶ', '描き直し 2 案が到着しています'],
				['第 02 章の配達員台詞を確認', '夜の港に合わせて 4 箇所を整えました'],
				['岩礁海岸の配色統一を確認', '夕景と雨夜の明暗差を揃えました'],
			],
			needSelected: (title) => `確認中の項目：${title}`,
			chapterNavHeading: '巻・章・場面ディレクトリ',
			toggleFloating: '選択ツールバー',
			floatingPolish: '脚本家へ推敲依頼',
			floatingAnnotate: '注釈を追加',
			floatingClose: '閉じる',
			batchQueue: '制作キューへ追加',
			batchExclude: '参考のみにする',
			splitChapter: '章を分割',
			toggleExclude: '脚色対象を切り替え',
			excludedStatus: '脚色対象外',
			volMetas: ['3 章 · 5 場面', '2 章 · 4 場面'],
			chapters: [
				[
					'潮騒と手紙',
					'公開済み',
					'脚本と演出が合意済み、封筒の寄りカットを保持。',
					[
						['霧の埠頭', '屋外 · 夜'],
						['灯台ポーチでの開封', '屋内 · 暖灯'],
						['旧港地図の照合', '寄り · 小物'],
					],
				],
				[
					'夜行船の切符',
					'確認待ち',
					'待合室の立ち位置と台詞の間を確認中。',
					[
						['切符売り場', '屋内 · 小雨'],
						['防波堤の見送り', '屋外 · 霧夜'],
					],
				],
				[
					'あとがき · 旧港地理メモ',
					'脚色対象外',
					'設定参照のみ。演出場面は生成しません。',
					[],
				],
				[
					'岩礁の鐘楼',
					'制作中',
					'鐘楼奥の霧の層を描き込み中。',
					[
						['干潮の石段', '屋外 · 朝霧'],
						['鐘楼の破れた頁', '屋内 · 逆光'],
					],
				],
				[
					'出せない返事',
					'下書き',
					'前章の定稿を待って感情の流れを接続。',
					[
						['古書店の窓辺', '屋内 · 曇り'],
						['海面の薄明', '屋外 · 夜明け'],
					],
				],
			],
			sortableHeading: '場面の並び替え',
			sortableHint: 'ハンドルをドラッグするか Alt と矢印キーで移動できます。',
			sortableHandle: '場面を並び替える',
			sortableScenes: [
				['霧の埠頭', '屋外 · 18 秒'],
				['灯台ポーチでの開封', '屋内 · 32 秒'],
				['旧港地図の照合', '寄り · 14 秒'],
				['霧笛と水平線', '締め · 12 秒'],
			],
			citationHeading: '原文への参照ジャンプ',
			citationLabel: '原文 · 第 01 章 第 14 段落',
			citationExcerpt:
				'封筒の隅には潮気が残り、旧灯台の消印は生成りの紙に淡く滲んでいた。',
			citationIdle: '上の引用をクリックして原文段落へ移動します',
			citationJumped: (count) =>
				`第 01 章 第 14 段落へ移動しました（${count} 回目）`,
			scaleSummary: '全 5 巻 · 500 章（仮想スクロール描画）',
			scaleVolumeTitle: (v) => `第 ${v} 巻 · 霧港年代記`,
			scaleVolumeMeta: '100 章',
			scaleChapterTitle: (n) =>
				`第 ${String(n).padStart(3, '0')} 章 · 潮信の記録`,
			scaleStatusPublished: '公開済み',
			scaleStatusDraft: '制作待ち',
		},
		usage: {
			pageTitle: 'モデル利用量',
			parentLabel: 'スタジオへ戻る',
			chartBar: '集合棒',
			chartStacked: '積み上げ棒',
			chartLine: '折れ線',
			kpis: [
				['呼び出し回数', '直近 7 日間'],
				['入力トークン', '文脈・設定集込み'],
				['出力トークン', '脚本・校閲テキスト'],
				['キャッシュ読込', 'ヒット率 64%'],
				['生成画像', '立ち絵・表情・背景'],
			],
			chartHeading: '直近 7 日間の工程別呼び出し推移',
			seriesLabels: ['脚本執筆', '立ち絵制作', '背景リテイク', '校閲調整'],
			tableHeading: '工程別の内訳',
			cols: ['制作工程', '呼び出し', '入力', '出力', 'キャッシュ', '画像枚数'],
			rowStages: [
				'脚本 · 場面割り・台詞',
				'作画 · 立ち絵・表情差分',
				'作画 · 背景・空気感調整',
				'校閲 · 整合性チェック',
				'資料係 · 設定抽出',
			],
			feedbackHeading: 'バナー・確認バー・読み込み表示',
			bannerWarning:
				'作画キューが上限に近づいています。完了済みの候補を選んでから次を投入してください。',
			bannerNeutral:
				'集計対象は呼び出し回数・トークン数・生成枚数のみで、料金換算は含みません。',
			confirmMessage: '第一巻の未定稿 4 場面へ画風調整を一括適用',
			confirmDetail: '公開済みの第 01 章には影響しません。',
			confirmApply: '適用する',
			confirmCancel: 'やめる',
			confirmIdle: '画風調整の確認待ち',
			confirmDone: '画風調整を適用しました',
			confirmCancelled: '画風調整を取り消しました',
			loadingHeading: '読み込みプレースホルダー',
			loadingText: '最新の章別利用量を同期しています…',
		},
		compare: {
			pageTitle: '描き直し候補の比較',
			pageContext: '霧港からの手紙 · 4 点の確認待ち',
			applySelected: '選択案を反映',
			appliedFeedback: (count) => `${count} 件の候補を選択済み`,
			currentLabel: '現在版',
			candidateLabel: '新規候補',
			detailLabel: '設定を見る',
			failedStatus: '通信が途切れました',
			retryLabel: 'やり直す',
			retryingStatus: '描き直しを再投入しました…',
			items: [
				['林霧 · 雨夜コート立ち絵', '立ち絵 · 3:4'],
				['霧港埠頭 · 夕暮れの防波堤', '背景 · 16:9'],
				['林霧 · 手紙を読む表情', '表情 · 1:1'],
				['岩礁灯台 · 嵐の夜遠景', '背景 · 16:9'],
			],
			impactHeading: '連動影響プレビュー',
			impactSummary: '関連アセット 3 件への対応を個別に選べます',
			dispositions: ['連動更新', '現行維持', '保留'],
			impacts: [
				[
					'第 01 章 · 灯台ポーチでの開封',
					'演出場面',
					'林霧の雨夜コート立ち絵を主カットで使用',
					'3 場面に影響',
				],
				[
					'第 02 章 · 防波堤の見送り',
					'背景共有',
					'霧港埠頭の夕景プレートを夜用に流用',
					'2 場面に影響',
				],
				[
					'第一巻 · テスト版カバー',
					'表紙素材',
					'立ち絵と灯台遠景から直接トリミング',
					'1 件に影響',
				],
			],
		},
		chat: {
			pageTitle: '演出ステージ · 制作チャット',
			pageContext: '霧港からの手紙 · 第 01 章 第 02 場',
			openPanel: 'チャットを開く',
			closePanel: 'チャットを閉じる',
			underlayChapter: '第一巻 · 第 01 章 · 灯台ポーチでの開封',
			underlayScene: '屋外から屋内へ · 湿った封筒を照らす暖灯',
			underlaySpeaker: '林霧',
			underlayLine:
				'この旧灯台の消印は、私が港を離れた年より三冬も前のもの。けれど差出人の名はない。',
			underlayHint:
				'右側のチャットパネルは重ねて表示され、舞台幅を狭めません。',
			panelTitle: 'プロデューサー',
			panelSubtitle: '脚本と作画の調整をまとめて手配します',
			userQuote: 'ポーチの霧を少し濃くして、林霧の横顔を際立たせて',
			userMessage:
				'第二場冒頭の地の文を二行ほど引き締め、灯台遠景も描き直してください。',
			writerAuthor: '脚本家',
			writerOrigin: '工程配分',
			writerStreaming:
				'開封前の静けさを整え、霧笛を場面転換の合図として残しています…',
			decisionAuthor: 'プロデューサー',
			decisionTitle: '灯台夜景を暖色キーと寒色霧の配色へ変更',
			decisionDetail: '承認後、第 01 章と第 02 章の共有背景に反映します。',
			decisionPending: '確認待ち',
			decisionApproved: '承認済み',
			decisionReceipt: '反映済み · 背景設定 2 件を更新',
			decisionApprove: '承認する',
			decisionDefer: '後で決める',
			diffTitle: '第 01 章第 02 場の冒頭ナレーションを改稿',
			diffOrigin: '制作調整',
			diffBeforeLabel: '変更前',
			diffAfterLabel: '変更後',
			diffBeforeText:
				'ポーチの外から海霧がゆっくり流れ込み、卓上の封筒を淡い灯りが照らしていた。',
			diffAfterText:
				'海霧が石段を越えて流れ込み、ひとつの暖灯が滲んだ消印だけを浮かび上がらせた。',
			diffSummary: '重複表現を削り、封筒と消印に視線を集めました。',
			imgTitle: '灯台遠景の霧リテイクが完了',
			imgOrigin: '作画納品',
			imgBeforeLabel: '変更前',
			imgAfterLabel: '変更後',
			imgSummary: '海面の反射と霧の奥行きを強めつつ建物の比率を維持しました。',
			failedAuthor: '絵師',
			failedText:
				'岩礁海岸の寄りカットが時間切れになりました。再試行できます。',
			failedRetried: '岩礁海岸の寄りカットを再投入しました。',
			composerPlaceholder:
				'脚本や画面の調整内容を入力、参考画像の貼り付けも可…',
			contextItems: [
				['ctx-ch', '章', '第 01 章 · 潮騒と手紙'],
				['ctx-art', '立ち絵', '林霧 · 雨夜コート'],
			],
			initialAttachmentName: '灯台構図リファレンス',
			previewTitle: '添付画像のプレビュー',
		},
	},
}
