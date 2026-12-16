/**
 * KitLayoutMediaViews 的四语样例文案（「雾港来信」改编语境）：
 * 单独成文件以避免视图文件超过 1500 行上限。
 */

export type GalleryLang = 'zh-CN' | 'zh-TW' | 'en' | 'ja'

type ErrAction = { label: string; desc: string; primary?: boolean }
type ErrItem = { title: string; subtitle: string }

export type ViewsCopy = {
	workTitle: string
	t1Title: string
	t1Parent: string
	t1Edit: string
	t1NewLook: string
	secSplit: string
	splitMainTitle: string
	splitKvs: [string, string][]
	splitRightTitle: string
	splitRightNotes: string[]
	splitCollapsed: string
	secTiles: string
	secGrid: string
	secCrew: string
	secZoom: string
	gridExpr: string
	gridScene: string
	actionReplace: string
	actionRedraw: string
	tileActionIdle: string
	lastTileAction: (label: string) => string
	captions: {
		expression: string
		portrait: string
		scene: string
		look: string
		style: string
		redraw: string
		stripScene: string
		stripCast: string
		cover: string
		coverNotice: string
		avatar: string
		avatarSm: string
		selectable: string
		selectedOn: string
		selectedOff: string
		zoomScene: string
		zoomLocation: string
		coverSm: string
		coverFill: string
		crew: string[]
	}
	t2Title: string
	t2Context: string
	t2Back: string
	t2Save: string
	tabWorkbench: string
	tabErrorfit: string
	tabStage: string
	railStages: string[]
	navSection: string
	volumeTitles: [string, string]
	chapterTitles: string[]
	chapterTitle: (n: number, title: string) => string
	sceneNames: string[]
	sceneStatus: string[]
	collapsedAside: string
	profileSection: string
	kvRows: [string, string][]
	exprSection: string
	bio: string[]
	outfitsSection: string
	outfitNames: string[]
	relatedSection: string
	appearsSection: string
	appears: string[]
	errSection: string
	errItems: ErrItem[]
	errScene: string
	errBanner: string
	errUsage: string
	errAsk: string
	errActionsTitle: string
	errActions: ErrAction[]
	stagePreview: string
	stageLine: string
	stageSpeaker: string
	stageOpen: string
	stageClose: string
	stageHint: string
}

export const COPY: Record<GalleryLang, ViewsCopy> = {
	'zh-CN': {
		workTitle: '雾港来信',
		t1Title: '沈听雨',
		t1Parent: '设定集',
		t1Edit: '编辑设定',
		t1NewLook: '生成新造型',
		secSplit: '双列响应式分栏 · 1440 收起右列',
		splitMainTitle: '作品基础设定',
		splitKvs: [
			['作品名', '雾港来信'],
			['文风预设', '忠实原著 · 保留悬念留白'],
			['分卷规划', '2 卷 · 共 16 章'],
		],
		splitRightTitle: '结构预览',
		splitRightNotes: [
			'窗口宽度 ≥ 1440 时，此 420 宽右列常驻展示导入校验与目录结构预览。',
			'低于 1440 时自动收起，摘要回流至左列顶部，主表单保持完整可用宽度。',
		],
		splitCollapsed: '结构预览 · 2 卷 16 章 · 已通过导入校验',
		secTiles: '固定图格',
		secGrid: '图格网格',
		secCrew: '制作组与封面',
		secZoom: '主图与地点',
		gridExpr: '表情格 · 列数随窗口增加',
		gridScene: '场景格 · 列数随窗口增加',
		actionReplace: '替换图片',
		actionRedraw: '重画这张',
		tileActionIdle: '悬停或键盘聚焦图格以显示操作',
		lastTileAction: (label) => `最近图格操作：${label}`,
		captions: {
			expression: '表情 · 120×120',
			portrait: '立绘 · 180×240',
			scene: '场景 · 240×135',
			look: '造型 · 90×120',
			style: '画风样张 · 120×90',
			redraw: '重画范围 · 160×120',
			stripScene: '本场画面条 · 高 64',
			stripCast: '角色画面条',
			cover: '小封面 · 32',
			coverNotice: '通知封面 · 28',
			avatar: '头像 · 32',
			avatarSm: '头像 · 24',
			selectable: '点击切换选中',
			selectedOn: '已选中',
			selectedOff: '未选中',
			zoomScene: '常规主图 · 最高 420px / 45vh',
			zoomLocation: '地点主图 · 最高 360px / 40vh',
			coverSm: '书库小封面',
			coverFill: '卡片封面',
			crew: ['制片', '资料员', '编剧', '审稿', '导演', '画师', '美术监修'],
		},
		t2Title: '沈听雨',
		t2Context: '设定集 · 主要角色',
		t2Back: '返回设定集',
		t2Save: '保存设定',
		tabWorkbench: '角色工作台',
		tabErrorfit: '素材出错',
		tabStage: '舞台预览',
		railStages: [
			'导入',
			'目录',
			'插图',
			'画风',
			'主要角色',
			'首章',
			'连续制作',
		],
		navSection: '章节与场次',
		volumeTitles: ['第一卷 · 雾起灯塔', '第二卷 · 归航潮信'],
		chapterTitles: [
			'雨夜初遇',
			'信箱里的名字',
			'雾中列车',
			'灯塔熄灭的晚上',
			'回信',
			'潮间带',
			'北方航线',
			'最后一班渡船',
		],
		sceneNames: ['开场', '对峙', '灯下'],
		chapterTitle: (n, title) => `第 ${n} 章 · ${title}`,
		sceneStatus: ['已发布', '制作中', '等待'],
		collapsedAside: '3 套新造型 · 4 位参与成员 · 4 个登场章节',
		profileSection: '角色档案',
		kvRows: [
			['身份', '灯塔看守人之女，兼管港口的旧信箱'],
			['初登场', '第 1 章 · 雨夜初遇'],
			['音色参考', '低语系女声，句尾常带海风般的停顿'],
			['关联章节', '第 1、3、5、8 章'],
		],
		exprSection: '表情库',
		bio: [
			'沈听雨在雾港出生，灯塔值班室就是她的阁楼。父亲守灯，她守着楼下那只绿漆剥落的信箱——海员的信在雾季里常常只有她能送到。',
			'她不习惯直视别人的眼睛，说话时总先看一眼窗上的雨。镇里的人说她安静，只有邮差顾北楼知道，她把没寄出的回信都折成了纸船。',
			'改编时保留原著里「先听雨、再见人」的出场节奏：她的第一场立绘只有背影与半张侧脸，正脸要到第 3 章的灯塔里才给。',
			'造型上，她常年穿一件父亲的旧雨斗篷，兜帽边缘压出一圈深色水痕；领口那条陶土色围巾是母亲留下的，是全身上下唯一的暖色。',
			'表情库按「低垂」「侧望」「被喊住时回头」三组整理，避免大幅度的喜怒——她的情绪靠雨水和灯光衬托，不靠眉毛。',
			'与顾北楼的对手戏多在码头与信箱边，台词短、停顿长；脚本里用大量空白行替代内心独白，这些空白在画面上由雾和灯补上。',
			'第 5 章她第一次独自登上灯室，把一封迟到的信举在透镜前借光读完——这一场没有对白，只有菲涅尔透镜一圈一圈的暖光。',
			'结局的渡船在最后一班雾笛声里离岸，她把灯塔的备用钥匙挂在信箱内侧，算是把港口交还给下一个雨季。',
		],
		outfitsSection: '新造型候选',
		outfitNames: ['雨斗篷 · 暮色', '雨斗篷 · 雾白', '灯室值夜', '渡船送别'],
		relatedSection: '参与成员',
		appearsSection: '登场章节',
		appears: [
			'第 1 章 · 雨夜初遇',
			'第 3 章 · 雾中列车',
			'第 5 章 · 回信',
			'第 8 章 · 最后一班渡船',
		],
		errSection: '出错图片',
		errItems: [
			{ title: '第 3 章 · 雾中列车', subtitle: '场景图 · 渲染失败' },
			{ title: '第 3 章 · 无人月台', subtitle: '背景 · 渲染失败' },
			{ title: '第 5 章 · 灯室', subtitle: '剧情插图 · 已中断' },
		],
		errScene: '本场画面',
		errBanner:
			'场景图渲染失败：构图偏离本场的雨夜月台。已尝试 2 次，上次失败的画面已保留。',
		errUsage: '使用位置 · 第 3 章第 2 场 · 其余画面已保留',
		errAsk: '找画师改',
		errActionsTitle: '怎么处理',
		errActions: [
			{
				label: '原样重试',
				desc: '只按原要求重画这张，其余图不动。',
				primary: true,
			},
			{
				label: '改画面再画',
				desc: '先比较新旧方案，同意后按新方案画。',
			},
			{
				label: '先用占位发布',
				desc: '用占位图继续检查发布条件，保留补图提醒。',
			},
			{
				label: '跳过这张',
				desc: '移除可省略的引用，不写占位。',
			},
		],
		stagePreview: '舞台预览',
		stageLine: '——雾，比信里写的还要浓。',
		stageSpeaker: '沈听雨',
		stageOpen: '进入全屏舞台',
		stageClose: '退出舞台',
		stageHint: '全屏舞台为固定定位铺满视口，按 Esc 或右上角按钮退出。',
	},
	'zh-TW': {
		workTitle: '霧港來信',
		t1Title: '沈聽雨',
		t1Parent: '設定集',
		t1Edit: '編輯設定',
		t1NewLook: '生成新造型',
		secSplit: '雙列響應式分欄 · 1440 收合右列',
		splitMainTitle: '作品基礎設定',
		splitKvs: [
			['作品名', '霧港來信'],
			['文風預設', '忠實原著 · 保留懸念留白'],
			['分卷規劃', '2 卷 · 共 16 章'],
		],
		splitRightTitle: '結構預覽',
		splitRightNotes: [
			'視窗寬度 ≥ 1440 時，此 420 寬右列常駐展示匯入校驗與目錄結構預覽。',
			'低於 1440 時自動收合，摘要回流至左列頂部，主表單保持完整可用寬度。',
		],
		splitCollapsed: '結構預覽 · 2 卷 16 章 · 已通過匯入校驗',
		secTiles: '固定圖格',
		secGrid: '圖格網格',
		secCrew: '製作組與封面',
		secZoom: '主圖與地點',
		gridExpr: '表情格 · 列數隨視窗增加',
		gridScene: '場景格 · 列數隨視窗增加',
		actionReplace: '替換圖片',
		actionRedraw: '重畫這張',
		tileActionIdle: '懸停或鍵盤聚焦圖格以顯示操作',
		lastTileAction: (label) => `最近圖格操作：${label}`,
		captions: {
			expression: '表情 · 120×120',
			portrait: '立繪 · 180×240',
			scene: '場景 · 240×135',
			look: '造型 · 90×120',
			style: '畫風樣張 · 120×90',
			redraw: '重畫範圍 · 160×120',
			stripScene: '本場畫面條 · 高 64',
			stripCast: '角色畫面條',
			cover: '小封面 · 32',
			coverNotice: '通知封面 · 28',
			avatar: '頭像 · 32',
			avatarSm: '頭像 · 24',
			selectable: '點擊切換選中',
			selectedOn: '已選中',
			selectedOff: '未選中',
			zoomScene: '常規主圖 · 最高 420px / 45vh',
			zoomLocation: '地點主圖 · 最高 360px / 40vh',
			coverSm: '書庫小封面',
			coverFill: '卡片封面',
			crew: ['製片', '資料員', '編劇', '審稿', '導演', '畫師', '美術監修'],
		},
		t2Title: '沈聽雨',
		t2Context: '設定集 · 主要角色',
		t2Back: '返回設定集',
		t2Save: '儲存設定',
		tabWorkbench: '角色工作台',
		tabErrorfit: '素材出錯',
		tabStage: '舞台預覽',
		railStages: [
			'導入',
			'目錄',
			'插圖',
			'畫風',
			'主要角色',
			'首章',
			'連續製作',
		],
		navSection: '章節與場次',
		volumeTitles: ['第一卷 · 霧起燈塔', '第二卷 · 歸航潮信'],
		chapterTitles: [
			'雨夜初遇',
			'信箱裡的名字',
			'霧中列車',
			'燈塔熄滅的晚上',
			'回信',
			'潮間帶',
			'北方航線',
			'最後一班渡船',
		],
		sceneNames: ['開場', '對峙', '燈下'],
		chapterTitle: (n, title) => `第 ${n} 章 · ${title}`,
		sceneStatus: ['已發布', '製作中', '等待'],
		collapsedAside: '3 套新造型 · 4 位參與成員 · 4 個登場章節',
		profileSection: '角色檔案',
		kvRows: [
			['身份', '燈塔看守人之女，兼管港口的舊信箱'],
			['初登場', '第 1 章 · 雨夜初遇'],
			['音色參考', '低語系女聲，句尾常帶海風般的停頓'],
			['關聯章節', '第 1、3、5、8 章'],
		],
		exprSection: '表情庫',
		bio: [
			'沈聽雨在霧港出生，燈塔值班室就是她的閣樓。父親守燈，她守著樓下那隻綠漆剝落的信箱——海員的信在霧季裡常常只有她能送到。',
			'她不習慣直視別人的眼睛，說話時總先看一眼窗上的雨。鎮裡的人說她安靜，只有郵差顧北樓知道，她把沒寄出的回信都折成了紙船。',
			'改編時保留原著裡「先聽雨、再見人」的出場節奏：她的第一場立繪只有背影與半張側臉，正臉要到第 3 章的燈塔裡才給。',
			'造型上，她常年穿一件父親的舊雨斗篷，兜帽邊緣壓出一圈深色水痕；領口那條陶土色圍巾是母親留下的，是全身上下唯一的暖色。',
			'表情庫按「低垂」「側望」「被喊住時回頭」三組整理，避免大幅度的喜怒——她的情緒靠雨水和燈光襯托，不靠眉毛。',
			'與顧北樓的對手戲多在碼頭與信箱邊，台詞短、停頓長；腳本裡用大量空白行替代內心獨白，這些空白在畫面上由霧和燈補上。',
			'第 5 章她第一次獨自登上燈室，把一封遲到的信舉在透鏡前借光讀完——這一場沒有對白，只有菲涅爾透鏡一圈一圈的暖光。',
			'結局的渡船在最後一班霧笛聲裡離岸，她把燈塔的備用鑰匙掛在信箱內側，算是把港口交還給下一個雨季。',
		],
		outfitsSection: '新造型候選',
		outfitNames: ['雨斗篷 · 暮色', '雨斗篷 · 霧白', '燈室值夜', '渡船送別'],
		relatedSection: '參與成員',
		appearsSection: '登場章節',
		appears: [
			'第 1 章 · 雨夜初遇',
			'第 3 章 · 霧中列車',
			'第 5 章 · 回信',
			'第 8 章 · 最後一班渡船',
		],
		errSection: '出錯圖片',
		errItems: [
			{ title: '第 3 章 · 霧中列車', subtitle: '場景圖 · 渲染失敗' },
			{ title: '第 3 章 · 無人月台', subtitle: '背景 · 渲染失敗' },
			{ title: '第 5 章 · 燈室', subtitle: '劇情插圖 · 已中斷' },
		],
		errScene: '本場畫面',
		errBanner:
			'場景圖渲染失敗：構圖偏離本場的雨夜月台。已嘗試 2 次，上次失敗的畫面已保留。',
		errUsage: '使用位置 · 第 3 章第 2 場 · 其餘畫面已保留',
		errAsk: '找畫師改',
		errActionsTitle: '怎麼處理',
		errActions: [
			{
				label: '原樣重試',
				desc: '只按原要求重畫這張，其餘圖不動。',
				primary: true,
			},
			{
				label: '改畫面再畫',
				desc: '先比較新舊方案，同意後按新方案畫。',
			},
			{
				label: '先用佔位發布',
				desc: '用佔位圖繼續檢查發布條件，保留補圖提醒。',
			},
			{
				label: '跳過這張',
				desc: '移除可省略的引用，不寫佔位。',
			},
		],
		stagePreview: '舞台預覽',
		stageLine: '——霧，比信裡寫的還要濃。',
		stageSpeaker: '沈聽雨',
		stageOpen: '進入全螢幕舞台',
		stageClose: '退出舞台',
		stageHint: '全螢幕舞台為固定定位鋪滿視口，按 Esc 或右上角按鈕退出。',
	},
	en: {
		workTitle: 'Letters from Fogport',
		t1Title: 'Shen Tingyu',
		t1Parent: 'Bible',
		t1Edit: 'Edit Entry',
		t1NewLook: 'New Outfit',
		secSplit: 'Two-column split · collapses below 1440',
		splitMainTitle: 'Work setup',
		splitKvs: [
			['Title', 'Letters from Fogport'],
			['Style preset', 'Faithful to source'],
			['Outline', '2 volumes · 16 chapters'],
		],
		splitRightTitle: 'Structure preview',
		splitRightNotes: [
			'At 1440px and above, this 420px right pane previews import checks and volume structure.',
			'Below 1440px it collapses and summarizes into the top of the main pane.',
		],
		splitCollapsed: 'Structure preview · 2 volumes, 16 chapters · ready',
		secTiles: 'Fixed Tiles',
		secGrid: 'Tile Grids',
		secCrew: 'Crew & Covers',
		secZoom: 'Key & Location Art',
		gridExpr: 'Expression cells · columns grow with viewport',
		gridScene: 'Scene cells · columns grow with viewport',
		actionReplace: 'Replace image',
		actionRedraw: 'Redraw this',
		tileActionIdle: 'Hover or keyboard-focus a tile to reveal actions',
		lastTileAction: (label) => `Last tile action: ${label}`,
		captions: {
			expression: 'Expression · 120×120',
			portrait: 'Portrait · 180×240',
			scene: 'Scene · 240×135',
			look: 'Outfit · 90×120',
			style: 'Style sample · 120×90',
			redraw: 'Redraw area · 160×120',
			stripScene: 'Scene strip · h 64',
			stripCast: 'Cast strip',
			cover: 'Mini cover · 32',
			coverNotice: 'Notice cover · 28',
			avatar: 'Avatar · 32',
			avatarSm: 'Avatar · 24',
			selectable: 'Click to toggle selected',
			selectedOn: 'Selected',
			selectedOff: 'Not selected',
			zoomScene: 'Key art · up to 420px / 45vh',
			zoomLocation: 'Location art · up to 360px / 40vh',
			coverSm: 'Library mini cover',
			coverFill: 'Card cover',
			crew: [
				'Producer',
				'Archivist',
				'Writer',
				'Reviewer',
				'Director',
				'Painter',
				'Art Supervisor',
			],
		},
		t2Title: 'Shen Tingyu',
		t2Context: 'Bible · Main Character',
		t2Back: 'Back to Bible',
		t2Save: 'Save Entry',
		tabWorkbench: 'Character Workbench',
		tabErrorfit: 'Asset Error',
		tabStage: 'Stage Preview',
		railStages: [
			'Import',
			'Outline',
			'Illustrations',
			'Style',
			'Characters',
			'First Chapter',
			'Serialization',
		],
		navSection: 'Chapters & Scenes',
		volumeTitles: [
			'Volume 1 · Fog over the Lighthouse',
			'Volume 2 · Returning Tide',
		],
		chapterTitles: [
			'Rainy-Night Encounter',
			'The Name in the Mailbox',
			'Train in the Fog',
			'The Night the Light Died',
			'The Reply',
			'The Intertidal',
			'Northern Route',
			'The Last Ferry',
		],
		sceneNames: ['Opening', 'Confrontation', 'Lamplight'],
		chapterTitle: (n, title) => `Ch. ${n} · ${title}`,
		sceneStatus: ['Published', 'Producing', 'Waiting'],
		collapsedAside: '3 outfit candidates · 4 crew members · 4 chapters',
		profileSection: 'Character Profile',
		kvRows: [
			['Identity', "Lighthouse keeper's daughter, minder of the old mailbox"],
			['First seen', 'Ch. 1 · Rainy-Night Encounter'],
			['Voice ref', 'Hushed female voice, sea-breeze pauses at line ends'],
			['Chapters', 'Ch. 1, 3, 5, 8'],
		],
		exprSection: 'Expression Library',
		bio: [
			'Shen Tingyu was born in Fogport; the lighthouse watch room is her attic. Her father keeps the light, she keeps the peeling green mailbox below — in fog season, sailors’ letters often reach their doors only through her.',
			'She never meets anyone’s eyes, glancing first at the rain on the glass. The town calls her quiet; only the postman Gu Beilou knows she folds every unsent reply into a paper boat.',
			'The adaptation keeps the novel’s “hear the rain before you see her” pacing: her first portrait is only a back and half a profile, and her face is withheld until the lighthouse scene in Ch. 3.',
			'She wears her father’s old rain cape year-round, the hood rim stained dark by water; the clay scarf at her collar, left by her mother, is the only warm note she carries.',
			'The expression library is grouped into “downcast”, “sideways”, and “caught turning back” — no broad joy or anger; her weather is carried by rain and lamplight, not eyebrows.',
			'Her scenes with Gu Beilou play out along the pier and the mailbox: short lines, long pauses. Blank lines in the script replace inner monologue, and on screen the fog and lamps fill them.',
			'In Ch. 5 she climbs to the lamp room alone for the first time and reads an overdue letter by the lens light — no dialogue, only the Fresnel rings turning in warm circles.',
			'In the ending, the last ferry leaves on the final fog horn; she hangs the spare lighthouse key inside the mailbox, handing the harbor back to the next rainy season.',
		],
		outfitsSection: 'Outfit Candidates',
		outfitNames: [
			'Rain cape · Dusk',
			'Rain cape · Pale fog',
			'Lamp-room night shift',
			'Ferry farewell',
		],
		relatedSection: 'Crew on this character',
		appearsSection: 'Appears In',
		appears: [
			'Ch. 1 · Rainy-Night Encounter',
			'Ch. 3 · Train in the Fog',
			'Ch. 5 · The Reply',
			'Ch. 8 · The Last Ferry',
		],
		errSection: 'Failed Images',
		errItems: [
			{
				title: 'Ch. 3 · Train in the Fog',
				subtitle: 'Scene image · Render failed',
			},
			{
				title: 'Ch. 3 · Empty Platform',
				subtitle: 'Background · Render failed',
			},
			{
				title: 'Ch. 5 · Lamp Room',
				subtitle: 'Story illustration · Interrupted',
			},
		],
		errScene: 'This scene',
		errBanner:
			'Scene image failed to render: the composition drifted from this rainy platform. Tried 2 times; the last failed frame is kept.',
		errUsage: 'Used in Ch. 3 Scene 2 · other frames kept',
		errAsk: 'Ask the painter',
		errActionsTitle: 'How to handle',
		errActions: [
			{
				label: 'Retry as-is',
				desc: 'Redraw this one with the same brief; other images untouched.',
				primary: true,
			},
			{
				label: 'Change the shot',
				desc: 'Compare old and new plans first; paint the new one on approval.',
			},
			{
				label: 'Ship with placeholder',
				desc: 'Keep checking release conditions with a stand-in; a refill reminder stays.',
			},
			{
				label: 'Skip this image',
				desc: 'Drop optional references; no placeholder written.',
			},
		],
		stagePreview: 'Stage Preview',
		stageLine: '—The fog is thicker than the letters said.',
		stageSpeaker: 'Shen Tingyu',
		stageOpen: 'Enter fullscreen stage',
		stageClose: 'Exit stage',
		stageHint:
			'The fullscreen stage is position-fixed to the viewport. Exit with Esc or the top-right button.',
	},
	ja: {
		workTitle: '霧港からの手紙',
		t1Title: '沈聴雨',
		t1Parent: '設定集',
		t1Edit: '設定を編集',
		t1NewLook: '新しい衣装を生成',
		secSplit: '2 カラム分割 · 1440 未満で右列を格納',
		splitMainTitle: '作品の基本設定',
		splitKvs: [
			['作品名', '霧港からの手紙'],
			['文体プリセット', '原作に忠実'],
			['構成', '2 巻 · 全 16 章'],
		],
		splitRightTitle: '構成プレビュー',
		splitRightNotes: [
			'ウィンドウ幅 1440px 以上では、この幅 420px の右列に構成プレビューを表示します。',
			'1440px 未満では自動で格納され、左列上部に要約が折り返されます。',
		],
		splitCollapsed: '構成プレビュー · 全 2 巻 16 章 · 確認済み',
		secTiles: '固定タイル',
		secGrid: 'タイルグリッド',
		secCrew: '制作組と表紙',
		secZoom: 'メインと場所の画像',
		gridExpr: '表情セル · 列数はウィンドウ幅で増加',
		gridScene: 'シーンセル · 列数はウィンドウ幅で増加',
		actionReplace: '画像を差し替え',
		actionRedraw: 'この一枚を描き直す',
		tileActionIdle: 'ホバーまたはキーボードフォーカスで操作を表示',
		lastTileAction: (label) => `最近のタイル操作：${label}`,
		captions: {
			expression: '表情 · 120×120',
			portrait: '立ち絵 · 180×240',
			scene: 'シーン · 240×135',
			look: '衣装 · 90×120',
			style: '画風サンプル · 120×90',
			redraw: '描き直し範囲 · 160×120',
			stripScene: '場面ストリップ · 高 64',
			stripCast: 'キャラストリップ',
			cover: '小表紙 · 32',
			coverNotice: '通知表紙 · 28',
			avatar: 'アバター · 32',
			avatarSm: 'アバター · 24',
			selectable: 'クリックで選択切替',
			selectedOn: '選択中',
			selectedOff: '未選択',
			zoomScene: '通常メイン · 最大 420px / 45vh',
			zoomLocation: '場所メイン · 最大 360px / 40vh',
			coverSm: 'ライブラリ小表紙',
			coverFill: 'カード表紙',
			crew: [
				'プロデューサー',
				'資料員',
				'脚本家',
				'校閲',
				'監督',
				'画家',
				'美術監修',
			],
		},
		t2Title: '沈聴雨',
		t2Context: '設定集 · 主要キャラクター',
		t2Back: '設定集に戻る',
		t2Save: '設定を保存',
		tabWorkbench: 'キャラクター作業台',
		tabErrorfit: '素材エラー',
		tabStage: '舞台プレビュー',
		railStages: [
			'インポート',
			'目次',
			'挿絵',
			'画風',
			'主要キャラクター',
			'第一章',
			'連続制作',
		],
		navSection: '章と場面',
		volumeTitles: ['第一巻 · 霧立つ灯台', '第二巻 · 帰航の潮信'],
		chapterTitles: [
			'雨夜の出会い',
			'郵便箱の名前',
			'霧の列車',
			'灯台の灯った夜',
			'返信',
			'干潟',
			'北の航路',
			'最終便のフェリー',
		],
		sceneNames: ['開幕', '対峙', '灯の下'],
		chapterTitle: (n, title) => `第 ${n} 章 · ${title}`,
		sceneStatus: ['公開済み', '制作中', '待機'],
		collapsedAside: '新衣装 3 案 · 参加メンバー 4 名 · 登場章 4 章',
		profileSection: 'プロフィール',
		kvRows: [
			['身分', '灯台守の娘。港の古い郵便箱を預かる'],
			['初登場', '第 1 章 · 雨夜の出会い'],
			['声の参考', '低めの女声。語尾に潮風のような間'],
			['関連する章', '第 1、3、5、8 章'],
		],
		exprSection: '表情ライブラリ',
		bio: [
			'沈聴雨は霧港で生まれ、灯台の詰め所が彼女の屋根裏部屋だった。父は灯を守り、彼女は麓の緑の剥げた郵便箱を守る——霧の季節、船員の手紙は彼女だけが届けられる。',
			'人の目を見て話すのが苦手で、話す前に窓の雨をひと目見る。町の人は彼女を物静かだと言うが、配達員の顧北楼だけは、彼女が出せなかった返事を紙の舟に折ることを知っている。',
			'翻案では原作の「雨を聞いてから人を見る」出会いのテンポを守る。最初の立ち絵は後ろ姿と横顔だけで、正面の顔は第 3 章の灯台まで出さない。',
			'衣装は一年中、父の古い雨合羽。フードの縁には濃い水跡が残り、襟元の陶器色のスカーフだけが母の形見として唯一の暖色だ。',
			'表情ライブラリは「伏し目」「横を見る」「呼び止められて振り返る」の三組。大きな喜怒哀楽は避け、雨と灯りで感情を運ぶ。',
			'顧北楼との掛け合いは桟橋と郵便箱のそばが多く、台詞は短く間が長い。脚本では空白行が心の声の代わりになり、画面では霧と灯がそれを埋める。',
			'第 5 章、彼女は初めて一人で灯室に登り、届くはずのなかった手紙をレンズの光に透かして読む。台詞はなく、フレネルリングの暖かい輪だけが回る。',
			'結末、最終便のフェリーは最後の霧笛とともに沖へ出る。彼女は灯台の合鍵を郵便箱の内側に掛け、港を次の雨期へ返した。',
		],
		outfitsSection: '新しい衣装候補',
		outfitNames: [
			'雨合羽 · 夕闇',
			'雨合羽 · 霧白',
			'灯室の夜番',
			'フェリーの見送り',
		],
		relatedSection: '参加メンバー',
		appearsSection: '登場する章',
		appears: [
			'第 1 章 · 雨夜の出会い',
			'第 3 章 · 霧の列車',
			'第 5 章 · 返信',
			'第 8 章 · 最終便のフェリー',
		],
		errSection: '失敗した画像',
		errItems: [
			{
				title: '第 3 章 · 霧の列車',
				subtitle: 'シーン画像 · レンダリング失敗',
			},
			{ title: '第 3 章 · 無人のホーム', subtitle: '背景 · レンダリング失敗' },
			{ title: '第 5 章 · 灯室', subtitle: '挿絵 · 中断' },
		],
		errScene: 'この場面',
		errBanner:
			'シーン画像のレンダリングに失敗しました：雨夜のホームから構図がずれています。2 回試行済みで、前回の失敗画面は保持されています。',
		errUsage: '使用位置 · 第 3 章第 2 場 · 他の画面は保持',
		errAsk: '画家に修正を頼む',
		errActionsTitle: '対応を選ぶ',
		errActions: [
			{
				label: 'そのまま再試行',
				desc: '同じ指示でこの一枚だけ描き直します。他は動かしません。',
				primary: true,
			},
			{
				label: '構図を変えて再描画',
				desc: '新旧案を比較し、承認後に新案で描きます。',
			},
			{
				label: '仮画像で公開を進める',
				desc: 'プレースホルダーで公開条件の確認を続け、補充リマインドを残します。',
			},
			{
				label: 'この画像をスキップ',
				desc: '省略可能な参照を外します。プレースホルダーは作りません。',
			},
		],
		stagePreview: '舞台プレビュー',
		stageLine: '——霧は、手紙にあったよりずっと濃い。',
		stageSpeaker: '沈聴雨',
		stageOpen: '全画面の舞台へ',
		stageClose: '舞台を閉じる',
		stageHint:
			'全画面の舞台はビューポートに固定表示されます。Esc または右上のボタンで閉じます。',
	},
}
