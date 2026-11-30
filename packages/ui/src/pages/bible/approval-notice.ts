import type { Proposal } from '@novelive/creator/contract'
import { scoped } from '../../i18n'
import type { Bible, BibleEntry } from './bibleHelpers'
import type { ProposalEntry } from './candidate-title'

const t = scoped('bible')

/* 接受候选后的提示文案：比对候选与 confirmed 条目的差异，说明哪些
 * 已有图片被标记过期、风格变更仅提示。 */

function characterDescription(entry: BibleEntry | ProposalEntry) {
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
