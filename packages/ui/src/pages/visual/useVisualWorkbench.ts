import { useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useWorkProduction } from '../work/WorkProduction'
import type { VisualCard, VisualGroup } from './types'
import { useVisualCommands } from './useVisualCommands'

/**
 * 视觉工作台的快照订阅与命令收口：页面只经这个 hook 拿数据——
 * 快照来自 useWorkProduction（WorkProduction 提供者已订阅 production.snapshot
 * 事件并做结构相等合并，这里不重复订阅），命令经 useVisualCommands
 * （finalize/reopen/redraw/restore + busy + 错误 toast，hook 内部自收口）。
 */
export function useVisualWorkbench(workId: string) {
	const { snapshot } = useWorkProduction()
	const commands = useVisualCommands(workId)

	const visual = snapshot.visual

	/** 卡分组：画风卡 + 第一章主要角色（快照顺序）+ 其余角色。 */
	const sections = useMemo(() => {
		if (!visual)
			return {
				style: undefined,
				firstChapter: [],
				other: [],
			} as VisualSections
		const characters = visual.cards.filter((card) => card.kind === 'character')
		return {
			style: visual.cards.find((card) => card.kind === 'style'),
			firstChapter: characters.filter((card) => card.firstChapter),
			other: characters.filter((card) => !card.firstChapter),
		}
	}, [visual])

	/** 每张卡的候选组（画风样张 / 各套造型），按快照顺序。 */
	const groupsOf = useMemo(() => {
		const byCard = new Map<string, VisualGroup[]>()
		for (const group of visual?.groups ?? []) {
			const list = byCard.get(group.cardId) ?? []
			list.push(group)
			byCard.set(group.cardId, list)
		}
		return (cardId: string) => byCard.get(cardId) ?? []
	}, [visual])

	return {
		snapshot,
		visual,
		sections,
		groupsOf,
		commands,
	}
}

export interface VisualSections {
	style: VisualCard | undefined
	firstChapter: VisualCard[]
	other: VisualCard[]
}

/**
 * 左栏选中卡：URL search param `card` 记忆当前选择（刷新/深链回到同一
 * 张卡；与设定集卷切换同一 URL 记忆语义），缺省是画风卡。选中的卡从
 * 快照里消失时回落画风——工作台非空时 'style' 恒在。
 *
 * 写入用 replace：卡选择是视图状态而不是导航目的地——后退键应该离开
 * 工作台，而不是逐张倒回点选历史。
 */
export function useSelectedCard(cards: readonly VisualCard[] | undefined): {
	selectedId: string
	select(cardId: string): void
} {
	const [params, setParams] = useSearchParams()
	const requested = params.get('card') ?? 'style'
	const valid = !cards || cards.some((card) => card.cardId === requested)
	const selectedId = valid ? requested : 'style'

	const select = (cardId: string) => {
		setParams(
			(previous) => {
				const next = new URLSearchParams(previous)
				if (cardId === 'style') next.delete('card')
				else next.set('card', cardId)
				return next
			},
			{ replace: true },
		)
	}

	return { selectedId, select }
}
