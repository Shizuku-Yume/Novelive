import type { CommandInput } from '@novelive/creator/contract'
import { ArrowLeft, Ellipsis, Palette } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate, useOutletContext } from 'react-router-dom'
import { InfoTooltip, ScrollArea } from '../../components'
import { buttonClasses } from '../../components/Button'
import { Dropdown } from '../../components/Dropdown'
import { Toggle } from '../../components/Form'
import { EmptyState } from '../../components/Page'
import { formatVolumeLabel } from '../../format/chapter'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import { PreparationPanel } from '../production/PreparationPanel'
import { useWorkProduction } from '../work/WorkProduction'
import { CharacterCard } from './CharacterCard'
import { FinalizeAllButton } from './FinalizeAllButton'
import { StyleCard } from './StyleCard'
import type { Visual } from './types'
import { type AutoFinalizeHandle, useAutoFinalize } from './useAutoFinalize'
import { useSelectedCard, useVisualWorkbench } from './useVisualWorkbench'
import styles from './Visual.module.css'
import { VisualRail } from './VisualRail'

const t = scoped('visual')

/** Shell 的 Agent 面板语境（与 bible 页同一形状；undefined 兜底无壳测试环境）。 */
interface AgentOutlet {
	agentOpen?: boolean
	setAgentPosition?(position: CommandInput<'chat.send'>['position']): void
}

/**
 * 视觉设定工作台（取代确认点 1 页）：满幅三栏工作台——页头、左栏 220px
 * 卡列表、中区一次一张卡。布局骨架沿用设定集（DESIGN.md「多栏资料工作台
 * 占满主区域」）：页面自己持有滚动，height 填满主区域，rail 与中区各自
 * 滚动。Agent 面板打开时中区右移让位（padding-inline-end = 面板宽 + 间距），
 * 卡始终不被 420px 覆盖层挡住。
 */
export function VisualPage() {
	const { snapshot } = useWorkProduction()
	const workId = snapshot.workId
	const workbench = useVisualWorkbench(workId)
	const { visual } = workbench

	if (visual)
		return <Workbench workId={workId} visual={visual} workbench={workbench} />

	// 候选还在生成（或准备失败/停止在候选之前）时，工作台迟早会有内容：
	// 渲染准备进度而不是一条死路空态（沿用确认点 1 页的 GATE-1 / CNF-2 语义）。
	if (snapshot.preparation && snapshot.preparation.status !== 'done')
		return <PreparationStandby />

	return <VisualEmpty workId={workId} />
}

/** 准备阶段的工作台门厅：页头 + 准备进度 + 一句实话，不是死路。 */
function PreparationStandby() {
	const { snapshot } = useWorkProduction()
	return (
		<div className={styles.page} data-testid="visual-page">
			<WorkbenchHeader />
			<div className={styles.standby}>
				<ScrollArea className={styles.standbyScroll}>
					<div className={styles.standbyBody}>
						<PreparationPanel />
						<EmptyState
							icon={Palette}
							text={
								snapshot.preparation?.status === 'running'
									? t('候选还在生成，完成后这里会列出每张卡。')
									: t('准备完成后，视觉设定的候选会列在这里。')
							}
						/>
					</div>
				</ScrollArea>
			</div>
		</div>
	)
}

/** 工作台不存在的终态（准备完成后仍无卡）：实话 + 回作品页。 */
function VisualEmpty({ workId }: { workId: string }) {
	const navigate = useNavigate()
	return (
		<div className={styles.page} data-testid="visual-page">
			<WorkbenchHeader />
			<EmptyState
				icon={Palette}
				title={t('还没有视觉设定卡')}
				text={t('准备制作完成后，这里会出现画风与主要角色定稿卡。')}
				actions={
					<button
						type="button"
						className={buttonClasses('primary')}
						onClick={() => navigate(workRoute('work', workId))}
					>
						{t('返回概览')}
					</button>
				}
			/>
		</div>
	)
}

function Workbench({
	workId,
	visual,
	workbench,
}: {
	workId: string
	visual: Visual
	workbench: ReturnType<typeof useVisualWorkbench>
}) {
	const { snapshot } = useWorkProduction()
	const { sections, groupsOf } = workbench
	const { selectedId, select } = useSelectedCard(visual.cards)
	const autoFinalize = useAutoFinalize(workId)
	const outlet = useOutletContext<AgentOutlet | undefined>()

	// 把当前卡带进 Agent 面板语境（position 只标记语境，chat.send 的
	// {kind:'visual', cardId} 分支——契约 s4 Revision §2）；离开页面时清除，
	// 与 bible 页同一语义（setAgentPosition 是壳层的稳定 setter，依赖它不依赖
	// outlet 对象本身——context 对象每渲染换引用，否则陷入效果循环）。
	const setAgentPosition = outlet?.setAgentPosition
	useEffect(() => {
		if (!setAgentPosition) return
		setAgentPosition({ kind: 'visual', cardId: selectedId })
		return () => setAgentPosition(undefined)
	}, [setAgentPosition, selectedId])

	const selected = visual.cards.find((card) => card.cardId === selectedId)
	const agentOpen = outlet?.agentOpen ?? false
	// 只有一张卡（画风卡，角色卡还没长出来）时左栏只剩一行，徒占 220px：
	// 收掉整栏，把「自动定稿」挪到页头计数旁。
	const singleCard = visual.cards.length === 1

	return (
		<div
			className={styles.page}
			data-testid="visual-page"
			data-agent-open={agentOpen ? 'true' : undefined}
		>
			<WorkbenchHeader
				visual={visual}
				workId={workId}
				autoFinalize={singleCard ? autoFinalize : undefined}
			/>
			<div className={styles.root}>
				{/* 准备没跑完（或失败/停止）时页头下方先放准备进度（研究 §一）——
				    卡已存在但批次还在画时，面板说清整批跑到哪一步；
				    准备完成后 PreparationPanel 自己隐藏（done 无花费时返回 null），
				    这里只在非 done 时挂载，花费总结不进工作台。 */}
				{snapshot.preparation && snapshot.preparation.status !== 'done' && (
					<PreparationPanel />
				)}
				<div className={styles.workbench} data-single={singleCard || undefined}>
					{!singleCard && (
						<VisualRail
							visual={visual}
							sections={sections}
							groupsOf={groupsOf}
							preparationRunning={snapshot.preparation?.status === 'running'}
							selectedId={selectedId}
							onSelect={select}
							autoFinalize={autoFinalize}
						/>
					)}
					<div
						className={styles.center}
						data-testid="visual-card"
						data-card-id={selected?.cardId}
						data-status={selected?.status}
					>
						<ScrollArea className={styles.centerScroll}>
							<div className={styles.centerColumn}>
								{selected?.kind === 'style' && (
									<StyleCard workId={workId} visual={visual} card={selected} />
								)}
								{selected?.kind === 'character' && (
									<CharacterCard
										workId={workId}
										visual={visual}
										card={selected}
									/>
								)}
							</div>
						</ScrollArea>
					</div>
				</div>
			</div>
		</div>
	)
}

/** 定稿计数：已定稿 N / M（全部卡）。 */
function finalizedCount(visual: Visual | undefined) {
	if (!visual) return { finalized: 0, total: 0 }
	return {
		finalized: visual.cards.filter((card) => card.status === 'final').length,
		total: visual.cards.length,
	}
}

/**
 * 页头：eyebrow「系列 · 卷 · 视觉设定」+ 标题，右侧依次是计数
 * 「已定稿 N / M」（开工后换「第一章制作中」+ 去制作页链接）、「更多」
 * 菜单（回作品页）、主操作「全部定稿」。
 */
function WorkbenchHeader({
	visual,
	workId,
	autoFinalize,
}: {
	visual?: Visual
	workId?: string
	/** 单卡时「自动定稿」挪进页头（左栏整栏隐藏时由这里渲染开关）。 */
	autoFinalize?: AutoFinalizeHandle
}) {
	const { project } = useWorkProduction()
	const navigate = useNavigate()
	const { finalized, total } = finalizedCount(visual)
	const firstChapterReady = visual?.gates.firstChapterReady ?? false

	const eyebrow = project
		? t('{{series}} · {{volume}}', {
				series: project.seriesTitle,
				volume: formatVolumeLabel({ index: project.volumeIndex }),
			})
		: t('视觉设定')

	return (
		<header className={styles.header}>
			<div className={styles.headerLeft}>
				<span className={`label-caps label-caps-zh ${styles.eyebrow}`}>
					{eyebrow}
				</span>
				<h1 className={styles.headerTitle}>{t('视觉设定')}</h1>
			</div>
			<div className={styles.headerControls}>
				{visual && workId ? (
					<>
						{firstChapterReady ? (
							<span
								className={styles.count}
								data-testid="visual-first-chapter-running"
							>
								{t('第一章制作中')}
								<button
									type="button"
									className={styles.countLink}
									onClick={() => navigate(workRoute('production', workId))}
								>
									{t('去制作页')}
								</button>
							</span>
						) : (
							<span
								className={`tabular-nums ${styles.count}`}
								data-testid="visual-count"
							>
								{t('已定稿 {{finalized}} / {{total}}', { finalized, total })}
							</span>
						)}
						{autoFinalize && (
							<span className={styles.headerToggle}>
								<span className={styles.headerToggleLabel}>
									{t('自动定稿')}
									<InfoTooltip
										label={t('自动定稿说明')}
										text={t(
											'打开后，每张卡的候选准备好时会自动定稿；画风与第一章主要角色全部定稿后会自动开始制作第一章。',
										)}
									/>
								</span>
								<Toggle
									on={autoFinalize.on}
									disabled={!autoFinalize.loaded || autoFinalize.saving}
									aria-label={t('自动定稿')}
									data-testid="visual-auto-finalize"
									onChange={(next) => autoFinalize.toggle(next)}
								/>
							</span>
						)}
						{total > 1 && <FinalizeAllButton workId={workId} visual={visual} />}
						<Dropdown
							label={t('更多')}
							className={buttonClasses('ghost')}
							triggerTestId="visual-more"
							trigger={
								<>
									<Ellipsis aria-hidden="true" size={16} />
									{t('更多')}
								</>
							}
							items={[
								{
									label: t('先不定稿，回作品页'),
									icon: ArrowLeft,
									onSelect: () => navigate(workRoute('work', workId)),
								},
							]}
						/>
					</>
				) : null}
			</div>
		</header>
	)
}
