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
		'name、major（主要角色 true，配角 false）、firstSeenChapter（首次登场章节编号）；外貌填 appearance.description，视觉锚点和主色填在 appearance 内；造型填 costumes 数组，每项含 id、description、fromChapter',
	location: 'name、description',
	relation: 'from、to（已保存的角色编号）、description',
	timeline: 'chapterId（目录中的章节编号）、event（单个事件的文本）',
	foreshadowing:
		'description、plantedChapter（埋设处章节编号）；可选 resolvedChapter',
	style: 'description；可选 narration',
	glossary: 'original、written、category；可选 pronunciation、note',
	outline: 'overview、chapters（每章一个 {chapterId, progress}）、summary',
}

export const BIBLE_WRITE_DESCRIPTION = [
	'写入或更新设定集，每次 entry 只提交一条记录（大纲章节按章节列表填写），不把多条设定记录嵌套成列表。除分卷大纲外，entry 必须包含稳定的 id（小写字母、数字、下划线或连字符），以及下列类别对应的字段。更新已有条目可只提交 id 和修改的字段。',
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
