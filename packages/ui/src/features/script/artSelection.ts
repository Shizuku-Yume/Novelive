import type { DirectionArt, DirectionGroup } from '@novelive/creator/contract'

export type Target = DirectionArt['targets'][number]

export function needsVerification({ status, message }: Target) {
	return status === 'unknown' || message === 'redraw_unknown'
}

export function selectable({ status }: Target) {
	return status === 'ready' || status === 'missing' || status === 'drawing'
}

export function selectImage(
	groups: DirectionGroup[],
	selected: number[],
	assetId: string,
	checked: boolean,
) {
	return groups.flatMap((group, index) =>
		(group.artId === assetId ? checked : selected.includes(index))
			? [index]
			: [],
	)
}

export function requestedImages(
	groups: DirectionGroup[],
	selected: number[],
	targets: Target[],
) {
	const selectedIds = new Set(selected.map((index) => groups[index].artId))
	// The canonical plan has one target per image, even when several edits use it.
	return targets.filter(
		(item) => item.status === 'missing' && selectedIds.has(item.assetId),
	)
}

export function imageAuthorization(items: Target[]) {
	const assetIds = items.map((item) => item.assetId)
	return {
		assetIds,
		imageRequests: assetIds.length,
		redraw: items.some(
			({ status }) =>
				status === 'ready' || status === 'changed' || status === 'unknown',
		),
	}
}

export type DrawSelection = { selected: number[]; assetIds: string[] }

export function resumeSelection(
	groups: DirectionGroup[],
	targets: Target[],
	draw?: DrawSelection,
) {
	if (draw) return afterDrawing(groups, draw.selected, targets, draw.assetIds)
	// A persisted plan has no checkbox history. Missing images are offers,
	// not part of a previous confirmation.
	return groups.flatMap(({ artId }, index) => {
		if (!artId) return [index]
		const target = targets.find((item) => item.assetId === artId)
		return target?.status === 'ready' || target?.status === 'drawing'
			? [index]
			: []
	})
}

export function afterDrawing(
	groups: DirectionGroup[],
	selected: number[],
	targets: Target[],
	requested: string[],
) {
	return groups.flatMap(({ artId }, index) => {
		const target = targets.find((item) => item.assetId === artId)
		if (target && !selectable(target)) return []
		if (selected.includes(index)) return [index]
		// A single-image retry can re-enable a failed dependency, but it must
		// never re-check an individual edit the user opted out of in a shared set.
		return target?.status === 'ready' &&
			!target.message &&
			requested.includes(target.assetId) &&
			!selected.some((i) => groups[i].artId === artId)
			? [index]
			: []
	})
}
