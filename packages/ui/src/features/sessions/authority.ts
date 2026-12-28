import type { DraftContent, SessionEntryDto } from '@novelive/creator/contract'
import { scoped } from '../../i18n'

const t = scoped('sessions')

export function authorityLabel(scope: NonNullable<DraftContent['authority']>) {
	switch (scope) {
		case 'read_only':
			return t('只读')
		case 'no_images':
			return t('不出图')
		case 'selected_lines':
			return t('只改选段')
	}
}

export function turnLabel({ authority, effectiveAt }: SessionEntryDto) {
	const scope = authority && authorityLabel(authority)
	const timing =
		effectiveAt === 'next_turn'
			? t('本轮纠正')
			: effectiveAt === 'after_turn'
				? t('之后再做')
				: effectiveAt === 'queued'
					? t('已排队')
					: effectiveAt === 'now' && scope
						? t('本轮')
						: undefined
	return scope && timing ? `${timing} · ${scope}` : (scope ?? timing)
}
