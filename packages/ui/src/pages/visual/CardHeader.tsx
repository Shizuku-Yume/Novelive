import type { CommandInput } from '@novelive/creator/contract'
import {
	Check,
	CircleCheck,
	Ellipsis,
	Lock,
	LockOpen,
	PenLine,
	Sparkles,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { useOutletContext } from 'react-router-dom'
import { Button, buttonClasses, IconButton } from '../../components/Button'
import { Dropdown, type DropdownItem } from '../../components/Dropdown'
import { Tooltip } from '../../components/Extended'
import { useToast } from '../../components/Toast'
import { scoped } from '../../i18n'
import styles from './CardHeader.module.css'
import { ReopenWarning, StartConfirmDialog } from './dialogs'
import type { Visual, VisualCard } from './types'
import { finalizeTriggeredStart, useVisualCommands } from './useVisualCommands'

const t = scoped('visual')

/** Shell 的 Agent 面板入口（与 bible 页同一形状；undefined 兜底无壳测试环境）。 */
interface AgentOutlet {
	openAgent?(sessionId?: string): void
	setAgentPosition(position: CommandInput<'chat.send'>['position']): void
}

/**
 * 视觉工作台卡头（每张卡共用）：标题、草稿/定稿状态、「问 Agent」入口、
 * 草稿时的「定稿」按钮、⋯ 菜单（定稿后收进「改回草稿」，卡组件经
 * `extraMenu` 追加「版本历史」等自己的项）。
 *
 * 触发开工的那次定稿（firstChapterReady false → true）在命令返回快照后
 * 弹确认（规格「确认只是提示不是闸门」——制作不等确认）：「去制作页」
 * 导航离开、「留下」继续调其余卡。改回草稿前弹确认说明已用它画好的图
 * 会标为过期（研究 §一「草稿→定稿」）。这两个弹窗是卡头自己的状态，
 * 卡组件不需要知道。
 */
export function CardHeader({
	workId,
	visual,
	card,
	title,
	extraItems,
	extraMenu,
}: {
	workId: string
	visual: Visual
	card: VisualCard
	title: string
	/** ⋯ 菜单里追加的菜单项（「版本历史」等——研究 §一「从卡头 ⋯ → 版本历史打开」），排在「改回草稿」之后。 */
	extraItems?: DropdownItem[]
	/** 卡头操作区追加的自由内容（渲染在 ⋯ 菜单之后；进菜单的项请用 extraItems）。 */
	extraMenu?: ReactNode
}) {
	const commands = useVisualCommands(workId)
	const toast = useToast()
	const outlet = useOutletContext<AgentOutlet | undefined>()
	const [confirmReopen, setConfirmReopen] = useState(false)
	const [startedOpen, setStartedOpen] = useState(false)

	const final = card.status === 'final'
	// 画风卡引用的库画风已被删除：定稿会绑死一个失效来源，先禁用并说明去向。
	const styleMissing =
		card.kind === 'style' &&
		visual.style.sourceKind === 'library' &&
		visual.style.styleMissing === true
	const finalizeBlocked = styleMissing && !final

	async function finalize() {
		const result = await commands.finalize(card.cardId)
		if (result === false) return
		if (finalizeTriggeredStart(visual, result)) {
			// 触发开工的那次定稿弹确认（规格）：去留选择，不是强制跳转。
			setStartedOpen(true)
		} else {
			toast(t('已定稿'), CircleCheck)
		}
	}

	async function reopen() {
		setConfirmReopen(false)
		const result = await commands.reopen(card.cardId)
		if (result !== false) toast(t('已重开为草稿'), LockOpen)
	}

	function askAgent() {
		outlet?.setAgentPosition({ kind: 'visual', cardId: card.cardId })
		outlet?.openAgent?.()
	}

	const menuItems: DropdownItem[] = []
	if (final)
		menuItems.push({
			label: t('改回草稿'),
			icon: LockOpen,
			testId: 'card-reopen',
			onSelect: () => setConfirmReopen(true),
		})
	if (extraItems) menuItems.push(...extraItems)

	return (
		<header className={styles.header} data-testid="card-header">
			<div className={styles.heading}>
				<h2 className={styles.title}>{title}</h2>
				{final ? (
					<span
						className={`label-caps label-caps-zh ${styles.statusFinal}`}
						data-testid="card-status"
					>
						<Lock size={13} strokeWidth={1.8} aria-hidden="true" />
						{t('已定稿')}
					</span>
				) : (
					<span
						className={`label-caps label-caps-zh ${styles.statusDraft}`}
						data-testid="card-status"
					>
						<PenLine size={13} strokeWidth={1.8} aria-hidden="true" />
						{t('草稿')}
					</span>
				)}
			</div>
			<div className={styles.actions}>
				<IconButton
					icon={Sparkles}
					label={t('把这张卡带进 Agent')}
					size={28}
					data-testid="card-ask-agent"
					onClick={askAgent}
				/>
				{!final &&
					(finalizeBlocked ? (
						<Tooltip
							text={t(
								'画风库里的这套画风已被删除，先去画风库重选或改用自动选择',
							)}
						>
							<span>
								<Button
									variant="secondary"
									size="sm"
									icon={Check}
									disabled
									data-testid="card-finalize"
								>
									{t('定稿')}
								</Button>
							</span>
						</Tooltip>
					) : (
						<Button
							variant="secondary"
							size="sm"
							icon={Check}
							disabled={commands.busy}
							data-testid="card-finalize"
							onClick={() => void finalize()}
						>
							{t('定稿')}
						</Button>
					))}
				{menuItems.length > 0 && (
					<Dropdown
						label={t('更多')}
						className={buttonClasses('ghost', 'sm')}
						trigger={<Ellipsis aria-hidden="true" size={16} />}
						items={menuItems}
					/>
				)}
				{extraMenu}
			</div>
			<ReopenWarning
				open={confirmReopen}
				staleCount={card.staleCount}
				busy={commands.busy}
				onConfirm={() => void reopen()}
				onCancel={() => setConfirmReopen(false)}
			/>
			<StartConfirmDialog
				workId={workId}
				open={startedOpen}
				onClose={() => setStartedOpen(false)}
			/>
		</header>
	)
}
