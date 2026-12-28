import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import type { StageState } from '@novelive/format/playback'
import type { Scene } from '@novelive/format/script'
import type { AssetRegistryEntry } from '../../../domain/assets'
import {
	type Aftermath,
	checkNarration,
	checkPresence,
	type Narration,
	observeChange,
	type ScenePlan,
	type VisibleChange,
	type VisibleDecision,
	type VoiceOff,
	visibleCast,
} from '../../../domain/screening'
import type { ReadChapterScriptsResult } from '../../../domain/script'
import { type SceneSelection, selectScene } from './performances'
import type {
	ArtToolsContext,
	DirectiveInputItem,
	PlannedAssetInputItem,
} from './types'

export const decisionsSchema = arr(
	obj({
		lineId: str({ minLength: 1 }),
		mode: oneOf([
			'background',
			'pose',
			'cg',
			'light',
			'enter',
			'exit',
			'text',
		] as const),
		target: opt(
			str({ minLength: 1, description: '进出场、人物变化填角色编号。' }),
		),
		reason: opt(str({ description: '保留文字时必填，说明画面为何可以不变。' })),
	}),
	{ description: '按本场审稿交接逐句选择实际演出；一项一次，不加 #。' },
)
export const offscreenSchema = arr(
	obj({
		lineId: str({ minLength: 1 }),
		characterId: str({ minLength: 1 }),
		reaction: opt(
			str({
				minLength: 1,
				description:
					'仅在有意保留听者反应、隐藏来处或原文没有方位依据时，说明为什么不应标明声源。不替代可以交代的方位。',
			}),
		),
	}),
	{
		description:
			'只闻其声或有意不露脸的登场，按本场原句和剧本角色编号逐一标明；清空或压暗可能被错认的人。',
	},
)

/** 随第一场实际使用的镜头登记素材和底图。后场失败时，前场不能替它提前下单。 */
export function allocateShots<
	T extends {
		sceneId: string
		directives: DirectiveInputItem[]
		newAssets?: PlannedAssetInputItem[]
		merges?: Record<string, string>
		replaceScene?: boolean
	},
>(scenes: T[], scripts: ReadonlyMap<string, { parsed: readonly Scene[] }>) {
	const plans = new Map<string, PlannedAssetInputItem>()
	for (const scene of scenes)
		for (const asset of scene.newAssets ?? []) {
			if (!plans.has(asset.id)) plans.set(asset.id, asset)
		}
	if (!plans.size) return
	for (const [index, scene] of scenes.entries()) {
		const needed = new Set<string>()
		function use(op: string, asset?: string) {
			if (!asset || op === 'hide') return
			needed.add(asset)
			const [person, part, face] = asset.split('/')
			if (
				part &&
				!face &&
				(op === 'costume' || op === 'face' || op === 'show')
			) {
				for (const id of plans.keys()) {
					const [actor, outfit, expression] = id.split('/')
					if (
						actor === person &&
						(op === 'face'
							? expression === part
							: outfit === part && expression === 'neutral')
					)
						needed.add(id)
				}
			}
		}
		if (!scene.replaceScene)
			for (const line of scripts.get(scene.sceneId)?.parsed[0]?.lines ?? []) {
				if (line.type === 'action' && typeof line.args.asset === 'string')
					use(line.name, line.args.asset)
			}
		for (const { asset, op } of scene.directives) use(op, asset)
		const newAssets: PlannedAssetInputItem[] = []
		for (const id of needed) {
			const to = scene.merges?.[id]
			if (to) needed.add(to)
			const asset = plans.get(id)
			if (!asset) continue
			newAssets.push(asset)
			plans.delete(id)
			if (asset.base) needed.add(asset.base)
			if (asset.kind === 'expression')
				needed.add(`${id.slice(0, id.lastIndexOf('/'))}/neutral`)
		}
		scenes[index] = { ...scene, newAssets }
	}
}

export interface ChapterShots {
	narration: Narration[]
	aftermath?: Aftermath[]
	changes: VisibleChange[]
	decisions: VisibleDecision[]
	offscreen: VoiceOff[]
}

class ShotError extends Error {}

/** 补交前场会改变已经验收的后场。只编译一次新舞台，按各场原交付逐项复核，不改后场文件。 */
export function verifyFollowing(
	ctx: ArtToolsContext,
	chapter: ReadChapterScriptsResult,
	index: number,
	source: string,
	assets: Map<string, AssetRegistryEntry>,
	depicted: (id: string) => readonly string[] | undefined,
	plan: ChapterShots,
) {
	const remaining = ctx.direction?.remaining
	if (!remaining) return
	const affected = new Set<string>()
	const changes = Map.groupBy(plan.changes, (c) => c.sceneId)
	const narration = Map.groupBy(plan.narration, (n) => n.sceneId)
	let last = index
	for (let i = index + 1; i < chapter.scenes.length; i++) {
		const { sceneId, parsed } = chapter.scenes[i]
		if (
			remaining.has(sceneId) ||
			!(
				changes.has(sceneId) ||
				narration.has(sceneId) ||
				parsed[0]?.lines.some((l) => l.type === 'text' && l.speaker)
			)
		)
			continue
		affected.add(sceneId)
		last = i
	}
	if (last === index) return
	const end = chapter.scenes[last]
	const scenes = chapter.scenes.with(index, {
		...chapter.scenes[index],
		source,
	})
	const selection = selectScene(
		ctx,
		{ ...chapter, scenes },
		last,
		end.parsed[0],
		end.source,
		assets,
	)
	if (!selection)
		throw new Error(`场景 ${end.sceneId} 缺少正文句编号，无法核对继承舞台。`)
	const decisions = Map.groupBy(plan.decisions, (d) => d.sceneId)
	const offscreen = Map.groupBy(plan.offscreen, (v) => v.sceneId)
	const reopen: NonNullable<ScenePlan['reopen']> = []
	const { frames } = selection
	for (const [sceneId, lines] of Map.groupBy(frames, (f) => f.sceneId)) {
		if (!affected.has(sceneId)) continue
		try {
			verifyShots(
				sceneId,
				{ frames, lines },
				changes.get(sceneId) ?? [],
				{
					decisions: decisions.get(sceneId),
					offscreen: offscreen.get(sceneId),
				},
				depicted,
				narration.get(sceneId),
			)
		} catch (error) {
			if (!(error instanceof ShotError)) throw error
			reopen.push({ sceneId, message: error.message })
		}
	}
	return reopen.length ? reopen : undefined
}

/** 只在本场验收，前场仅提供继承舞台。校验通过后才允许保存和登记待绘图。 */
export function verifyShots(
	sceneId: string,
	selection: Pick<SceneSelection, 'frames' | 'lines'> | undefined,
	changes: readonly VisibleChange[],
	{
		decisions = [],
		offscreen = [],
	}: Pick<ScenePlan, 'decisions' | 'offscreen'>,
	depicted: (id: string) => readonly string[] | undefined,
	narration: readonly Narration[] = [],
) {
	if (!selection) throw new Error('本场缺少正文句编号，无法核对演出。')
	// 只需要上一场最后一拍来验证跨场衔接，避免每场重复检查此前全章。
	let prior = selection.frames.indexOf(selection.lines[0]) - 1
	while (prior >= 0 && selection.frames[prior].line.type !== 'text') prior--
	const previous = selection.frames[prior]
	const rows = (
		previous ? [previous, ...selection.lines] : selection.lines
	).flatMap(({ sceneId, lineId, line, stage }) =>
		line.type === 'text'
			? [{ line, state: stage, evidence: { sceneId, lineId } }]
			: [],
	)
	const indices = new Map(
		rows.flatMap(({ evidence }, index) =>
			evidence.sceneId === sceneId ? [[evidence.lineId, index] as const] : [],
		),
	)
	const errors = new Set<string>()
	const advice: string[] = []
	const facts = new Map(changes.map((change) => [change.lineId, change]))
	const answers = new Map(
		decisions.map((decision) => [decision.lineId, decision]),
	)
	for (const [lineId, list] of Map.groupBy(decisions, (d) => d.lineId)) {
		if (!facts.has(lineId))
			errors.add(`#${lineId} 不在本场交接中，请移除该项。`)
		if (list.length > 1) errors.add(`#${lineId} 只交一项 decisions。`)
	}
	const voices = offscreen.map((item) => ({ ...item, sceneId }))
	for (const { lineId, characterId } of voices) {
		const index = indices.get(lineId)
		const row = index === undefined ? undefined : rows[index]
		if (
			!row ||
			(row.line.speaker !== characterId &&
				!facts.get(lineId)?.entrants?.includes(characterId))
		) {
			errors.add(
				`#${lineId} 的说话人或登场者不是 ${characterId}，请核对 offscreen。`,
			)
			continue
		}
		const { state } = row
		const cast = visibleCast(state, depicted)
		if (cast.includes(characterId))
			errors.add(
				`#${lineId} 的 ${characterId} 已在画面里，请移除 offscreen 或让他离画。`,
			)
		else if (
			cast.length &&
			!(state.filter?.effect === 'brightness' && state.filter.value < 1) &&
			(state.cg ||
				state.foreground ||
				Object.values(state.sprites).some(
					(s) => !s.shadow && cast.includes(s.assetId.split('/')[0]),
				))
		) {
			advice.push(
				`#${lineId} 的 ${characterId} 在画外，画面里是 ${cast.join('、')}。若容易把话认到别人身上，请清场或压暗；有意留在听者反应上则保留。`,
			)
		}
	}
	for (const { lineId, change, entrants } of changes) {
		const decision = answers.get(lineId)
		const index = indices.get(lineId)
		if (!decision || index === undefined) {
			errors.add(`#${lineId}「${change}」缺少本场 decisions。`)
			continue
		}
		const { changed, missing, early } = observeChange(
			rows[index - 1]?.state,
			rows[index].state,
			decision,
			entrants,
			depicted,
		)
		const voiced = (id: string) =>
			voices.some((v) => v.lineId === lineId && v.characterId === id)
		// 缺席由 checkPresence 报告；明确选择 enter 时，画外不能证明入场。
		const entryIssue = (id: string) =>
			(!decision.target || decision.target === id) && !voiced(id)
		if (decision.mode === 'text' && !decision.reason?.trim())
			errors.add(`#${lineId} 保留文字请填写 reason，说明画面为什么可以不变。`)
		else if (
			!changed &&
			!(
				decision.mode === 'enter' &&
				(missing.some(entryIssue) || early.some(entryIssue))
			)
		)
			errors.add(
				`#${lineId}「${change}」画面未体现 ${decision.mode}，请核对生效句、人物 target 和插画遮挡，或选 text 并说明理由。`,
			)
		for (const entrant of early)
			if (!voiced(entrant))
				errors.add(
					`#${lineId} 请让 ${entrant} 在登场当句首次入画，或明确标为 offscreen。`,
				)
	}
	for (const { lineId, reason, subjects, visible } of checkNarration(
		rows,
		narration,
		depicted,
	)) {
		errors.add(
			reason === 'early'
				? `#${lineId} 旁白介绍的对象尚不能入画，请移除提前出现的人物，用已有空景承接。`
				: `#${lineId} 旁白在介绍 ${subjects.join('、')}，镜头却指向 ${visible.join('、')}。请用本人、能认出本人的合景或已有空景，不要为介绍安排进场或新画。`,
		)
	}
	const firstSeen = new Map<string, StageState>()
	for (const item of checkPresence(rows, {
		speakerNames: {},
		depicted,
		changes,
		offscreen: voices,
	})) {
		if (item.sceneId !== sceneId) continue
		const { lineId, characterId } = item
		if (item.kind === 'unfocused') {
			const message = `#${lineId} 不易看出 ${characterId} 在哪里开口。优先切回已有近景或立绘，压暗听者；保留群像或反应镜头时，在 voiceSources 填 lineId 和有正文或画面依据的方位 source，不猜左右、不揭身份、不为路人新画立绘。`
			if (
				voices.some((v) => v.lineId === lineId && v.characterId === characterId)
			) {
				const row = rows[item.index]
				const held = [rows[item.index - 1], rows[item.index + 1]].some(
					(other) =>
						other?.line.speaker &&
						other.line.speaker !== characterId &&
						(other.state.foreground ?? other.state.cg) ===
							(row.state.foreground ?? row.state.cg),
				)
				if (item.visibleNames.length > 1 || held)
					errors.add(
						`${message} 确需隐去来处时在 offscreen 的 reaction 说明理由。`,
					)
				else advice.push(message)
			} else errors.add(message)
		} else if (item.kind === 'solo') {
			if ((facts.get(lineId)?.entrants?.length ?? 0) > 1) continue
			// 同句旁白同时写新人和原来在场的对手，拆成独照反而会丢掉反应。
			if (item.entrant && !rows[item.index].line.speaker) {
				const focus = narration.find(
					(n) => n.sceneId === sceneId && n.lineId === lineId,
				)
				if (focus?.subjects.includes(characterId)) {
					const prior = visibleCast(rows[item.index - 1].state, depicted)
					const present = visibleCast(rows[item.index].state, depicted)
					if (
						focus.subjects.some(
							(id) => prior.includes(id) && present.includes(id),
						)
					)
						continue
				}
			}
			// 切回先前露过面的人，不等于新人物第一次登场。
			if (!firstSeen.size)
				for (const frame of selection.frames) {
					if (frame.line.type !== 'text') continue
					for (const id of visibleCast(frame.stage, depicted))
						if (!firstSeen.has(id)) firstSeen.set(id, frame.stage)
				}
			const { line, state } = rows[item.index]
			if (
				item.entrant ||
				(line.speaker === characterId && firstSeen.get(characterId) === state)
			) {
				errors.add(
					`#${lineId} 多人换位，请先让 ${characterId} 独占原句一拍，下一句恢复对手，不加停顿。`,
				)
			} else
				advice.push(
					`#${lineId} 换到 ${characterId}，若不易分清是谁，可让他独占原句一拍再恢复多人站位。`,
				)
		} else
			errors.add(
				`#${lineId} 的 ${characterId} 不在画面里。请让本人上台、出现在该拍插画或群像，或填 offscreen 并清场或压暗其他人。`,
			)
	}
	if (errors.size) throw new ShotError([...errors].join(' '))
	return advice
}
