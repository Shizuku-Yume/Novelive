/**
 * KitGallery 的四语样例文案（「雾港来信」改编语境）：
 * 单独成文件以避免画廊组件超过 1500 行上限。
 */

export type Lang = 'zh-CN' | 'zh-TW' | 'en' | 'ja'

type RowSample = { title: string; subtitle: string }

export type GalleryCopy = {
	title: string
	search: string
	language: string
	theme: string
	light: string
	dark: string
	secButtons: string
	secFlow: string
	secForms: string
	secContent: string
	secSurfaces: string
	start: string
	save: string
	abandon: string
	disabled: string
	submitting: string
	back: string
	close: string
	newWork: string
	all: string
	active: string
	doneTab: string
	flowAria: string
	flowStages: string[]
	stepperSteps: string[]
	workTitle: string
	initialTitle: string
	viewControls: string
	viewStandard: string
	viewWorkbench: string
	viewData: string
	viewUsage: string
	viewCompare: string
	viewChat: string
	preset: string
	presetFaithful: string
	presetCondensed: string
	presetPolished: string
	resolution: string
	synopsis: string
	initialSynopsis: string
	concurrency: string
	concurrencyUnit: string
	density: string
	accent: string
	autoplay: string
	checks: string
	fidelity: string
	review: string
	proofread: string
	proofVerbatim: string
	proofPara: string
	proofDigest: string
	sourceFiles: string
	fileTitle: string
	fileDesc: string
	fileAction: string
	modelKey: string
	keyHint: string
	pace: string
	paceGlobalValue: string
	paceSteady: string
	paceRush: string
	pacePolish: string
	chapterList: string
	rows: RowSample[]
	statusRow: string
	swDraft: string
	swQueued: string
	swDone: string
	swPending: string
	swFailed: string
	stIdle: string
	stPainting: string
	stPublished: string
	stProducing: string
	showSecret: string
	hideSecret: string
	stPending: string
	stFailed: string
	stAnalyzing: string
	chips: string[]
	pmIllustration: string
	pmChapter: string
	pmStyle: string
	meta: string[]
	moreActions: string
	chapterActions: string
	ddRename: string
	ddCopy: string
	ddDelete: string
	collapseShow: string
	collapseHide: string
	collapseBody: string
	emptyTitle: string
	emptyText: string
	sunkenNote: string
	seriesLabel: string
	flowView: (stage: string) => string
	filesPicked: (files: string[]) => string
	lastAction: (label: string) => string
	shellNav: readonly string[]
	shellWorkLabel: string
	shellWorkNav: readonly string[]
	shellQueue: string
}

export const COPY: Record<Lang, GalleryCopy> = {
	'zh-CN': {
		title: '控件画廊',
		search: '搜索控件…',
		language: '界面语言',
		viewControls: '控件',
		viewStandard: '标准页',
		viewWorkbench: '工作台',
		viewData: '数据',
		viewUsage: '用量',
		viewCompare: '比较',
		viewChat: '会话',
		theme: '主题',
		light: '亮色',
		dark: '暗色',
		secButtons: '按钮与图标按钮',
		secFlow: '分段、流程轨与步骤',
		secForms: '表单与输入控件',
		secContent: '内容与状态原语',
		secSurfaces: '下沉表面与系列色',
		start: '开始制作',
		save: '保存草稿',
		abandon: '放弃导入',
		disabled: '暂不可用',
		submitting: '提交中…',
		back: '返回目录',
		close: '关闭',
		newWork: '新建作品',
		all: '全部',
		active: '进行中',
		doneTab: '已完成',
		flowAria: '制作流程',
		flowStages: [
			'导入',
			'目录',
			'插图',
			'画风',
			'主要角色',
			'首章',
			'连续制作',
		],
		stepperSteps: ['整理目录', '插图筛选', '画风定稿', '首章试玩'],
		workTitle: '作品名',
		initialTitle: '雾港来信',
		preset: '文风预设',
		presetFaithful: '忠实原著',
		presetCondensed: '再创作（精简）',
		presetPolished: '润色扩写',
		resolution: '输出分辨率',
		synopsis: '改编说明',
		initialSynopsis:
			'保留原著雨夜初遇的悬念节奏，把内心独白转成可视的雾港意象。',
		concurrency: '章节并发',
		concurrencyUnit: '章',
		density: '出图密度',
		accent: '主色调',
		autoplay: '自动续章',
		checks: '检查项',
		fidelity: '忠实度检查',
		review: '文风审稿',
		proofread: '原文核对',
		proofVerbatim: '逐字对照',
		proofPara: '段落通读',
		proofDigest: '摘要浏览',
		sourceFiles: '原文文件',
		fileTitle: '拖入原文文件',
		fileDesc: '支持 EPUB、TXT、PDF，可多选导入',
		fileAction: '选择文件',
		modelKey: '模型密钥',
		keyHint: '仅保存在本机，用于调用模型接口',
		pace: '制作节奏',
		paceGlobalValue: '匀速推进（全局默认）',
		paceSteady: '匀速推进',
		paceRush: '赶稿优先',
		pacePolish: '精修慢工',
		chapterList: '章节列表',
		rows: [
			{ title: '雨夜初遇', subtitle: '约 3,200 字 · 已发布' },
			{ title: '信箱里的名字', subtitle: '约 2,800 字 · 插图绘制中' },
			{ title: '雾中列车', subtitle: '约 3,600 字 · 等待定稿' },
		],
		statusRow: '状态标记',
		swDraft: '草稿',
		swQueued: '排队中',
		swDone: '已完成',
		swPending: '待确认',
		swFailed: '失败',
		stIdle: '队列空',
		stPainting: '绘制中',
		stPublished: '已发布',
		stProducing: '制作中',
		showSecret: '显示',
		hideSecret: '隐藏',
		stPending: '待确认',
		stFailed: '渲染失败',
		stAnalyzing: '分析中',
		chips: ['角色', '场景', '道具', '世界观'],
		pmIllustration: '插图进度',
		pmChapter: '章节进度',
		pmStyle: '风格分析中',
		meta: ['第 3 章 · 雾中列车', '2 个待处理', '10 分钟前更新'],
		moreActions: '更多操作',
		chapterActions: '章节操作',
		ddRename: '重命名',
		ddCopy: '复制预设',
		ddDelete: '删除',
		collapseShow: '展开补充说明',
		collapseHide: '收起补充说明',
		collapseBody:
			'补充说明只在定稿前生效：它会随本章草稿一起提交给编剧，写清这一场该压住的悬念与不能提前抖出的设定。',
		emptyTitle: '暂无通知',
		emptyText: '制作完成或需要处理时会在这里提醒。',
		sunkenNote:
			'下沉表面上的小号说明文字，用来核对亮色与暗色两档主题下的对比度是否仍然清晰可读。',
		seriesLabel: '系列色样',
		flowView: (stage) => `回看阶段：${stage}`,
		filesPicked: (files) =>
			files.length
				? `已选择 ${files.length} 个文件：${files.join('、')}`
				: '尚未选择文件：—',
		lastAction: (label) => `最近操作：${label}`,
		shellNav: ['书库', '画风库', '用量', '设置'],
		shellWorkLabel: '当前作品',
		shellWorkNav: ['制作台', '设定集', '剧本', '试玩'],
		shellQueue: '空闲',
	},
	'zh-TW': {
		title: '控制項畫廊',
		search: '搜尋控制項…',
		language: '介面語言',
		viewControls: '控制項',
		viewStandard: '標準頁',
		viewWorkbench: '工作台',
		viewData: '資料',
		viewUsage: '用量',
		viewCompare: '比較',
		viewChat: '會話',
		theme: '主題',
		light: '亮色',
		dark: '暗色',
		secButtons: '按鈕與圖示按鈕',
		secFlow: '分段、流程軌與步驟',
		secForms: '表單與輸入控制項',
		secContent: '內容與狀態原語',
		secSurfaces: '下沉表面與系列色',
		start: '開始製作',
		save: '儲存草稿',
		abandon: '放棄匯入',
		disabled: '暫不可用',
		submitting: '提交中…',
		back: '返回目錄',
		close: '關閉',
		newWork: '新建作品',
		all: '全部',
		active: '進行中',
		doneTab: '已完成',
		flowAria: '製作流程',
		flowStages: [
			'導入',
			'目錄',
			'插圖',
			'畫風',
			'主要角色',
			'首章',
			'連續製作',
		],
		stepperSteps: ['整理目錄', '插圖篩選', '畫風定稿', '首章試玩'],
		workTitle: '作品名',
		initialTitle: '霧港來信',
		preset: '文風預設',
		presetFaithful: '忠實原著',
		presetCondensed: '再創作（精簡）',
		presetPolished: '潤色擴寫',
		resolution: '輸出解析度',
		synopsis: '改編說明',
		initialSynopsis:
			'保留原著雨夜初遇的懸念節奏，把內心獨白轉成可視的霧港意象。',
		concurrency: '章節並發',
		concurrencyUnit: '章',
		density: '出圖密度',
		accent: '主色調',
		autoplay: '自動續章',
		checks: '檢查項',
		fidelity: '忠實度檢查',
		review: '文風審稿',
		proofread: '原文核對',
		proofVerbatim: '逐字對照',
		proofPara: '段落通讀',
		proofDigest: '摘要瀏覽',
		sourceFiles: '原文檔案',
		fileTitle: '拖入原文檔案',
		fileDesc: '支援 EPUB、TXT、PDF，可多選匯入',
		fileAction: '選擇檔案',
		modelKey: '模型金鑰',
		keyHint: '僅儲存在本機，用於呼叫模型介面',
		pace: '製作節奏',
		paceGlobalValue: '勻速推進（全域預設）',
		paceSteady: '勻速推進',
		paceRush: '趕稿優先',
		pacePolish: '精修慢工',
		chapterList: '章節列表',
		rows: [
			{ title: '雨夜初遇', subtitle: '約 3,200 字 · 已發布' },
			{ title: '信箱裡的名字', subtitle: '約 2,800 字 · 插圖繪製中' },
			{ title: '霧中列車', subtitle: '約 3,600 字 · 等待定稿' },
		],
		statusRow: '狀態標記',
		swDraft: '草稿',
		swQueued: '排隊中',
		swDone: '已完成',
		swPending: '待確認',
		swFailed: '失敗',
		stIdle: '佇列空',
		stPainting: '繪製中',
		stPublished: '已發布',
		stProducing: '製作中',
		showSecret: '顯示',
		hideSecret: '隱藏',
		stPending: '待確認',
		stFailed: '渲染失敗',
		stAnalyzing: '分析中',
		chips: ['角色', '場景', '道具', '世界觀'],
		pmIllustration: '插圖進度',
		pmChapter: '章節進度',
		pmStyle: '風格分析中',
		meta: ['第 3 章 · 霧中列車', '2 個待處理', '10 分鐘前更新'],
		moreActions: '更多操作',
		chapterActions: '章節操作',
		ddRename: '重新命名',
		ddCopy: '複製預設',
		ddDelete: '刪除',
		collapseShow: '展開補充說明',
		collapseHide: '收起補充說明',
		collapseBody:
			'補充說明只在定稿前生效：它會隨本章草稿一起提交給編劇，寫清這一場該壓住的懸念與不能提前抖出的設定。',
		emptyTitle: '暫無通知',
		emptyText: '製作完成或需要處理時會在這裡提醒。',
		sunkenNote:
			'下沉表面上的小號說明文字，用來核對亮色與暗色兩檔主題下的對比度是否仍然清晰可讀。',
		seriesLabel: '系列色樣',
		flowView: (stage) => `回看階段：${stage}`,
		filesPicked: (files) =>
			files.length
				? `已選擇 ${files.length} 個檔案：${files.join('、')}`
				: '尚未選擇檔案：—',
		lastAction: (label) => `最近操作：${label}`,
		shellNav: ['書庫', '畫風庫', '用量', '設定'],
		shellWorkLabel: '目前作品',
		shellWorkNav: ['製作台', '設定集', '劇本', '試玩'],
		shellQueue: '閒置',
	},
	en: {
		title: 'Kit Gallery',
		search: 'Search controls…',
		language: 'Language',
		viewControls: 'Controls',
		viewStandard: 'Standard Page',
		viewWorkbench: 'Workbench',
		viewData: 'Data',
		viewUsage: 'Usage',
		viewCompare: 'Compare',
		viewChat: 'Chat',
		theme: 'Theme',
		light: 'Light',
		dark: 'Dark',
		secButtons: 'Buttons & Icon Buttons',
		secFlow: 'Segments, Flow Rail & Steps',
		secForms: 'Form & Input Controls',
		secContent: 'Content & Status Primitives',
		secSurfaces: 'Sunken Surface & Series Colors',
		start: 'Start Production',
		save: 'Save Draft',
		abandon: 'Discard Import',
		disabled: 'Unavailable',
		submitting: 'Submitting…',
		back: 'Back to Outline',
		close: 'Close',
		newWork: 'New Work',
		all: 'All',
		active: 'In Progress',
		doneTab: 'Done',
		flowAria: 'Production flow',
		flowStages: [
			'Import',
			'Outline',
			'Illustrations',
			'Style',
			'Characters',
			'First Chapter',
			'Serialization',
		],
		stepperSteps: [
			'Organize Outline',
			'Pick Illustrations',
			'Lock Style',
			'Chapter One Preview',
		],
		workTitle: 'Work Title',
		initialTitle: 'Letters from Fogport',
		preset: 'Style Preset',
		presetFaithful: 'Faithful to Source',
		presetCondensed: 'Condensed Rework',
		presetPolished: 'Polish & Expand',
		resolution: 'Output Resolution',
		synopsis: 'Adaptation Notes',
		initialSynopsis:
			'Keep the rainy-night meeting suspense and turn inner monologue into fogport imagery.',
		concurrency: 'Chapter Concurrency',
		concurrencyUnit: 'ch',
		density: 'Illustration Density',
		accent: 'Accent Color',
		autoplay: 'Auto-continue',
		checks: 'Checks',
		fidelity: 'Fidelity Check',
		review: 'Style Review',
		proofread: 'Source Proofing',
		proofVerbatim: 'Verbatim',
		proofPara: 'By Paragraph',
		proofDigest: 'Digest',
		sourceFiles: 'Source Files',
		fileTitle: 'Drop source files',
		fileDesc: 'EPUB, TXT and PDF supported; multiple files allowed',
		fileAction: 'Browse Files',
		modelKey: 'Model API Key',
		keyHint: 'Stored locally only, used for model requests',
		pace: 'Production Pace',
		paceGlobalValue: 'Steady pace (global default)',
		paceSteady: 'Steady Pace',
		paceRush: 'Rush First',
		pacePolish: 'Slow Polish',
		chapterList: 'Chapters',
		rows: [
			{
				title: 'Rainy-Night Encounter',
				subtitle: 'About 3,200 words · Published',
			},
			{
				title: 'The Name in the Mailbox',
				subtitle: 'About 2,800 words · Illustrating',
			},
			{
				title: 'Train in the Fog',
				subtitle: 'About 3,600 words · Awaiting final',
			},
		],
		statusRow: 'Status Marks',
		swDraft: 'Draft',
		swQueued: 'Queued',
		swDone: 'Done',
		swPending: 'Pending',
		swFailed: 'Failed',
		stIdle: 'Queue Empty',
		stPainting: 'Painting',
		stPublished: 'Published',
		stProducing: 'Producing',
		showSecret: 'Show',
		hideSecret: 'Hide',
		stPending: 'Pending',
		stFailed: 'Render Failed',
		stAnalyzing: 'Analyzing',
		chips: ['Character', 'Scene', 'Prop', 'Worldbuilding'],
		pmIllustration: 'Illustration progress',
		pmChapter: 'Chapter progress',
		pmStyle: 'Analyzing style',
		meta: ['Ch. 3 · Train in the Fog', '2 pending', 'Updated 10 min ago'],
		moreActions: 'More actions',
		chapterActions: 'Chapter actions',
		ddRename: 'Rename',
		ddCopy: 'Copy Preset',
		ddDelete: 'Delete',
		collapseShow: 'Show Additional Notes',
		collapseHide: 'Hide Additional Notes',
		collapseBody:
			'Additional notes only apply before finalization: they ship with the chapter draft to the writer, spelling out which suspense to hold and which lore must not surface yet.',
		emptyTitle: 'No Notifications',
		emptyText:
			'You will be reminded here when production finishes or needs attention.',
		sunkenNote:
			'Small helper text on a sunken surface, used to verify contrast stays readable in both light and dark themes.',
		seriesLabel: 'Series Swatches',
		flowView: (stage) => `Reviewing stage: ${stage}`,
		filesPicked: (files) =>
			files.length
				? `${files.length} files chosen: ${files.join(', ')}`
				: 'No files chosen: —',
		lastAction: (label) => `Last action: ${label}`,
		shellNav: ['Library', 'Styles', 'Usage', 'Settings'],
		shellWorkLabel: 'Current work',
		shellWorkNav: ['Studio', 'Bible', 'Script', 'Preview'],
		shellQueue: 'Idle',
	},
	ja: {
		title: 'キットギャラリー',
		search: 'コントロールを検索…',
		language: '表示言語',
		viewControls: 'コントロール',
		viewStandard: '標準ページ',
		viewWorkbench: 'ワークベンチ',
		viewData: 'データ',
		viewUsage: '利用量',
		viewCompare: '比較',
		viewChat: 'チャット',
		theme: 'テーマ',
		light: 'ライト',
		dark: 'ダーク',
		secButtons: 'ボタンとアイコンボタン',
		secFlow: 'セグメント・フローレール・ステップ',
		secForms: 'フォームと入力コントロール',
		secContent: 'コンテンツとステータスプリミティブ',
		secSurfaces: 'サンクンサーフェスとシリーズカラー',
		start: '制作を開始',
		save: '下書きを保存',
		abandon: 'インポートを破棄',
		disabled: '利用できません',
		submitting: '送信中…',
		back: '目次に戻る',
		close: '閉じる',
		newWork: '新しい作品',
		all: 'すべて',
		active: '進行中',
		doneTab: '完了',
		flowAria: '制作フロー',
		flowStages: [
			'インポート',
			'目次',
			'挿絵',
			'画風',
			'主要キャラクター',
			'第一章',
			'連続制作',
		],
		stepperSteps: ['目次を整理', '挿絵を選定', '画風を確定', '第一章を試す'],
		workTitle: '作品名',
		initialTitle: '霧港からの手紙',
		preset: '文体プリセット',
		presetFaithful: '原作に忠実',
		presetCondensed: '再構成（簡潔）',
		presetPolished: '推敲して拡写',
		resolution: '出力解像度',
		synopsis: '翻案メモ',
		initialSynopsis:
			'原作の雨夜の出会いのサスペンスを保ち、内心独白を霧港のイメージへ変換する。',
		concurrency: '章の同時制作数',
		concurrencyUnit: '章',
		density: '挿絵の密度',
		accent: 'アクセントカラー',
		autoplay: '自動で次章へ',
		checks: 'チェック項目',
		fidelity: '忠実度チェック',
		review: '文体レビュー',
		proofread: '原文の照合',
		proofVerbatim: '逐字照合',
		proofPara: '段落通読',
		proofDigest: '要約表示',
		sourceFiles: '原文ファイル',
		fileTitle: '原文ファイルをドロップ',
		fileDesc: 'EPUB・TXT・PDF に対応、複数選択可',
		fileAction: 'ファイルを選択',
		modelKey: 'モデルAPIキー',
		keyHint: 'この端末にのみ保存され、モデル呼び出しに使われます',
		pace: '制作ペース',
		paceGlobalValue: '一定ペース（グローバル既定）',
		paceSteady: '一定ペース',
		paceRush: '納期優先',
		pacePolish: 'じっくり推敲',
		chapterList: '章の一覧',
		rows: [
			{ title: '雨夜の出会い', subtitle: '約 3,200 字 · 公開済み' },
			{ title: '郵便箱の名前', subtitle: '約 2,800 字 · 挿絵制作中' },
			{ title: '霧の列車', subtitle: '約 3,600 字 · 定稿待ち' },
		],
		statusRow: 'ステータス表示',
		swDraft: '下書き',
		swQueued: '待機中',
		swDone: '完了',
		swPending: '要確認',
		swFailed: '失敗',
		stIdle: 'キュー空',
		stPainting: '描画中',
		stPublished: '公開済み',
		stProducing: '制作中',
		showSecret: '表示',
		hideSecret: '非表示',
		stPending: '要確認',
		stFailed: 'レンダリング失敗',
		stAnalyzing: '解析中',
		chips: ['キャラクター', 'シーン', '小道具', '世界観'],
		pmIllustration: '挿絵の進捗',
		pmChapter: '章の進捗',
		pmStyle: '画風を解析中',
		meta: ['第 3 章 · 霧の列車', '対応待ち 2 件', '10 分前に更新'],
		moreActions: 'その他の操作',
		chapterActions: '章の操作',
		ddRename: '名前を変更',
		ddCopy: 'プリセットをコピー',
		ddDelete: '削除',
		collapseShow: '補足説明を開く',
		collapseHide: '補足説明を閉じる',
		collapseBody:
			'補足説明は定稿前だけ有効です。章の下書きと一緒に脚本家へ渡り、この場面で伏せるべき謎とまだ出してはいけない設定を明記します。',
		emptyTitle: '通知はありません',
		emptyText: '制作が完了したり対応が必要になると、ここでお知らせします。',
		sunkenNote:
			'サンクンサーフェス上の小さな説明文。ライト・ダーク両テーマでコントラストが読みやすさを保つか確かめます。',
		seriesLabel: 'シリーズカラー',
		flowView: (stage) => `ステージを確認：${stage}`,
		filesPicked: (files) =>
			files.length
				? `${files.length} 件のファイルを選択：${files.join('、')}`
				: 'ファイル未選択：—',
		lastAction: (label) => `最近の操作：${label}`,
		shellNav: ['ライブラリ', '画風', '利用量', '設定'],
		shellWorkLabel: '現在の作品',
		shellWorkNav: ['制作室', '設定集', '脚本', '試遊'],
		shellQueue: '待機中',
	},
}
