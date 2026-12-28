import {
	type StageState,
	type StageView,
	slotX,
} from '@novelive/format/playback'
import type { CompiledAction, TextLine } from '@novelive/format/script'
import { pictureCast, type ScreeningImages } from '../../../domain/screening'

type Row = {
	state: StageState
	view: StageView
	line: TextLine
	actions: CompiledAction[]
	waits: { seconds?: number }[]
	dark: boolean
}

function cast(row: Row, depicted: ScreeningImages) {
	const { cover, sprites } = row.view
	if (cover) return depicted.drawn(cover) ? pictureCast(cover, depicted) : []
	return sprites.flatMap((s) =>
		!s.shadow && depicted.drawn(s.assetId) ? [s.assetId.split('/')[0]] : [],
	)
}

/** Adjacent settled frames only. For legacy drafts without pose metadata,
 * sample a narrated look reset on entrance or taking the floor. */
export function compareCut(
	before: Row,
	after: Row,
	isPose: (id: string) => boolean,
	depicted: ScreeningImages,
) {
	if (
		before.dark ||
		after.dark ||
		before.state.background?.assetId !== after.state.background?.assetId ||
		after.actions.some((a) => a.name === 'bg') ||
		after.waits.some((w) => w.seconds !== 0)
	)
		return
	if (before.view.cover !== after.view.cover) {
		const next = new Set(cast(after, depicted))
		const actors = cast(before, depicted).filter((id) => next.has(id))
		if (actors.length) return { source: 'cg', actors } as const
		return
	}
	if (after.view.cover || !after.actions.some((a) => a.name === 'face')) return
	const actors: string[] = []
	for (const sprite of before.view.sprites) {
		const next = after.view.sprites.find((s) => s.position === sprite.position)
		if (
			!next ||
			sprite.shadow ||
			next.shadow ||
			next.assetId === sprite.assetId
		)
			continue
		const [person, costume] = sprite.assetId.split('/')
		if (
			!next.assetId.startsWith(`${person}/${costume}/`) ||
			!depicted.drawn(sprite.assetId) ||
			!depicted.drawn(next.assetId)
		)
			continue
		if (
			isPose(sprite.assetId) ||
			isPose(next.assetId) ||
			(next.assetId === `${person}/${costume}/neutral` &&
				before.line.kind === 'narration' &&
				(after.actions.some((a) => a.name === 'show') ||
					after.line.speaker === person))
		)
			actors.push(person)
	}
	if (actors.length) return { source: 'pose', actors } as const
}

/** Only propose moving an existing, visible face cue. A wait, a cut or a
 * second direction may make the delayed reaction intentional. */
export function reactionAsset(
	before: Row,
	after: Row,
	depicted: ScreeningImages,
) {
	if (
		before.line.kind !== 'narration' ||
		after.line.kind !== 'dialogue' ||
		before.dark ||
		after.dark ||
		after.waits.some((wait) => wait.seconds !== 0) ||
		after.actions.length !== 1 ||
		after.actions[0].name !== 'face'
	)
		return
	const [face] = after.actions[0].assets
	if (!face || after.actions[0].assets.length !== 1) return
	const [person, costume, expression] = face.id.split('/')
	if (after.line.speaker !== person || !expression || expression === 'neutral')
		return
	const sprite = after.view.sprites.find((s) => s.assetId === face.id)
	if (!sprite || sprite.shadow) return
	const prior = before.view.sprites.find((s) => s.position === sprite.position)
	if (
		prior?.assetId === `${person}/${costume}/neutral` &&
		!prior.shadow &&
		depicted.drawn(prior.assetId) &&
		depicted.drawn(face.id)
	)
		return face.id
}

/** Look for a silent tail ending at a real exit, replacement, or scene end.
 * Only inspect a slot after its occupant speaks; a new turn ends this scan. */
export function* silentTails(
	timeline: Row[],
	rows: number[],
	depicted: ScreeningImages,
) {
	const end = rows[rows.length - 1]
	for (const i of rows) {
		const row = timeline[i]
		const person = row.line.speaker
		if (!person || row.line.kind !== 'dialogue' || row.dark) continue
		const sprite = row.view.sprites.find(
			(s) => s.assetId.split('/')[0] === person,
		)
		if (!sprite || !depicted.available(sprite.assetId)) continue
		let anchor: number | undefined
		let exchange = false
		let j = i + 1
		for (; j <= end; j++) {
			const next = timeline[j]
			const occupant = next.state.sprites[sprite.position]
			if (!occupant || occupant.assetId.split('/')[0] !== person) {
				if (
					Object.values(next.state.sprites).some(
						(s) => s.assetId.split('/')[0] === person,
					)
				)
					anchor = undefined
				break
			}
			if (
				next.dark ||
				!next.view.sprites.includes(occupant) ||
				next.line.speaker === person ||
				occupant.assetId !== sprite.assetId ||
				occupant.shadow !== sprite.shadow ||
				next.actions.some(
					({ args, assets, name }) =>
						(name === 'move' && args.slot === sprite.position) ||
						assets.some((asset) => asset.id === sprite.assetId),
				)
			) {
				anchor = undefined
				break
			}
			if (next.line.kind === 'dialogue') exchange = true
			if (anchor === undefined && next.line.kind === 'narration') anchor = j
		}
		// Leave short listening pauses alone. The edit covers the handoff,
		// not the rest of the conversation that supplies the evidence.
		if (anchor !== undefined && exchange && j - anchor - 1 >= 4) {
			// @move changes the screen position, not the slot used by @hide.
			const { x } = sprite.transform
			const slot =
				x === slotX.left ? 'left' : x === slotX.right ? 'right' : 'center'
			yield { anchor, end: j - 1, person, slot } as const
		}
	}
}

/** A reaction lasting just one sentence, or leading directly into an
 * illustration, is a useful place to inspect what the sprites cannot show. */
export function actionCut(row: Row, next: Row) {
	if (row.line.kind !== 'narration' || row.dark) return false
	if (
		row.actions.some((a) => a.name === 'bg') &&
		row.actions.some((a) => a.name === 'hide') &&
		row.view.sprites.length
	)
		return true
	return row.actions.some(
		({ name, assets }) =>
			name === 'face' &&
			assets.some(({ id }) => {
				const sprite = row.view.sprites.find((s) => s.assetId === id)
				if (!sprite || sprite.shadow) return false
				const after = next.view.sprites.find(
					(s) => s.position === sprite.position,
				)
				return (
					!!next.view.cover ||
					(!!after &&
						!after.shadow &&
						after.assetId !== id &&
						after.assetId.split('/')[0] === id.split('/')[0])
				)
			}),
	)
}
