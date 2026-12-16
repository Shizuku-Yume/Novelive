import { generatePath } from 'react-router-dom'

export const productionRoutes = {
	import: '/import',
	editor: '/work/:id/edit',
	bible: '/work/:id/bible',
	play: '/work/:id/play',
	crew: '/work/:id/crew',
} as const

export function workRoute(
	route: Exclude<keyof typeof productionRoutes, 'import'>,
	workId: string,
): string {
	return generatePath(productionRoutes[route], { id: workId })
}

export function crewRoute(
	workId: string,
	params?: {
		role?: string
		session?: string
		anchorKind?: string
		anchorId?: string
		focusKind?: string
		focusId?: string
		focusLabel?: string
		card?: string
		proposal?: string
	},
): string {
	const base = generatePath(productionRoutes.crew, { id: workId })
	if (!params) return base
	const query: string[] = []
	if (params.role) query.push(`role=${encodeURIComponent(params.role)}`)
	if (params.session)
		query.push(`session=${encodeURIComponent(params.session)}`)
	if (params.anchorKind && params.anchorId) {
		query.push(
			`anchor=${encodeURIComponent(params.anchorKind)}:${encodeURIComponent(params.anchorId)}`,
		)
	}
	if (params.focusKind && params.focusId) {
		query.push(
			`focus=${encodeURIComponent(params.focusKind)}:${encodeURIComponent(params.focusId)}`,
		)
	}
	if (params.focusLabel) {
		query.push(`focusLabel=${encodeURIComponent(params.focusLabel)}`)
	}
	if (params.card) query.push(`card=${encodeURIComponent(params.card)}`)
	if (params.proposal) {
		query.push(`proposal=${encodeURIComponent(params.proposal)}`)
	}
	return query.length > 0 ? `${base}?${query.join('&')}` : base
}
