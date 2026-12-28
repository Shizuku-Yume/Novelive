import { type StageState, slotX } from '@novelive/format/playback'
import { overlay, visibleCast } from './presence'

export interface Narration {
	sceneId: string
	lineId: string
	subjects: string[]
	/** 此刻的画面不能揭示的人，不等于所有尚未登场的人。 */
	unseen?: string[]
}

type Row = {
	state: StageState
	evidence: { sceneId: string; lineId: string }
}

/** 介绍不要求登场。含本人的合景、空景不强切；若推近到另一个人，仍可能错认。 */
export function checkNarration(
	rows: readonly Row[],
	narration: readonly Narration[],
	depicted: Parameters<typeof visibleCast>[1],
) {
	const issues: (Narration & {
		index: number
		visible: string[]
		reason: 'early' | 'other'
	})[] = []
	if (!narration.length) return issues
	const facts = new Map(narration.map((f) => [`${f.sceneId}:${f.lineId}`, f]))
	for (const [index, { state, evidence }] of rows.entries()) {
		const fact = facts.get(`${evidence.sceneId}:${evidence.lineId}`)
		if (!fact) continue
		const visible = visibleCast(state, depicted)
		if (!visible.length) continue
		if (fact.unseen?.some((id) => visible.includes(id))) {
			issues.push({ ...fact, index, visible, reason: 'early' })
			continue
		}
		const { zoom } = state.camera
		let focus: string | undefined
		if (
			visible.length > 1 &&
			zoom.scale > 1 &&
			zoom.target !== 'stage' &&
			!overlay(state, depicted)
		) {
			const x = slotX[zoom.target]
			for (const sprite of Object.values(state.sprites)) {
				if (sprite.transform.x !== x) continue
				const id = sprite.assetId.split('/')[0]
				if (visible.includes(id)) focus = id
			}
		}
		// 「甲遇见了他」若暂时不能给出后者的脸，不能让无关的乙站在甲旁边冒认。
		if (
			(fact.unseen?.length &&
				visible.some((id) => !fact.subjects.includes(id))) ||
			(focus
				? !fact.subjects.includes(focus)
				: !visible.some((id) => fact.subjects.includes(id)))
		)
			issues.push({ ...fact, index, visible, reason: 'other' })
	}
	return issues
}
