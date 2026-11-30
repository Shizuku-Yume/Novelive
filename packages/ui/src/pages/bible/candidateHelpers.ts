import type { Proposal } from '@novelive/creator/contract'
import {
	Clock,
	Eye,
	Handshake,
	Languages,
	type LucideIcon,
	Mountain,
	Palette,
	Users,
} from 'lucide-react'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { msg, scoped } from '../../i18n'
import type { Bible, BibleEntry } from './bibleHelpers'

const t = scoped('bible')

export type Entry = BibleEntry
export type ProposalEntry = Extract<
	Proposal['payload'],
	{ kind: 'bible' }
>['changes'][number]['entry']

export const categories = [
	['characters', msg('角色')],
	['relations', msg('关系')],
	['locations', msg('地点')],
	['timeline', msg('时间线')],
	['foreshadowing', msg('伏笔')],
	['styles', msg('风格')],
	['glossary', msg('术语')],
] as const
export type CategoryKey = (typeof categories)[number][0]

export const icons: Record<CategoryKey, LucideIcon> = {
	characters: Users,
	relations: Handshake,
	locations: Mountain,
	timeline: Clock,
	foreshadowing: Eye,
	styles: Palette,
	glossary: Languages,
}

/**
 * 设定集页的命令错误 → 人读提示。`not_found` 在格式层是通用的
 * 「找不到相关内容」，在本页可以更具体到作品或卷，因此换成页内文案；
 * 后端原文只进折叠的 detail。
 */
export function bibleError(failure: unknown): HumanizedError {
	const record =
		failure && typeof failure === 'object'
			? (failure as { code?: unknown; message?: unknown })
			: undefined
	if (record?.code === 'not_found')
		return {
			message: t('工程中找不到这部作品或卷。'),
			...(typeof record.message === 'string' && record.message
				? { detail: record.message }
				: {}),
		}
	return humanizeError(failure)
}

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

/** 候选小节标题：按条目类型合成人类可读名，绝不回退到内部 id。 */
export function candidateTitle(
	kind: keyof typeof collection,
	entry: Entry | ProposalEntry,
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

export const collection = {
	character: 'characters',
	location: 'locations',
	glossary: 'glossary',
	relation: 'relations',
	timeline: 'timeline',
	foreshadowing: 'foreshadowing',
	style: 'styles',
} as const

function characterDescription(entry: Entry | ProposalEntry) {
	if ('description' in entry && typeof entry.description === 'string')
		return entry.description
}

export function approvalNotice(proposal: Proposal, bible: Bible) {
	let images = false
	let style = false
	if (proposal.payload.kind === 'bible') {
		for (const { kind, op, entry } of proposal.payload.changes) {
			if (op === 'none') continue
			if (kind === 'character') {
				const current = bible.characters.find(({ id }) => id === entry.id)
				images ||=
					!!current &&
					(op === 'delete' ||
						characterDescription(current) !== characterDescription(entry) ||
						JSON.stringify(current.appearance) !==
							JSON.stringify(entry.appearance) ||
						(current.costumes ?? []).some(
							(costume) =>
								costume.description !==
								entry.costumes?.find(({ id }) => id === costume.id)
									?.description,
						))
			} else if (kind === 'location') {
				const current = bible.locations.find(({ id }) => id === entry.id)
				images ||=
					!!current &&
					(op === 'delete' || current.description !== entry.description)
			} else if (kind === 'style') {
				const current = bible.styles.find(({ id }) => id === entry.id)
				style ||=
					op === 'delete' ||
					!current ||
					(['description', 'narration', 'references'] as const).some(
						(field) =>
							JSON.stringify(current[field]) !== JSON.stringify(entry[field]),
					)
			}
		}
	}
	return (
		t('已接受候选') +
		(images ? t('；受影响的已有图片已标记过期。') : t('。')) +
		(style ? t('风格变更仅提示，不自动过期。') : '')
	)
}
