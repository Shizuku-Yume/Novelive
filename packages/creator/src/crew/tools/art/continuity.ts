import { arr, obj, opt, type Static, str } from '@earendil-works/pi-schema'
import type { Character } from '@novelive/format/model'
import { type StageState, stageView } from '@novelive/format/playback'
import type { StageAction } from '@novelive/format/script'
import { pictureCast } from '../../../domain/screening'

export const continuitySchema = obj({
	atLineId: str({ description: '本场切到这张新图的正文句编号，不加 #。' }),
	actors: arr(
		obj({
			characterId: str({ minLength: 1 }),
			keep: opt(
				str({
					minLength: 1,
					description:
						'上一画面延续到本图的可见细节，如道具的位置、衣饰和神情。',
				}),
			),
			change: opt(
				str({
					minLength: 1,
					description: '剧情有意改变的部分：从什么变成什么。只画变化后的状态。',
				}),
			),
		}),
		{
			minItems: 1,
			description:
				'只列切换前后都入画、确有细节要核对的角色。每人填 keep、change 或两者。',
		},
	),
})

type Plan = Static<typeof continuitySchema>
export type Cut = {
	assetId: string
	atLineId: string
	actors: (Plan['actors'][number] & { from: string })[]
}

/** 待绘也算计划中的画面，但遮脸的轮廓不能交接表情等细节。 */
export function sceneContinuity(
	lines: readonly {
		lineId: string
		actions: readonly StageAction[]
		inherited: StageState
		stage: StageState
	}[],
	cast: (cg: string) => readonly string[] | undefined,
) {
	const image = (stage: StageState, actor: string) => {
		const { cover, sprites } = stageView(stage)
		if (cover)
			return pictureCast(cover, cast).includes(actor) ? cover : undefined
		return sprites.find((s) => !s.shadow && s.assetId.split('/')[0] === actor)
			?.assetId
	}
	// 同场插画只是切走视线时，从原先实际露过面的立绘交接，不能从底层猜。
	function source(line: (typeof lines)[number], actor: string) {
		const from = image(line.inherited, actor)
		if (from || !line.inherited.cg || line.stage.cg || line.stage.foreground)
			return from
		const background = line.stage.background?.assetId
		const sprite = Object.values(line.inherited.sprites).find((s) =>
			s.assetId.startsWith(`${actor}/`),
		)
		if (!sprite || !background) return
		for (let i = lines.indexOf(line); i > 0; i--) {
			const { inherited, actions } = lines[i]
			const prior = lines[i - 1].stage
			const retained = prior.sprites[sprite.position]
			if (
				prior !== inherited ||
				prior.background?.assetId !== background ||
				prior.foreground ||
				retained?.assetId !== sprite.assetId ||
				retained.shadow ||
				actions.some(
					({ name, args }) =>
						name === 'hide' &&
						(args.target === actor || args.target === sprite.position),
				)
			)
				return
			if (!prior.cg) return image(prior, actor)
			if (stageView(prior).cover !== prior.cg) return
			if (pictureCast(prior.cg, cast).includes(actor)) return prior.cg
		}
	}
	return {
		// 没有重交委托时，只有切换点和两张图都没变，旧状态才仍有依据。
		unchanged(cut: Cut) {
			const line = lines.find((l) => l.lineId === cut.atLineId)
			return (
				line &&
				cut.actors.every(
					({ characterId, from }) =>
						source(line, characterId) === from &&
						image(line.stage, characterId) === cut.assetId,
				)
			)
		},
		bind(assetId: string, plan: Plan): Cut {
			const { atLineId } = plan
			const line = lines.find((l) => l.lineId === atLineId)
			if (!line) throw new Error(`请核对「${assetId}」切入的正文句编号。`)
			const seen = new Set<string>()
			const actors = plan.actors.map(({ characterId, keep, change }) => {
				const from = source(line, characterId)
				if (
					!from ||
					from === assetId ||
					image(line.stage, characterId) !== assetId
				)
					throw new Error(
						`请核对 #${atLineId}：只有从另一张图切入「${assetId}」且前后都入画的「${characterId}」才能交接现场状态。`,
					)
				if (seen.has(characterId) || !(keep?.trim() || change?.trim()))
					throw new Error(
						`请为「${characterId}」合写一条要保持或有意改变的画面细节。`,
					)
				seen.add(characterId)
				return {
					characterId,
					from,
					...(keep?.trim() && { keep: keep.trim() }),
					...(change?.trim() && { change: change.trim() }),
				}
			})
			return { assetId, atLineId, actors }
		},
	}
}

/** 只读这张图的委托；不沿着底图、角色或相邻图递归继承。 */
export function continuityText(
	metadata: Record<string, unknown> | undefined,
	assetId: string,
	people: readonly Character[],
	chapterId: string | undefined,
	forImage = false,
) {
	const cut = metadata?.continuity as Cut | undefined
	if (
		!cut ||
		cut.assetId !== assetId ||
		(chapterId && chapterId !== metadata?.chapterId)
	)
		return
	return cut.actors
		.map(({ characterId, from, keep, change }) => {
			const name = people.find((p) => p.id === characterId)?.name ?? characterId
			const source = forImage ? '' : `（#${cut.atLineId}，从 ${from} 切入）`
			return `${name}${source}：${[keep && `保持：${keep}`, change && `有意变化（只画变化后）：${change}`].filter(Boolean).join('；')}。`
		})
		.join('\n')
}
