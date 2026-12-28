import { type StageState, stageView } from '@novelive/format/playback'
import { overlay, visibleCast } from './presence'
import type { VisibleChange, VisibleDecision } from './visible'

type Depicted = Parameters<typeof visibleCast>[1]
type Image = (id: string) => string | undefined
type Decision = Pick<VisibleDecision, 'mode' | 'reason' | 'target'>

function grade({ filter }: StageState) {
	if (filter?.effect === 'brightness') return filter.value
	if (filter?.effect === 'sepia' && filter.value > 0)
		return `sepia:${Math.min(1, filter.value)}`
	return 1
}

function lit(state: StageState, depicted: Depicted, image: Image) {
	// 熄灯也是有效变化，先看校色前的镜头内有没有实图。
	const { cover, background, sprites } = stageView(
		{ ...state, filter: null },
		depicted.rendered,
	)
	if (cover) return Boolean(image(cover))
	return Boolean(
		(background && image(background)) || sprites.some((s) => image(s.assetId)),
	)
}

function provesDecision(
	before: StageState | undefined,
	after: StageState,
	{ mode, target, reason }: Decision,
	depicted: Depicted,
	image: Image,
): boolean {
	if (mode === 'text') return Boolean(reason?.trim())
	if (mode === 'light')
		return (
			grade(after) !== (before ? grade(before) : 1) &&
			lit(after, depicted, image)
		)
	if (grade(after) === 0) return false
	if (mode === 'enter' || mode === 'exit') {
		const shown = mode === 'enter' ? after : before
		const absent = mode === 'enter' ? before : after
		if (!shown) return false
		const other = absent ? visibleCast(absent, depicted) : []
		const picture = overlay(shown, depicted)
		return visibleCast(shown, depicted).some((id) => {
			if ((target && target !== id) || other.includes(id)) return false
			if (!absent) return true
			if (picture) {
				const otherPicture = overlay(absent, depicted)
				return !otherPicture || image(picture) !== image(otherPicture)
			}
			// 人还在原处，单靠镜头裁切、遮盖或熄灯不算进出场。
			return !Object.values(absent.sprites).some(
				(s) => s.assetId.startsWith(`${id}/`) && image(s.assetId),
			)
		})
	}
	const top = overlay(after, depicted)
	if (mode === 'cg') {
		const current = top && image(top)
		const old = before && overlay(before, depicted)
		return Boolean(
			top?.startsWith('cg-') &&
				current &&
				(!old || current !== image(old)) &&
				(!target || visibleCast(after, depicted).includes(target)),
		)
	}
	if (top) return false
	if (mode === 'background') {
		const current = after.background && image(after.background.assetId)
		return Boolean(
			current &&
				(!before?.background || current !== image(before.background.assetId)),
		)
	}
	// 人物按身份而非站位比较；只移动或重新设置同图不是换姿势。
	const cast = visibleCast(after, depicted)
	return Object.values(after.sprites).some((sprite) => {
		const id = sprite.assetId.split('/')[0]
		if (sprite.shadow || (target && id !== target) || !cast.includes(id))
			return false
		const current = image(sprite.assetId)
		const old =
			before &&
			Object.values(before.sprites).find((s) => s.assetId.startsWith(`${id}/`))
		return Boolean(current && (!old || current !== image(old.assetId)))
	})
}

// 导演按规划编号比较，成片按实际图片比较。主变化与逐人的登场时间互不替代。
export function observeChange(
	before: StageState | undefined,
	after: StageState,
	decision: Decision | undefined,
	entrants: readonly string[] | undefined,
	depicted: Depicted,
	image: Image = (id) => id,
) {
	const proves = (d: Decision) =>
		provesDecision(before, after, d, depicted, image)
	const missing: string[] = []
	const early: string[] = []
	if (entrants?.length) {
		const cast = visibleCast(after, depicted)
		for (const target of entrants) {
			if (!cast.includes(target)) missing.push(target)
			else if (!proves({ mode: 'enter', target })) early.push(target)
		}
	}
	// 未指定方式时，有登场交接就按人核对，否则接受任一可见变化。
	const changed = decision
		? proves(decision)
		: entrants?.length
			? !missing.length && !early.length
			: (['background', 'cg', 'pose', 'enter', 'exit', 'light'] as const).some(
					(mode) => proves({ mode }),
				)
	return { changed, missing, early }
}

type Row = { state: StageState; evidence: { sceneId: string; lineId: string } }
const key = ({ sceneId, lineId }: Row['evidence']) => `${sceneId}:${lineId}`

export function* stateFindings(
	timeline: readonly Row[],
	plan: {
		changes: VisibleChange[]
		decisions: VisibleDecision[]
	},
	depicted: Depicted,
	image: Image,
) {
	if (!plan.changes.length) return
	const changes = new Map(plan.changes.map((item) => [key(item), item]))
	const decisions = new Map(plan.decisions.map((item) => [key(item), item]))
	for (const [index, row] of timeline.entries()) {
		const cue = key(row.evidence)
		const fact = changes.get(cue)
		if (!fact) continue
		const decision = decisions.get(cue)
		const { changed, early } = observeChange(
			timeline[index - 1]?.state,
			row.state,
			decision,
			fact.entrants,
			depicted,
			image,
		)
		// 登场本身的缺席由在场检查区分空景、错认和画外。另约定的变化仍须兑现。
		const entryOnly =
			fact.entrants?.length &&
			(!decision ||
				(decision.mode === 'enter' &&
					(!decision.target || fact.entrants.includes(decision.target))))
		if ((!changed && !entryOnly) || early.length > 0)
			yield { index, subject: fact.change }
	}
}
