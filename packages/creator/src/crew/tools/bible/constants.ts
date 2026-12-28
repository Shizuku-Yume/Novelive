import type { ProjectScope } from '@novelive/format/model'
import type { BibleCollectionName } from '../../../domain/bible'
import type { BibleReadCollection } from './types'

export const STANDARD_COLLECTIONS: readonly BibleCollectionName[] = [
	'character',
	'location',
	'relation',
	'timeline',
	'foreshadowing',
	'style',
	'glossary',
]

export const COLLECTION_LABELS: Record<BibleReadCollection, string> = {
	character: '角色',
	location: '地点',
	relation: '关系',
	timeline: '时间线',
	foreshadowing: '伏笔',
	style: '画风',
	glossary: '术语表',
	outline: '分卷大纲',
	all: '全部设定',
}

export const BIBLE_WRITE_FIELDS: Record<
	Exclude<BibleReadCollection, 'all'>,
	string
> = {
	character:
		'name、major（主要角色 true，配角 false）、firstSeenChapter（首次登场章节编号）；identity（身份）、stature（身高相对普通成年人的比例，成年人 1、孩子约 0.75、巨汉约 1.3、掌心大小的精灵 0.1）、personality（性格）、speech（说话方式）；外貌填 appearance.description，只写长相、体型和一直不离身的配饰，会换的衣服写进所属造型，不写某一刻的姿势、动作和地点；视觉锚点和主色填在 appearance 内；造型填 costumes 数组，每项含 id、name（2–6 字短名）、description（逐件写穿戴的款式和颜色，不写中途才得到的武器道具）、fromChapter。角色或单套造型可填 reuse：临时陪衬填 "one-off"（分镜需要时再画），正面对手、后文复现或标志性形态填 "reusable"，不能按出场次数判断。仅限特定事件且不能用常态站姿表现的造型另填 eventOnly: true（仍保留衣着供插画使用，临时坐下不算）；voice.samples 仅有 2–3 条真实引文时填写，每项如 {"paragraphId":"p0001","quote":"下雨了。"}，段号必须用原文返回的字符串，不是数字',
	location: 'name、description',
	relation: 'from、to（已保存的角色编号）、description',
	timeline: 'chapterId（目录中的章节编号）、event（单个事件的文本）',
	foreshadowing:
		'description、plantedChapter（埋设处章节编号）；可选 resolvedChapter',
	style: 'description（画法，不写剧情）；可选 narration',
	glossary: 'original、written、category；可选 pronunciation、note',
	outline:
		'overview、chapters（每章一个 {chapterId, progress, actionScenes}；actionScenes 为原文中需要连续表现动作变化的场面数，没有填 0，无法判断时省略）、summary',
}

export const BIBLE_WRITE_DESCRIPTION = [
	'写入或更新设定集，单条用 entry，同一 collection 的多条记录优先放在顶层 entries 数组，二选一。分卷大纲只用 entry。每条设定必须包含稳定的 id（小写字母或数字开头，可含下划线或连字符），更新已有条目只需 id 和改动字段。按顺序逐条保存，只修正失败项，不要重发整批。',
	'示例：{"collection":"timeline","entries":[{"id":"rain","chapterId":"ch0001","event":"骤雨"},{"id":"sail","chapterId":"ch0001","event":"启航"}]}',
	...Object.entries(BIBLE_WRITE_FIELDS).map(
		([collection, fields]) => `${collection}：${fields}。`,
	),
].join('\n')

export const SCOPE_LABELS: Record<ProjectScope['level'], string> = {
	series: '系列级',
	volume: '分卷级',
	work: '作品级',
}

export const MAX_BIBLE_READ_LIMIT = 100
export const DEFAULT_BIBLE_READ_LIMIT = 30
export const MAX_BIBLE_SEARCH_LIMIT = 30
export const DEFAULT_BIBLE_SEARCH_LIMIT = 20
export const ENTITY_ID_RE = /^[a-z0-9][a-z0-9_-]*$/
