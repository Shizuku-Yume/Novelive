import type { ScreeningFinding } from '../../../contract'
import { contentRevision, type DomainProject } from '../../../domain/project'
import {
	checkNarration,
	checkPresence,
	gazeExchanges,
	readVisiblePlan,
	returnFindings,
	type ScreeningDraft,
	screeningDepicted,
	screeningTimeline,
	stateFindings,
} from '../../../domain/screening'
import { repeatedPassages } from './repeated-passages'
import {
	actionCut,
	compareCut,
	reactionAsset,
	silentTails,
} from './screening-continuity'
import { revertedOutfits, stagingDoubts } from './staging'

type Kind = ScreeningFinding['kind']

export function screenDraft(input: ScreeningDraft, project?: DomainProject) {
	const depicted = screeningDepicted(project, input)
	const { timeline, compiled, endCast, present } = screeningTimeline(
		input,
		depicted,
	)
	const { range } = input
	const indexOf = (id: string) =>
		timeline.findIndex(
			({ evidence: e }) => e.sceneId === range?.sceneId && e.lineId === id,
		)
	const from = range ? indexOf(range.from) : 0
	const through = range ? indexOf(range.through) : timeline.length - 1
	if (range && (from < 0 || through < from))
		throw { code: 'stale_revision', message: '选段已改变，请重新选择。' }
	const scenes = compiled.map(({ scene }, index) => ({
		...scene,
		id: input.scenes[index].sceneId,
	}))
	const heard = new Set(timeline.flatMap(({ line }) => line.speaker ?? []))
	// Use the compiled assets, including resolved aliases, and keep duplicate scene titles distinct.
	const reverted = revertedOutfits(
		compiled.map(({ scene, beats }, index) => ({
			...scene,
			title: scenes[index].id,
			lines: beats.flatMap((b) =>
				b.actions.map((a) => ({
					...a,
					name: a.name === 'costume' ? ('show' as const) : a.name,
					args: { ...a.args, asset: a.assets[0]?.id ?? a.args.asset },
				})),
			),
		})),
	)
	type Group = {
		kind: Kind
		subject: string
		lines: number[]
		earlier?: number
		tail?: ScreeningFinding['tail']
		probe?: ScreeningFinding['probe']
		comparison?: ScreeningFinding['comparison']
		gaze?: ScreeningFinding['gaze']
		lookIds?: string[]
		visibleNames?: string[]
		entrant?: boolean
		narration?: ScreeningFinding['narration']
		focus?: string[]
		returnBasis?: string
	}
	const groups: Group[] = []
	const open = new Map<string, Group>()
	const indexes = new Map<string, number[]>()
	const hit = new Set<number>()
	const add = (at: number, kind: Kind, subject = '') => {
		const key = [timeline[at].evidence.sceneId, kind, subject].join(':')
		const group = open.get(key)
		const last = group?.lines.at(-1)
		if (last === at) return
		if (group && (last === at - 1 || kind === 'flat')) {
			group.lines.push(at)
		} else {
			const next = { kind, subject, lines: [at] }
			groups.push(next)
			open.set(key, next)
		}
		hit.add(at)
	}
	// A range limits the reported lines, never the identity of a continuing issue.
	const inScope = (i: number) =>
		range
			? i >= from - 1 && i <= through + 1
			: !input.sceneId || timeline[i].evidence.sceneId === input.sceneId
	const plan = project
		? readVisiblePlan(project, input.workId, input.chapterId, input.scenes)
		: {
				changes: [],
				decisions: [],
				offscreen: [],
				narration: [],
				aftermath: undefined,
			}
	for (const {
		index,
		kind,
		characterId,
		subject,
		visibleNames,
		entrant,
	} of checkPresence(timeline, {
		speakerNames: input.speakerNames,
		depicted,
		changes: plan.changes,
		offscreen: plan.offscreen,
	})) {
		if (kind === 'solo') continue
		if (kind === 'away') {
			// 已单列缺图，不把同一张占位立绘再报一次缺席。
			if (
				!timeline[index].used.some(
					(a) =>
						a.id.startsWith(`${characterId}/`) && !depicted.available(a.id),
				)
			)
				add(index, kind, characterId)
			continue
		}
		groups.push({ kind, subject, visibleNames, entrant, lines: [index] })
		hit.add(index)
	}
	for (const { index, reason, subjects } of checkNarration(
		timeline,
		plan.narration,
		depicted,
	)) {
		// 用身份参与复查键，不把尚未揭示的姓名送到提示条。
		groups.push({
			kind: 'misattributed',
			subject: '',
			narration: reason,
			focus: subjects,
			lines: [index],
		})
		hit.add(index)
	}
	for (const { index, subject } of stateFindings(
		timeline,
		plan,
		depicted,
		depicted.image,
	)) {
		groups.push({ kind: 'state', subject, lines: [index] })
		hit.add(index)
	}
	const scopedScenes = new Set<string>()
	const opening = compiled[0]?.beats[0]
	let covered: string | null = null
	let checked = 0
	for (const [i, row] of timeline.entries()) {
		const {
			state,
			actions,
			evidence: { sceneId },
			used,
		} = row
		const previous = timeline[i - 1]
		if (!state.cg || actions.some((a) => a.name === 'cg')) covered = null
		if (
			state.cg &&
			previous?.state.cg === state.cg &&
			(previous.evidence.sceneId !== sceneId ||
				actions.some((a) => ['bg', 'show', 'face', 'costume'].includes(a.name)))
		)
			covered = state.cg
		if (inScope(i)) {
			checked++
			scopedScenes.add(sceneId)
		}
		const indexesHere = indexes.get(sceneId) ?? []
		indexesHere.push(i)
		indexes.set(sceneId, indexesHere)
		if (covered && row.view.cover === covered) add(i, 'covered', covered)
		if (row.dark) add(i, 'dark')
		if (row.paused) add(i, 'pause')
		for (const asset of used)
			if (!depicted.drawn(asset.id)) add(i, 'placeholder', asset.id)
		const changed = new Set<string>()
		for (const [index, action] of actions.entries()) {
			if (row.waits.some((w) => w.afterActions === index && w.seconds !== 0))
				changed.clear()
			const { name, assets, args } = action
			if (
				name === 'bg' &&
				!opening?.actions.includes(action) &&
				args.transition === 'fade' &&
				Number(args.duration) > 0
			)
				add(i, 'transition', assets[0].id)
			if (name !== 'face' && name !== 'show' && name !== 'costume') continue
			const id = assets[0]?.id
			if (!id) continue
			const [person, look] = id.split('/')
			if (name === 'face' && changed.has(person)) add(i, 'expression', person)
			changed.add(person)
			const old = Object.values(previous?.state.sprites ?? {}).find(
				(sprite) => sprite.assetId.split('/')[0] === person,
			)
			if (name === 'face' && old && old.assetId.split('/')[1] !== look)
				add(i, 'costume', person)
		}
	}
	if (project) {
		for (const exchange of gazeExchanges(project, input, timeline, compiled)) {
			if (!exchange.lines.some(inScope)) continue
			groups.push({ kind: 'gaze', subject: '', ...exchange })
			for (const line of exchange.lines) hit.add(line)
		}
	}
	for (const replay of repeatedPassages(timeline, indexes)) {
		groups.push({ kind: 'replay', subject: '', ...replay })
		for (const line of replay.lines) hit.add(line)
	}
	const isPose = (id: string) =>
		project?.store.getAsset(input.workId, id)?.metadata.pose === true
	for (const { index, at, subject, plan: event } of returnFindings(
		timeline,
		plan.aftermath ?? [],
		depicted,
		isPose,
		{ image: depicted.image, changes: plan.changes },
	)) {
		const returnBasis = contentRevision([
			event,
			timeline[at - 1]?.basis,
			timeline[at].basis,
		])
		groups.push({ kind: 'state', subject, lines: [index], returnBasis })
		hit.add(index)
	}
	for (const scene of scenes) {
		const rows = indexes.get(scene.id)
		const cast = endCast.get(scene.id)
		if (!rows || !cast || !scopedScenes.has(scene.id)) continue
		const doubts = stagingDoubts(scene, cast, heard, present)
		for (const { doubt, id } of doubts) {
			// The per-beat absence check above also covers a single line of voice-over.
			if (doubt === 'away' || doubt === 'unseen') continue
			for (const i of rows) {
				const row = timeline[i]
				if (
					doubt === 'flat'
						? row.line.speaker === id
						: Object.values(row.state.sprites).some(
								(s) => s.assetId.split('/')[0] === id,
							)
				)
					add(i, doubt, id)
			}
		}
		for (const { id, title } of reverted) {
			if (title !== scene.id) continue
			const i = rows.find((i) =>
				timeline[i].actions.some((a) => a.assets[0]?.id.startsWith(`${id}/`)),
			)
			if (i !== undefined) add(i, 'reverted', id)
		}
		for (const { anchor, end, person, slot } of silentTails(
			timeline,
			rows,
			depicted,
		)) {
			groups.push({
				kind: 'lingering',
				subject: person,
				lines: [anchor, anchor + 1],
				tail: { slot, beats: end - anchor },
			})
			hit.add(anchor)
		}
		let event: number | undefined
		for (const i of rows) {
			if (i === rows[rows.length - 1]) break
			const comparison =
				inScope(i + 1) &&
				compareCut(timeline[i], timeline[i + 1], isPose, depicted)
			if (comparison) {
				groups.push({
					kind: 'continuity',
					subject: '',
					comparison,
					lines: [i + 1],
				})
				hit.add(i + 1)
			}
			const face = reactionAsset(timeline[i], timeline[i + 1], depicted)
			// 姿势也用 face 上台，不能建议把有剧情时点的手势提前到旁白。
			if (face && !isPose(face)) {
				groups.push({ kind: 'reaction', subject: face, lines: [i, i + 1] })
				hit.add(i)
			} else if (
				i !== rows[0] &&
				inScope(i) &&
				(event === undefined || timeline[i + 1].view.cover) &&
				actionCut(timeline[i], timeline[i + 1])
			)
				event = i
		}
		const openingRow = timeline[rows[0]]
		const setting =
			inScope(rows[0]) &&
			openingRow.line.kind === 'narration' &&
			!openingRow.dark &&
			openingRow.actions.some((a) => a.name === 'bg') &&
			openingRow.view.background
		if (setting) {
			groups.push({
				kind: 'sample',
				subject: setting,
				lines: [rows[0]],
				probe: 'setting',
			})
			hit.add(rows[0])
		}
		if (event !== undefined) {
			groups.push({
				kind: 'sample',
				subject: '',
				lines: [event],
				probe: 'action',
			})
			hit.add(event)
		}
		if (range && range.sceneId === scene.id && range.from === range.through) {
			if (!hit.has(from)) add(from, 'sample')
			continue
		}
		if (event !== undefined || setting) continue
		// A change of speaker or delivery is also worth watching when no rule fired.
		const clean = rows.filter((i) => inScope(i) && !hit.has(i))
		const sample =
			clean.find((i) => {
				const a = timeline[i - 1]?.line,
					b = timeline[i].line
				return (
					a &&
					(a.speaker !== b.speaker ||
						a.kind !== b.kind ||
						b.content.some((p) => p.type === 'open' || p.type === 'pause'))
				)
			}) ?? clean[Math.floor(clean.length / 2)]
		if (sample !== undefined) add(sample, 'sample')
	}
	const findings: ScreeningFinding[] = groups
		.sort((a, b) => a.lines[0] - b.lines[0])
		.flatMap(
			({
				lines,
				kind,
				subject,
				earlier,
				tail,
				probe,
				comparison,
				gaze,
				lookIds,
				visibleNames,
				returnBasis,
				entrant,
				narration,
				focus,
			}) => {
				// Keep the cue and the following beat together, even at a range edge.
				const paired = tail || kind === 'reaction'
				const projected = gaze
					? lines
					: paired
						? inScope(lines[0])
							? lines
							: []
						: lines.filter(inScope)
				if (!projected.length) return []
				const at = projected[0]
				const { sceneId, lineId } = timeline[at].evidence
				const end =
					comparison && timeline[at + 1]?.evidence.sceneId !== sceneId
						? at + 1
						: at + 2
				const context = timeline
					.slice(Math.max(0, at - 1), end)
					.map((row) => row.evidence)
				const last = projected[projected.length - 1]
				const offset = earlier === undefined ? undefined : earlier - lines[0]
				const key = contentRevision([
					kind,
					subject,
					...(earlier === undefined
						? []
						: [
								timeline
									.slice(earlier, earlier + lines.length)
									.map((row) => row.basis),
							]),
					...(returnBasis ? [returnBasis] : []),
					...(tail ? [tail] : []),
					...(comparison ? [comparison] : []),
					...(gaze ? [gaze, lookIds] : []),
					...(visibleNames ? [visibleNames, entrant] : []),
					...(narration ? [narration, focus] : []),
					...timeline
						.slice(
							Math.max(0, lines[0] - 1),
							comparison
								? end
								: (tail ? lines[0] + tail.beats : lines[lines.length - 1]) + 2,
						)
						.map((row) => row.basis),
				])
				return {
					key,
					kind,
					subject,
					tail,
					probe,
					comparison,
					gaze,
					visibleNames,
					entrant,
					narration,
					sceneId,
					from: lineId,
					through: timeline[last].evidence.lineId,
					earlier:
						offset === undefined
							? undefined
							: {
									sceneId: timeline[at + offset].evidence.sceneId,
									from: timeline[at + offset].evidence.lineId,
									through: timeline[last + offset].evidence.lineId,
								},
					count: projected.length,
					context,
				}
			},
		)
	return { findings, checked }
}
