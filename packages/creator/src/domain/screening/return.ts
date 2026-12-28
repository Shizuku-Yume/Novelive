import type { StageState } from '@novelive/format/playback'
import type { StageAction, TextLine } from '@novelive/format/script'
import { contentRevision } from '../project'
import { overlay, visibleCast } from './presence'

type Cue = { sceneId: string; lineId: string }
type Row = {
	state: StageState
	evidence: Cue
	line: TextLine
	actions: readonly StageAction[]
}
type Depicted = Parameters<typeof visibleCast>[1]
export type Landing = Cue & { images: string[]; resumeKey?: string }
export type Aftermath = Cue & {
	asset: string
	mode: 'return' | 'event' | 'transition' | 'end'
	unchanged?: boolean
	retired?: string[]
	absent?: string[]
	resumeLineId?: string
	landing?: Landing
}

function layers(state: StageState, depicted: Depicted) {
	if (state.filter?.effect === 'brightness' && state.filter.value === 0)
		return []
	const top = overlay(state, depicted)
	if (top) return [top]
	const cast = visibleCast(state, depicted)
	const ids = state.background ? [state.background.assetId] : []
	for (const sprite of Object.values(state.sprites))
		if (cast.includes(sprite.assetId.split('/')[0])) ids.push(sprite.assetId)
	return ids
}

function retained(state: StageState) {
	return [
		state.cg,
		state.foreground,
		state.background?.assetId,
		...Object.values(state.sprites).map((s) => s.assetId),
	]
}

/** Only a newly exposed event starts a plan. Uncovering an unchanged sprite under a CG isn't a second pose cue. */
export function eventStarts(
	before: StageState | undefined,
	state: StageState,
	isPose: (id: string) => boolean,
	depicted: Depicted,
) {
	if (state.cg && state.cg !== before?.cg)
		return layers(state, depicted).filter((id) => id === state.cg)
	if (state.cg || state.foreground) return []
	const previous = before && retained(before)
	return layers(state, depicted).filter(
		(id) => isPose(id) && !previous?.includes(id),
	)
}

const key = ({ sceneId, lineId }: Cue) => `${sceneId}:${lineId}`

/** The director supplies the semantic result. Timing and the actual landing picture come from playback, never a duration or a second copy of the script. */
export function* returnFindings(
	rows: readonly Row[],
	plans: readonly Aftermath[],
	depicted: Depicted,
	isPose: (id: string) => boolean,
	{
		image = (id: string) => id,
		complete = true,
		changes,
		declared,
		bind,
	}: {
		image?: (id: string) => string | undefined
		complete?: boolean
		changes?: readonly (Cue & { entrants?: readonly string[] })[]
		declared?: ReadonlySet<Aftermath>
		bind?: (plan: Aftermath, landing: Landing) => void
	} = {},
) {
	if (!plans.length) return
	const indices = new Map(
		rows.map(({ evidence }, index) => [key(evidence), index]),
	)
	for (const plan of plans) {
		const at = indices.get(key(plan))
		if (at === undefined) continue
		const {
			asset,
			mode,
			retired = [],
			absent = [],
			resumeLineId,
			landing,
		} = plan
		const issue = (index: number, subject: string, detail = subject) => ({
			index,
			at,
			plan,
			subject,
			diagnostic: `#${plan.lineId}「${asset}」${detail}`,
		})
		const before = rows[at - 1]?.state
		const start = rows[at].state
		const actual = image(asset)
		if (
			!actual ||
			!eventStarts(before, start, isPose, depicted).includes(asset) ||
			(before && layers(before, depicted).some((id) => image(id) === actual))
		) {
			yield issue(at, '没有在这一句切入事件图或关键姿势。')
			continue
		}
		let end = at + 1
		while (
			end < rows.length &&
			layers(rows[end].state, depicted).includes(asset)
		)
			end++
		if (bind && (retired.length || absent.length)) {
			const prior = new Set(before && retained(before))
			for (let i = at; i < end; i++)
				for (const id of retained(rows[i].state)) prior.add(id)
			const people = new Set<string>()
			if (absent.length)
				for (const id of prior) {
					if (!id) continue
					const [actor, , face] = id.split('/')
					if (face) people.add(actor)
					for (const person of depicted(id) ?? [])
						people.add(person.split('/')[0])
				}
			const unknown =
				retired.find((id) => !prior.has(id)) ??
				absent.find((actor) => !people.has(actor))
			if (unknown) {
				yield issue(
					at,
					'请核对事件前的画面和退场人物。',
					`事件前和事件中找不到「${unknown}」，请核对失效素材或退场人物。`,
				)
				continue
			}
		}
		if (mode === 'end') {
			if (end < rows.length) yield issue(end, '约定留到章末，却提前撤下。')
			continue
		}
		if (!rows[end]) {
			if (complete) yield issue(end - 1, '直到章末都没有撤下，请核对切回句。')
			continue
		}
		const { state, evidence } = rows[end]
		const images = layers(state, depicted)
		const old = rows[end - 1].state
		const event = eventStarts(old, state, isPose, depicted).length > 0
		const transition =
			evidence.sceneId !== rows[end - 1].evidence.sceneId ||
			state.background?.assetId !== old.background?.assetId
		if (
			!images.length ||
			!images.some((id) => image(id)) ||
			images.some((id) => image(id) === actual) ||
			(mode === 'transition' && !transition) ||
			(mode === 'event' && !event) ||
			(mode === 'return' &&
				event &&
				!(
					before &&
					layers(before, depicted).some(
						(id) => images.includes(id) && (id === state.cg || isPose(id)),
					)
				)) ||
			(landing && key(landing) !== key(evidence))
		) {
			const target =
				mode === 'event' ? '下一事件' : mode === 'transition' ? '转场' : '画面'
			yield issue(
				end,
				`动作结束后没有按时接到约定的${target}。`,
				`撤下后没有接到约定的${target}${landing ? `（#${landing.lineId} ${landing.images.join('、')}）` : ''}。`,
			)
			continue
		}
		if (!retired.length && !absent.length) {
			bind?.(plan, {
				sceneId: evidence.sceneId,
				lineId: evidence.lineId,
				images,
			})
			continue
		}
		const next = rows[end + 1]
		// 补交可能只读到切回句。保留原许可，不能用改写后的下一句刷新它。
		let resumeKey = landing?.resumeKey
		let mayResume = false
		if (next && next.evidence.lineId === resumeLineId) {
			const { kind, speaker, alias, content } = next.line
			const current = contentRevision([
				next.evidence.sceneId,
				kind,
				speaker,
				alias,
				content,
			])
			if (
				declared?.has(plan) ||
				(bind && !resumeKey && next.evidence.sceneId !== plan.sceneId)
			)
				resumeKey = current
			mayResume = current === resumeKey
		}
		const invalid = new Set(retired.map(image).filter(Boolean))
		let valid = true
		// 同一张过渡插画停留多句，仍要核对它接出的第一张合景。
		// 旧舞台则只追踪仍被遮住的失效层，明确再入场不算漏出。
		let held = overlay(state, depicted)
		let hidden: Set<string> | undefined
		const staleLayer = (id: string) => {
			const [actor, , face] = id.split('/')
			if (face && absent.includes(actor)) return actor
			if (retired.includes(id) || invalid.has(image(id))) return id
		}
		for (let i = end; i < rows.length; i++) {
			const row = rows[i]
			if (i > end + 1 && !hidden?.size && !held) break
			if (i === end + 1 && mayResume) break
			const covered = overlay(row.state, depicted)
			if (
				row.evidence.sceneId !== evidence.sceneId ||
				row.state.background?.assetId !== state.background?.assetId
			)
				held = undefined
			const nextPicture = held && covered && covered !== held
			if (covered !== held) held = undefined
			const exposed = layers(row.state, depicted)
			if (i > end + 1 && hidden) {
				for (const action of row.actions) {
					if (action.name !== 'show' || !action.line) continue
					const actor = String(action.args.asset).split('/')[0]
					hidden.delete(actor)
					for (const id of hidden)
						if (id.startsWith(`${actor}/`)) hidden.delete(id)
				}
			}
			// 紧接的下一句仍须 resumeLineId；延后的合景只认当前原句确认的登场者。
			const entrants =
				i > end + 1 && nextPicture && absent.length
					? changes?.find(
							(c) =>
								c.sceneId === row.evidence.sceneId &&
								c.lineId === row.evidence.lineId,
						)?.entrants
					: undefined
			const restored =
				i > end + 1 && !nextPicture
					? exposed.map(staleLayer).find((id) => id && hidden?.has(id))
					: (exposed.find(
							(id) => retired.includes(id) || invalid.has(image(id)),
						) ??
						visibleCast(row.state, depicted).find(
							(id) => absent.includes(id) && !entrants?.includes(id),
						))
			if (restored) {
				valid = false
				yield issue(
					i,
					absent.includes(restored)
						? '已经退场的人又出现在画面中。'
						: '动作结束后又恢复了原先的造型或场面。',
					`撤下后「${restored}」又出现在画面中，请更新底层立绘、持物或站位。`,
				)
				break
			}
			if (i === end) continue
			if (!covered) break
			const underlying = retained(row.state)
			if (!hidden) {
				hidden = new Set<string>()
				for (const id of underlying) {
					if (!id || id === covered) continue
					const stale = staleLayer(id)
					if (stale) hidden.add(stale)
				}
			} else {
				for (const id of hidden)
					if (!underlying.some((layer) => layer && staleLayer(layer) === id))
						hidden.delete(id)
			}
		}
		if (
			resumeLineId &&
			(complete || rows[end + 1]) &&
			rows[end + 1]?.evidence.lineId !== resumeLineId
		)
			yield issue(end, '明确回场的句号须指向切回后的下一句。')
		else if (valid)
			bind?.(plan, {
				sceneId: evidence.sceneId,
				lineId: evidence.lineId,
				images,
				...(resumeKey && { resumeKey }),
			})
	}
}
