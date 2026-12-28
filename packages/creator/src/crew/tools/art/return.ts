import type { AssetRegistryEntry } from '../../../domain/assets'
import {
	type Aftermath,
	eventStarts,
	returnFindings,
	type ScenePlan,
	type VisibleChange,
} from '../../../domain/screening'
import type { ReadChapterScriptsResult } from '../../../domain/script'
import type { DirectSceneInput } from './direct-schema'
import { type SceneSelection, selectScene } from './performances'
import type { ArtToolsContext, DirectiveInputItem } from './types'

/** Recompile through already delivered following scenes only when an earlier delivery can affect their inherited stage. */
export function verifyReturns(
	ctx: ArtToolsContext,
	chapter: ReadChapterScriptsResult,
	index: number,
	source: string,
	assets: Map<string, AssetRegistryEntry>,
	select: () => SceneSelection | undefined,
	depicted: (id: string) => readonly string[] | undefined,
	poses: Set<string>,
	directives: readonly DirectiveInputItem[],
	input: DirectSceneInput,
	previous: readonly Aftermath[],
	changes: readonly VisibleChange[],
): ScenePlan {
	const { sceneId } = input
	const remaining = ctx.direction?.remaining
	const automatic = ctx.direction && ctx.direction.automatic !== false
	const isPose = (id: string) => poses.has(id)
	const required = new Set<string>()
	if (automatic)
		for (const { op, asset } of directives) {
			if (!asset || asset === 'none') continue
			let id = asset
			if (!assets.has(asset)) {
				for (const entry of assets.values())
					if (entry.aliases.includes(asset)) {
						id = entry.id
						break
					}
			}
			if (op === 'cg' || isPose(id)) required.add(id)
			else if (op === 'face' && id.split('/').length === 2) {
				const [actor, face] = id.split('/')
				for (const pose of poses)
					if (pose.startsWith(`${actor}/`) && pose.endsWith(`/${face}`)) {
						required.add(id)
						break
					}
			}
		}
	const own = previous.filter((p) => p.sceneId === sceneId)
	if (!input.aftermath && !required.size && (!automatic || !previous.length))
		return own.length ? { aftermath: own } : {}
	// 只核对与本场连续交付的片段。中间未交的场次可能提前结束事件，
	// 或另有切回安排，不能用缺口另一端的临时舞台绑定落点。
	let first = index
	let last = index
	if (automatic && remaining) {
		while (first > 0 && !remaining.has(chapter.scenes[first - 1].sceneId))
			first--
		while (
			last + 1 < chapter.scenes.length &&
			!remaining.has(chapter.scenes[last + 1].sceneId)
		)
			last++
	}
	const tail = chapter.scenes[last]
	const selection =
		last === index
			? select()
			: selectScene(
					ctx,
					{
						...chapter,
						scenes: chapter.scenes.with(index, {
							...chapter.scenes[index],
							source,
						}),
					},
					last,
					tail.parsed[0],
					tail.source,
					assets,
				)
	if (!selection) throw new Error('本场缺少正文句编号，无法核对事件去向。')
	const rows = selection.frames.flatMap(
		({ sceneId, lineId, line, stage, actions }) =>
			line.type === 'text'
				? [{ evidence: { sceneId, lineId }, state: stage, line, actions }]
				: [],
	)
	const starts = new Map<string, string[]>()
	for (const [i, row] of rows.entries()) {
		if (row.evidence.sceneId !== sceneId) continue
		const ids = eventStarts(rows[i - 1]?.state, row.state, isPose, depicted)
		if (ids.length) starts.set(row.evidence.lineId, ids)
	}
	const aftermath: Aftermath[] = []
	for (const item of input.aftermath ?? []) {
		const { lineId, mode, unchanged, retired, absent, resumeLineId } = item
		const ids = starts.get(lineId)
		const asset = item.asset ?? (ids?.length === 1 ? ids[0] : undefined)
		if (
			!asset ||
			!ids?.includes(asset) ||
			aftermath.some((p) => p.lineId === lineId && p.asset === asset)
		)
			throw new Error(
				`#${lineId} 的 aftermath 请绑定本句切入的事件图或关键姿势，同句多项时逐一填 asset，勿重复。`,
			)
		const changed = !!(retired?.length || absent?.length)
		if (
			mode === 'end'
				? changed || resumeLineId
				: changed === !!unchanged || (resumeLineId && !changed)
		)
			throw new Error(
				`#${lineId} 的 aftermath 请列出失效图 retired 或退场者 absent；没有变化才填 unchanged: true。保持到章末仅填 end。`,
			)
		aftermath.push({ ...item, sceneId, asset })
	}
	const declared = aftermath.length ? new Set(aftermath) : undefined
	const seen = new Set<string>()
	for (const [lineId, ids] of starts)
		for (const asset of ids) {
			seen.add(asset)
			const [actor, , face] = asset.split('/')
			const short = face ? `${actor}/${face}` : asset
			seen.add(short)
			if (aftermath.some((p) => p.asset === asset && p.lineId === lineId))
				continue
			const saved = own.find((p) => p.asset === asset && p.lineId === lineId)
			if (saved) aftermath.push(saved)
			else if (required.has(asset) || required.has(short))
				throw new Error(
					`#${lineId}「${asset}」缺少 aftermath，请说明撤下后的画面。`,
				)
		}
	for (const asset of required)
		if (!seen.has(asset))
			throw new Error(
				`「${asset}」在本场没有切入可见画面，请核对事件去向和遮挡。`,
			)
	const delivered = new Set(
		chapter.scenes.slice(first, last + 1).map((s) => s.sceneId),
	)
	const plans = [
		...aftermath,
		...previous.filter(
			(p) => p.sceneId !== sceneId && delivered.has(p.sceneId),
		),
	]
	const landings: NonNullable<ScenePlan['landings']> = []
	const reopen: NonNullable<ScenePlan['reopen']> = []
	const following = new Set(
		chapter.scenes.slice(index + 1, last + 1).map((s) => s.sceneId),
	)
	for (const { index: i, diagnostic, plan } of returnFindings(
		rows,
		plans,
		depicted,
		isPose,
		{
			complete: last === chapter.scenes.length - 1,
			changes,
			declared,
			bind(plan, landing) {
				if (plan.sceneId === sceneId) plan.landing = landing
				else if (
					!plan.landing ||
					landing.sceneId === sceneId ||
					(landing.resumeKey && !plan.landing?.resumeKey)
				)
					landings.push({
						sceneId: plan.sceneId,
						lineId: plan.lineId,
						asset: plan.asset,
						landing,
					})
			},
		},
	)) {
		const cue = rows[i].evidence
		const message = `#${cue.lineId}：${diagnostic}`
		// 之前已交的章末约定和新场的切入冲突时，不能只让新场删掉这次事件。
		if (
			plan.sceneId !== sceneId &&
			cue.sceneId === sceneId &&
			plan.mode === 'end'
		) {
			reopen.push({ sceneId: plan.sceneId, message })
			continue
		}
		if (following.has(cue.sceneId)) {
			if (!remaining?.has(cue.sceneId))
				reopen.push({ sceneId: cue.sceneId, message })
		} else if (cue.sceneId === sceneId) throw new Error(message)
	}
	return {
		...(aftermath.length ? { aftermath } : {}),
		...(landings.length ? { landings } : {}),
		...(reopen.length ? { reopen } : {}),
	}
}
