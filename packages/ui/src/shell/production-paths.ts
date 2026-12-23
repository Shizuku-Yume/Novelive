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
