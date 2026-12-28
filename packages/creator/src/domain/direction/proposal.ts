import { randomUUID } from 'node:crypto'
import type { AssetRegistry } from '@novelive/format/model'
import { stageView } from '@novelive/format/playback'
import type {
	DirectionGroup,
	DirectionNeed,
	DirectionProposal,
	DirectionReply,
} from '../../contract/direction'
import { invalid } from '../rework'
import { applyDirection } from './patch'
import { type Selection, timeline } from './timeline'

type Need = DirectionReply['needArt'][number]
type Plan = DirectionReply['groups'][number]

// The model's proposed ID is local to this response. Never write a candidate over
// an existing entry, including one referenced by a different chapter or volume.
function newId(need: Need) {
	const id = `edit-${randomUUID()}`
	if (need.kind === 'cg') return `cg-${id}`
	const parts = need.assetId.split('/')
	return need.kind === 'background'
		? `${parts[0]}/${id}`
		: `${parts[0]}/${parts[1]}/${id}`
}

export function plannedEntry(
	selection: Selection,
	need: Need,
): AssetRegistry['entries'][number] {
	const {
		assetId,
		baseAssetId,
		kind,
		name,
		reason,
		description,
		characters,
		locationId,
	} = need
	if (![name, reason, description].every((s) => s.trim()))
		invalid('请说明补图的名称、画面与原因。')
	const { assets, speakers } = selection.options
	if (assets.some((a) => a.id === assetId || a.aliases.includes(assetId)))
		invalid(`「${assetId}」已有素材，不能覆盖。`)
	const base = baseAssetId
		? assets.find((a) => a.id === baseAssetId && a.status === 'drawn')
		: undefined
	if (baseAssetId && !base) invalid(`参考图「${baseAssetId}」不可用。`)
	const [owner, outfit, face] = assetId.split('/')
	if (kind === 'cg') {
		if (!assetId.startsWith('cg-') || outfit)
			invalid('剧情插画请使用 cg- 开头的独立编号。')
		if (characters?.length) {
			const known = new Set(speakers)
			if (characters.some((id) => !known.has(id)))
				invalid('插画里有尚未登记的角色。')
		}
	} else if (kind === 'background') {
		if (
			!outfit ||
			face ||
			(locationId && owner !== locationId) ||
			(base && base.type !== 'location' && base.type !== 'variant')
		)
			invalid('请核对背景的地点、变体和参考图。')
	} else {
		if (
			!face ||
			!base ||
			!['expression', 'character'].includes(base.type) ||
			!base.id.startsWith(`${owner}/${outfit}/`)
		)
			invalid('姿势和表情必须参考同一角色、同一造型的已画立绘。')
	}
	return {
		id: assetId,
		type:
			kind === 'background'
				? base
					? 'variant'
					: 'location'
				: kind === 'cg'
					? 'cg'
					: 'expression',
		path: `editor/unavailable/${assetId}.webp`,
		status: 'drawn',
		aliases: [],
		...(kind === 'cg' &&
			(characters || locationId) && {
				depicts: { characters: characters ?? [], location: locationId },
			}),
	}
}

// Compile only in this temporary selection. Neither the preview renderer nor the
// project registry receives an unpainted entry.
function projectGroups(
	selection: Selection,
	plans: Plan[],
	needs: DirectionNeed[],
) {
	if (!needs.length) return { ...applyDirection(selection, plans), needArt: [] }
	const targets = new Set(needs.map((need) => need.assetId))
	if (targets.size !== needs.length) invalid('补图的编号不能重复。')
	const options = {
		...selection.options,
		assets: [
			...selection.options.assets,
			...needs.map((n) => plannedEntry(selection, n)),
		],
	}
	const draft = { ...selection, options }
	const result = applyDirection(draft, plans, true)
	const used = new Set<string>()
	const groups: DirectionGroup[] = result.groups.map((group) => {
		const images = new Set(
			group.ops.flatMap((o) =>
				o.asset && targets.has(o.asset) ? [o.asset] : [],
			),
		)
		if (images.size > 1) invalid('每组改动只能依赖一张新图。')
		const [artId] = images
		if (group.influence)
			invalid('补图会改变选段外的演出，请指定恢复句或扩大选段。')
		if (!artId) return group
		used.add(artId)
		return { ...group, artId }
	})
	if (used.size !== targets.size) invalid('补图必须有对应的演出改动。')
	const { frames } = timeline(result.scenes, options)
	const { input, from, to, lines } = selection
	const selected = new Set(lines.slice(from, to + 1).map((l) => l.lineId))
	const visible = new Map<string, string[]>()
	for (const f of frames) {
		if (f.sceneId !== input.sceneId || !selected.has(f.lineId)) continue
		const { cover, background, sprites } = stageView(f.stage)
		const note = (id: string) => {
			if (!targets.has(id)) return
			const ids = visible.get(id) ?? []
			ids.push(f.lineId)
			visible.set(id, ids)
		}
		if (cover) note(cover)
		else {
			if (background) note(background)
			for (const s of sprites) note(s.assetId)
		}
	}
	const needArt = needs.map((need) => {
		const ids = visible.get(need.assetId)
		if (!ids?.length) invalid(`「${need.name}」在选段里看不到，不需要绘制。`)
		return { ...need, lineIds: ids }
	})
	return { groups, scenes: result.scenes, needArt }
}

export function renderDirection(
	selection: Selection,
	groups: DirectionGroup[],
	needs: DirectionNeed[],
) {
	return projectGroups(selection, groups, needs)
}

export function planDirection(
	selection: Selection,
	basis: string,
	reply: DirectionReply,
): Omit<DirectionProposal, 'art'> {
	const { sceneId, fromLineId, toLineId } = selection.input
	const { reason } = reply
	const ids = new Map<string, string>()
	const needArt: DirectionNeed[] = reply.needArt.map((need) => {
		if (ids.has(need.assetId)) invalid('补图编号重复。')
		plannedEntry(selection, need)
		const assetId = newId(need)
		ids.set(need.assetId, assetId)
		return { ...need, assetId, lineIds: [] }
	})
	const plans = ids.size
		? reply.groups.map(({ reason, ops }) => ({
				reason,
				ops: ops.map((op) =>
					op.asset && ids.has(op.asset)
						? { ...op, asset: ids.get(op.asset) }
						: op,
				),
			}))
		: reply.groups
	const result = projectGroups(selection, plans, needArt)
	const groups: DirectionGroup[] = result.groups
	const scenes = needArt.length
		? applyDirection(
				selection,
				groups.filter((g) => !g.artId),
			).scenes
		: result.scenes
	return {
		sceneId,
		fromLineId,
		toLineId,
		reason,
		basis,
		needArt: result.needArt,
		groups,
		scenes,
	}
}
