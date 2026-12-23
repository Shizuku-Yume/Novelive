import { msg, scoped } from '../i18n'

const t = scoped('format')

/**
 * 设定集／运行记录共用的字段词典：把 bible.get、entity-card、结构化
 * diff 里出现的键翻成创作者看得懂的本地化标签。未知键返回
 * undefined——调用方（Bible、Runs 等渲染层）据此省略这一行，
 * 绝不退回到英文 humanizeKey 把原始键名露在界面上。
 */

// 与 pages/bible/valueFormat.ts 的 fieldLabels 保持一致的词条；
// 两边词表是同一份语义，这里收录的是渲染层共用的并集。
const fieldLabels: Record<string, string> = {
	name: msg('名字'),
	originalName: msg('原文名字'),
	aliases: msg('别名'),
	addresses: msg('称呼'),
	speakerId: msg('说话人'),
	identity: msg('身份'),
	stature: msg('身高比例'),
	personality: msg('性格'),
	speech: msg('说话方式'),
	appearance: msg('外貌'),
	description: msg('描述'),
	anchorFeatures: msg('锚点特征'),
	keyColors: msg('关键颜色'),
	hair: msg('发色'),
	eyes: msg('瞳色'),
	clothing: msg('服装'),
	figure: msg('人物标签'),
	gender: msg('性别'),
	age: msg('年龄段'),
	costumes: msg('造型'),
	expressions: msg('表情'),
	references: msg('参考图'),
	voice: msg('声音'),
	samples: msg('样本'),
	notes: msg('备注'),
	quote: msg('引文'),
	evidence: msg('依据'),
	tags: msg('标签'),
	knows: msg('已知事实'),
	changes: msg('剧情变化'),
	firstSeenChapter: msg('首次出场'),
	revealedChapter: msg('揭示章节'),
	fromChapter: msg('起始章'),
	toChapter: msg('结束章'),
	storyTime: msg('故事时间'),
	status: msg('状态'),
	category: msg('类别'),
	original: msg('原文写法'),
	written: msg('作品写法'),
	pronunciation: msg('注音'),
	reading: msg('读法'),
	narration: msg('旁白语气'),
	supplement: msg('补充'),
	assetType: msg('素材类型'),
	origin: msg('来源'),
	variants: msg('变体'),
	conflict: msg('冲突'),
	// valueFormat.fieldLabels 里已有、跨页共用的键
	major: msg('主要角色'),
	fact: msg('事实'),
	field: msg('字段'),
	value: msg('内容'),
	from: msg('角色'),
	to: msg('关联角色'),
	event: msg('事件'),
	plantedChapter: msg('埋设章节'),
	resolvedChapter: msg('回收章节'),
	note: msg('备注'),
	chapterId: msg('章节'),
	// 通用容器字段：列表／卡片区块的标题与正文
	title: msg('标题'),
	summary: msg('摘要'),
	details: msg('详情'),
	items: msg('条目'),
	label: msg('标签'),
	text: msg('文本'),
	content: msg('内容'),
}

/**
 * 已知字段 → 本地化标签。查不到返回 undefined：未知键应整行省略，
 * 而不是把英文键名 humanize 后上屏。
 */
export function bibleFieldLabel(key: string): string | undefined {
	const label = fieldLabels[key]
	return label ? t(label) : undefined
}

/**
 * 内部实现细节永不渲染的键：内部 id、素材路径、缓存与运行元数据、
 * 结构占位键在任意深度一律舍弃——它们对创作者没有意义。
 */
export const hiddenBibleKeys: ReadonlySet<string> = new Set([
	'id',
	'path',
	'hash',
	'inputHash',
	'cachePath',
	'archivePath',
	'runId',
	'workflowId',
	'scopeKey',
	'paragraphId',
	'chapterId',
	'sources',
	'styleId',
	'version',
	'kind',
	'slot',
	'confidence',
	'occurrences',
	'reuse',
	'major',
	'speakerId',
	'from',
	'to',
	'characterId',
	'locationId',
	'costumeId',
	'expressionId',
	'variantId',
	'assetId',
	'workId',
	'volumeId',
	'createdAt',
	'updatedAt',
	'revision',
	'key',
	'order',
	'index',
	'sortOrder',
	'meta',
	'raw',
	'data',
	'extra',
	'internal',
	'debug',
])

// 枚举值的人性化映射：后端枚举绝不原样上屏；查不到返回 undefined，
// 由调用方决定省略或兜底。取值跨键通用（gender/age/status/…），
// 也有按常见字符串直译的布尔与等级词。
const enumLabels: Record<string, string> = {
	male: msg('男性'),
	female: msg('女性'),
	child: msg('儿童'),
	teen: msg('少年'),
	adult: msg('成年'),
	elder: msg('年长'),
	color: msg('彩色'),
	colour: msg('彩色'),
	mono: msg('黑白'),
	'black-and-white': msg('黑白'),
	high: msg('高'),
	medium: msg('中'),
	low: msg('低'),
	pending: msg('未核对'),
	confirmed: msg('已确认'),
	candidate: msg('候选'),
	conflict: msg('冲突'),
	planted: msg('已埋设'),
	resolved: msg('已回收'),
	unresolved: msg('未回收'),
	reusable: msg('可复用'),
	'one-off': msg('一次性'),
	true: msg('是'),
	false: msg('否'),
	yes: msg('是'),
	no: msg('否'),
	enabled: msg('启用'),
	disabled: msg('禁用'),
	main: msg('主要'),
	supporting: msg('配角'),
	minor: msg('次要'),
}

/**
 * 枚举值 → 本地化文本。key 目前不区分语义（取值表跨键通用），
 * 保留参数以便将来按字段收窄；查不到返回 undefined。
 */
export function bibleEnumLabel(
	_key: string,
	value: string,
): string | undefined {
	const label = enumLabels[value]
	return label ? t(label) : undefined
}

// 术语表类别：英文分类 → 中文类别名。中文输入原样通过，
// 其他不认识的非中文输入一律归为「其他」，绝不透出英文。
const glossaryCategories: Record<string, string> = {
	ability: msg('能力'),
	place: msg('地点'),
	location: msg('地点'),
	title: msg('称号'),
	organization: msg('组织'),
	faction: msg('势力'),
	item: msg('物品'),
	race: msg('种族'),
	magic: msg('魔法'),
	term: msg('术语'),
	person: msg('人物'),
	character: msg('人物'),
	event: msg('事件'),
	concept: msg('概念'),
	skill: msg('技能'),
	weapon: msg('武器'),
	creature: msg('生物'),
	currency: msg('货币'),
	system: msg('体系'),
}

const cjkChar = /[㐀-鿿豈-﫿]/

/**
 * 术语表类别 → 本地化类别名。中文输入原样返回；
 * 未知非中文输入归为「其他」，不让原始英文类别上屏。
 */
export function glossaryCategoryLabel(cat: string): string {
	if (cjkChar.test(cat)) return cat
	const label = glossaryCategories[cat.toLowerCase()]
	return label ? t(label) : t(msg('其他'))
}

/**
 * 章节出处引用（`{ chapterId, paragraphId, quote? }`）的窄化判断：
 * Bible 与 Runs 把这些对象渲染成引用徽章而不是嵌套键值对。
 */
export function isSourceRef(
	value: unknown,
): value is { chapterId: string; paragraphId: string; quote?: string } {
	if (!value || typeof value !== 'object') return false
	const record = value as Record<string, unknown>
	return (
		typeof record.chapterId === 'string' &&
		typeof record.paragraphId === 'string' &&
		(record.quote === undefined || typeof record.quote === 'string')
	)
}
