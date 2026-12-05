import type { Proposal } from '@novelive/creator/contract'
import { scoped } from '../../i18n'
import type { Bible, BibleEntry } from './bibleHelpers'

const t = scoped('bible')

/* 候选条目的展示名合成：按条目类型用条目自身字段、confirmed 列表和
 * 同批候选解析出人类可读名，绝不回退到内部 id。 */

export type Entry = BibleEntry
export type ProposalEntry = Extract<
	Proposal['payload'],
	{ kind: 'bible' }
>['changes'][number]['entry']

/** 候选变更的条目类型 → bibleHelpers 对应 confirmed 列表的键。 */
export const collection = {
	character: 'characters',
	location: 'locations',
	glossary: 'glossary',
	relation: 'relations',
	timeline: 'timeline',
	foreshadowing: 'foreshadowing',
	style: 'styles',
} as const

/** 关系候选条目里 from / to 的展示名： confirmed 列表 → 同批候选 → 通用名，绝不回退到内部 id。 */
function relationSideName(
	id: unknown,
	bible: Bible,
	proposals: readonly Proposal[],
): string {
	if (typeof id !== 'string' || !id) return t('未命名角色')
	const confirmed = bible.characters.find((character) => character.id === id)
	if (confirmed?.name) return confirmed.name
	for (const proposal of proposals) {
		const payload = proposal.payload
		if (payload.kind !== 'bible') continue
		for (const change of payload.changes) {
			if (
				change.kind === 'character' &&
				change.entry.id === id &&
				'name' in change.entry &&
				typeof change.entry.name === 'string' &&
				change.entry.name
			)
				return change.entry.name
		}
	}
	return t('未命名角色')
}

/** 候选小节标题：按条目类型合成人类可读名，绝不回退到内部 id。
 *  条目参数按开放记录读取（候选/已确认条目的 schema 都是开放对象），
 *  传入未知形状时按通用名兜底，绝不透出内部 id。 */
export function candidateTitle(
	kind: keyof typeof collection,
	entry: Entry | ProposalEntry | Record<string, unknown>,
	bible: Bible,
	proposals: readonly Proposal[],
): string {
	const record = entry as Record<string, unknown>
	switch (kind) {
		case 'character':
			return typeof record.name === 'string' && record.name
				? record.name
				: t('未命名角色')
		case 'location':
			return typeof record.name === 'string' && record.name
				? record.name
				: t('未命名条目')
		case 'glossary': {
			const written = typeof record.written === 'string' ? record.written : ''
			const original =
				typeof record.original === 'string' ? record.original : ''
			if (original && written && original !== written)
				return `${original} → ${written}`
			if (written) return written
			if (original) return original
			return t('未命名条目')
		}
		case 'relation':
			return `${relationSideName(record.from, bible, proposals)} → ${relationSideName(record.to, bible, proposals)}`
		case 'timeline':
			return typeof record.event === 'string' && record.event
				? record.event
				: t('未命名条目')
		case 'foreshadowing':
			return typeof record.description === 'string' && record.description
				? record.description
				: t('未命名条目')
		case 'style': {
			const description =
				typeof record.description === 'string' ? record.description.trim() : ''
			return description ? `${t('画风')} · ${description}` : t('画风')
		}
	}
}
