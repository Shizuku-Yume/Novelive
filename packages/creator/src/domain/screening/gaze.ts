import type { Character } from '@novelive/format/model'
import {
	type StageState,
	type StageView,
	slotX,
} from '@novelive/format/playback'
import type {
	Beat,
	CompiledAction,
	CompiledScene,
	TextLine,
} from '@novelive/format/script'
import type { CommandInput } from '../../contract'
import { biblePage, getCostumeFacing } from '../bible'
import type { DomainProject } from '../project'

export type ScreeningDraft = CommandInput<'screening.check'>

type Row = {
	line: TextLine
	state: StageState
	view: StageView
	actions: CompiledAction[]
	waits: { seconds?: number }[]
	dark: boolean
	evidence: { sceneId: string }
}
type Facing = NonNullable<Character['costumeFacings']>[number]

// The editor caches the displayed bytes under their SHA-256, not their project path.
// A redraw can therefore invalidate even an editor which is still open.
function registeredLooks(project: DomainProject, input: ScreeningDraft) {
	const { workId } = input
	const entries = new Map(input.registry.entries.map((a) => [a.id, a]))
	const bases = new Map<string, string | null>()
	for (const entry of entries.values()) {
		if (entry.type !== 'character') continue
		const costume = entry.id.split('/').slice(0, 2).join('/')
		bases.set(costume, bases.has(costume) ? null : entry.id)
	}
	function current(id: string) {
		const entry = entries.get(id)
		if (entry?.status !== 'drawn') return
		const asset = project.store.getAsset(workId, id)
		if (
			asset?.status !== 'drawn' ||
			asset.kind !== entry.type ||
			!asset.currentContent
		)
			return
		if (!entry.path.startsWith(`editor/${asset.currentContent.contentId}.`))
			return
		return asset
	}
	function read(id: string) {
		const sprite = current(id)
		if (!sprite) return
		const [person, costume] = id.split('/')
		const key = `${person}/${costume}`
		const baseId =
			sprite.kind === 'character' ? id : (sprite.baseAssetId ?? bases.get(key))
		if (!baseId || !(baseId === key || baseId.startsWith(`${key}/`))) return
		const base = id === baseId ? sprite : current(baseId)
		if (base?.kind !== 'character' || !base.currentContent) return
		const { contentId } = base.currentContent
		const ref = sprite.metadata.baseRef as { contentId: string } | undefined
		if (sprite !== base) {
			if (ref && ref.contentId !== contentId) return
			// Legacy sibling uploads have no dependency edge. Their drawn status
			// survives a redraw; only trust them when the base predates them.
			if (!ref && !sprite.baseAssetId && sprite.createdAt <= base.updatedAt)
				return
		}
		const character = biblePage(project, {
			workId,
			volumeId: project.store.getChapter(workId, input.chapterId)?.volumeId,
			domain: 'character',
			objectId: person,
		}).resolved.character[0]
		return character && getCostumeFacing(character, baseId, contentId)
	}
	const cache = new Map<string, Facing | undefined>()
	return (id: string) => {
		if (!cache.has(id)) cache.set(id, read(id))
		return cache.get(id)
	}
}

// Only a simultaneous entrance on an empty stage can be edited at this cue.
// After the exchange both must leave by name together. The compiler remembers
// slots even after an exit, so later implicit re-entries also matter.
function entrance(
	beats: Beat[],
	explicit: Set<number>,
	start: number,
	end: number,
	left: string,
	right: string,
) {
	const actions = beats[start].actions
	const shows = actions.filter((a) => a.name === 'show')
	if (
		shows.length !== 2 ||
		actions.some((a) => a.name !== 'show' && a.name !== 'bg')
	)
		return
	if (shows.some((a) => !explicit.has(a.line) || a.args.transition !== 'none'))
		return
	for (let i = start + 1; i <= end; i++) {
		if (
			beats[i].line?.type !== 'text' ||
			beats[i].actions.some((a) => a.name !== 'face')
		)
			return
	}
	const people = new Set([left, right])
	if (end + 1 < beats.length) {
		// The renderer transitions from the previous occupants by slot, even
		// when a hide precedes a new portrait in the same beat.
		const exits = new Set<string>()
		for (const action of beats[end + 1].actions) {
			if (action.name === 'bg') continue
			const target = String(action.args.target)
			if (
				action.name !== 'hide' ||
				action.args.transition !== 'none' ||
				!people.has(target) ||
				Object.hasOwn(slotX, target)
			)
				return
			exits.add(target)
		}
		if (exits.size !== 2) return
		for (let i = end + 2; i < beats.length && people.size; i++) {
			for (const a of beats[i].actions) {
				if (a.name !== 'show') continue
				const person = a.assets[0].id.split('/')[0]
				if (people.delete(person) && !explicit.has(a.line)) return
			}
		}
	}
	const first = shows[0].args.slot === 'left' ? 0 : 1
	return {
		left: String(shows[first].args.asset),
		right: String(shows[1 - first].args.asset),
	}
}

export function* gazeExchanges(
	project: DomainProject,
	input: ScreeningDraft,
	rows: Row[],
	compiled: CompiledScene[],
) {
	const look = registeredLooks(project, input)
	const beats = compiled.flatMap((s) => s.beats)
	const explicit = new Set<number>()
	for (const { scene } of compiled)
		for (const line of scene.lines)
			if (line.type === 'action' && line.name === 'show')
				explicit.add(line.line)
	const positions: number[] = []
	for (const [i, beat] of beats.entries())
		if (beat.line?.type === 'text') positions.push(i)
	function pair({ view, line, dark }: Row) {
		if (dark || line.kind !== 'dialogue' || view.sprites.length !== 2) return
		let [a, b] = view.sprites
		if (a.shadow || b.shadow) return
		if (a.transform.x > b.transform.x) [a, b] = [b, a]
		const left = a.assetId.split('/')[0],
			right = b.assetId.split('/')[0]
		if (line.speaker !== left && line.speaker !== right) return
		const l = look(a.assetId),
			r = look(b.assetId)
		if (l?.direction !== 'left' || r?.direction !== 'right') return
		return { left, right, l, r }
	}
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]
		const cast = pair(row)
		if (!cast) continue
		const { left, right, l, r } = cast
		const lines = [i]
		let replied = false
		while (rows[i + 1]?.evidence.sceneId === row.evidence.sceneId) {
			const next = pair(rows[i + 1])
			if (next?.l.assetId !== l.assetId || next.r.assetId !== r.assetId) break
			lines.push(++i)
			replied ||= rows[i].line.speaker !== row.line.speaker
		}
		if (!replied) continue
		const start = positions[lines[0]]
		const end = positions[i]
		const simple =
			!Object.keys(rows[lines[0] - 1]?.state.sprites ?? {}).length &&
			row.actions.length === beats[start].actions.length &&
			!row.waits.length &&
			lines.every((n) => {
				const { camera, sprites } = rows[n].state
				return (
					camera.motion === 'reset' &&
					camera.zoom.scale === 1 &&
					sprites.left?.transform.x === slotX.left &&
					sprites.right?.transform.x === slotX.right
				)
			})
		yield {
			lines,
			gaze: {
				left,
				right,
				swap: simple
					? entrance(beats, explicit, start, end, left, right)
					: undefined,
			},
			lookIds: [l.contentId, r.contentId],
		}
	}
}
