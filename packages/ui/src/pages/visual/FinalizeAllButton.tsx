import { Check } from 'lucide-react'
import { useState } from 'react'
import { Button } from '../../components/Button'
import { ConfirmDialog } from '../../components/Extended'
import { scoped } from '../../i18n'
import { StartConfirmDialog } from './dialogs'
import type { Visual, VisualCard } from './types'
import { finalizeTriggeredStart, useVisualCommands } from './useVisualCommands'

const t = scoped('visual')

/** 卡名解析：任务 06 返工把设定集角色名直接投影到卡数据上
 *  （`card.characterName`——候选批次落库前左栏与确认弹窗也能显示真名，
 *  视觉门禁 W2-06）；快照缺该字段时回落候选组带的名字，
 *  再缺退回序数，绝不显示内部 id。 */
export function visualCardName(visual: Visual, card: VisualCard): string {
	if (card.kind === 'style') return t('画风')
	if (card.characterName) return card.characterName
	const group = visual.groups.find((entry) => entry.cardId === card.cardId)
	if (group?.characterName) return group.characterName
	const index = visual.cards
		.filter((entry) => entry.kind === 'character')
		.indexOf(card)
	return t('角色 {{value}}', { value: index + 1 })
}

/**
 * 页头主操作「全部定稿」：确认弹窗列出这次会被定稿的卡（研究 §一「全部
 * 定稿走同一个确认，列出哪几张卡会被定稿」）。定稿逐张顺序执行——并行
 * 定稿的返回快照互相覆盖时中间状态可能丢失，顺序执行让每张卡的副作用
 * （安装立绘、主视觉、放行）都按真实顺序发生。
 *
 * 全部完成后若这次操作让 firstChapterReady 首次成立，接着弹「第一章开始
 * 制作」的去留确认——与单张定稿同一语义（触发开工的那次定稿弹确认，
 * 只是提示不是闸门）。
 */
export function FinalizeAllButton({
	workId,
	visual,
}: {
	workId: string
	visual: Visual
}) {
	const commands = useVisualCommands(workId)
	const [confirming, setConfirming] = useState(false)
	const [running, setRunning] = useState(false)
	const [startedOpen, setStartedOpen] = useState(false)

	const drafts = visual.cards.filter((card) => card.status === 'draft')
	if (drafts.length === 0) return null

	async function finalizeAll() {
		setRunning(true)
		// before 是发起那一刻的快照：任何一张卡的定稿让门首次成立都算这次
		// 操作触发开工（顺序执行下只有一张卡会造成 false → true 翻转）。
		const before = visual
		let latest: Awaited<ReturnType<typeof commands.finalize>> = false
		for (const card of drafts) {
			latest = await commands.finalize(card.cardId)
			if (latest === false) break
		}
		setRunning(false)
		setConfirming(false)
		if (latest !== false && finalizeTriggeredStart(before, latest))
			setStartedOpen(true)
	}

	return (
		<>
			<Button
				variant="primary"
				icon={Check}
				disabled={commands.busy || running}
				data-testid="finalize-all"
				onClick={() => setConfirming(true)}
			>
				{t('全部定稿')}
			</Button>
			<ConfirmDialog
				open={confirming}
				title={t('全部定稿')}
				message={t('以下 {{count}} 张卡会被定稿：{{names}}', {
					count: drafts.length,
					names: drafts
						.map((card) => visualCardName(visual, card))
						.join(t('、')),
				})}
				confirmLabel={t('全部定稿')}
				cancelLabel={t('取消')}
				busy={running}
				testId="finalize-all-confirm"
				onConfirm={() => void finalizeAll()}
				onCancel={() => setConfirming(false)}
			/>
			<StartConfirmDialog
				workId={workId}
				open={startedOpen}
				onClose={() => setStartedOpen(false)}
			/>
		</>
	)
}
