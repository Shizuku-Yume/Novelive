import type { ProductionSnapshot } from '@novelive/creator/contract'
import {
	BookOpen,
	ChevronsDown,
	ChevronsUp,
	CircleStop,
	Ellipsis,
	MessageCircle,
	Palette,
	Play,
	RotateCcw,
	SquarePen,
} from 'lucide-react'
import { useState } from 'react'
import {
	Button,
	ButtonLink,
	ConfirmDialog,
	Dropdown,
	useToast,
} from '../../components'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import { stopConfirmCopy, stopResultCopy } from '../production/actions'
import { useWorkProduction } from '../work/WorkProduction'
import styles from './Runs.module.css'
import type { WorkflowSummary } from './useWorkflows'

const t = scoped('runs')

/**
 * 执行级介入动作：可用性全部由 production.get 快照 + subject 推导，
 * 与制作页同一套命令与确认文案。快照经 WorkProduction outlet 上下文
 * 共享（production.snapshot 事件驱动，页面无需自行订阅）。
 */

/** 准备执行的主操作：停止 / 继续准备 / 去确认主视觉。 */
function PreparationActions({
	workflow,
	snapshot,
}: {
	workflow: WorkflowSummary
	snapshot: ProductionSnapshot
}) {
	const { run, pending } = useWorkProduction()
	const toast = useToast()
	const [confirmStop, setConfirmStop] = useState(false)
	const preparation = snapshot.preparation
	const { workId } = snapshot

	const prepRunning = preparation?.status === 'running'
	const prepActionable =
		preparation !== undefined &&
		(preparation.status === 'stopped' ||
			preparation.status === 'failed' ||
			preparation.status === 'blocked')
	// 视觉设定工作台（task 06）：confirm-visual 相位永不可观测（章节行在
	// firstChapterReady 成立时提交并当场恢复），这里与 WorkPage 同一推导：
	// 工作台存在且第一章放行门还没开时，制作被视觉设定挡着，给出进工作台的入口。
	const visual = snapshot.visual
	const atVisualConfirm = visual !== null && !visual.gates.firstChapterReady
	const stopCopy = stopConfirmCopy({
		prepRunning: prepRunning ?? false,
		chaptersRunning: snapshot.status === 'producing',
	})

	if (prepRunning)
		return (
			<>
				<Button
					variant="danger"
					icon={CircleStop}
					disabled={pending('production.stop')}
					onClick={() => setConfirmStop(true)}
				>
					{t('停止制作')}
				</Button>
				<ConfirmDialog
					open={confirmStop}
					title={stopCopy.title}
					message={stopCopy.message}
					confirmLabel={stopCopy.title}
					danger
					busy={pending('production.stop')}
					onConfirm={() => {
						setConfirmStop(false)
						void run('production.stop', { workId }).then((done) => {
							if (!done) return
							toast(stopResultCopy(done), CircleStop)
						})
					}}
					onCancel={() => setConfirmStop(false)}
				/>
			</>
		)
	if (atVisualConfirm)
		return (
			<ButtonLink
				variant="primary"
				icon={Palette}
				to={workRoute('confirmVisual', workId)}
			>
				{t('去视觉设定')}
			</ButtonLink>
		)
	if (
		prepActionable ||
		workflow.status === 'attention' ||
		workflow.status === 'stopped'
	)
		return (
			<Button
				variant="primary"
				icon={Play}
				disabled={pending('production.continue')}
				onClick={() =>
					void run('production.continue', { workId }).then((done) => {
						if (done) toast(t('继续准备，已完成的单元不会重做'), Play)
					})
				}
			>
				{t('继续准备')}
			</Button>
		)
	return null
}

/** 章节执行的主操作与 ⋯ 菜单：重跑 / 编辑器 / 重做 / 优先。 */
function ChapterActions({
	workflow,
	snapshot,
}: {
	workflow: WorkflowSummary
	snapshot: ProductionSnapshot
}) {
	const { run, pending } = useWorkProduction()
	const toast = useToast()
	const [confirmRedo, setConfirmRedo] = useState(false)
	const { workId } = snapshot
	const chapterId = workflow.subject.chapterId
	const chapter = chapterId
		? snapshot.chapters.find((entry) => entry.chapterId === chapterId)
		: undefined
	if (!chapter || !chapterId) return null

	const waitingWithIssue =
		chapter.status === 'waiting' && Boolean(chapter.issue)
	const published = chapter.status === 'published'
	const canPrioritize =
		snapshot.phase === 'producing' &&
		chapter.status === 'waiting' &&
		!chapter.priority &&
		snapshot.blockedChapterId !== chapterId

	const menuItems = [
		{
			label: t('重做这一章'),
			icon: RotateCcw,
			disabled:
				pending('production.redoChapter') || chapter.status === 'producing',
			onSelect: () => setConfirmRedo(true),
		},
		...(canPrioritize
			? [
					{
						label: t('优先制作'),
						icon: ChevronsUp,
						disabled: pending('production.prioritizeChapter'),
						onSelect: () =>
							void run('production.prioritizeChapter', { workId, chapterId }),
					},
				]
			: []),
		...(chapter.priority
			? [
					{
						label: t('取消优先'),
						icon: ChevronsDown,
						disabled: pending('production.unprioritizeChapter'),
						onSelect: () =>
							void run('production.unprioritizeChapter', { workId, chapterId }),
					},
				]
			: []),
	]

	return (
		<>
			{waitingWithIssue ? (
				<Button
					variant="primary"
					icon={RotateCcw}
					disabled={pending('production.retryChapter')}
					onClick={() =>
						void run('production.retryChapter', { workId, chapterId }).then(
							(done) => {
								if (done) toast(t('已重新排队'), RotateCcw)
							},
						)
					}
				>
					{t('重跑这一章')}
				</Button>
			) : null}
			{published ? (
				<ButtonLink
					variant="secondary"
					icon={SquarePen}
					to={`${workRoute('editor', workId)}?chapterId=${encodeURIComponent(chapterId)}`}
				>
					{t('在编辑器中打开')}
				</ButtonLink>
			) : null}
			<Dropdown
				label={t('更多')}
				className={`nl-icon-btn ${styles.dropdownIcon}`}
				trigger={<Ellipsis aria-hidden="true" size={16} strokeWidth={1.8} />}
				items={menuItems}
			/>
			<ConfirmDialog
				open={confirmRedo}
				title={t('重做这一章')}
				message={
					published
						? t(
								'这一章会从写剧本开始重做，已发布的内容会被新版本替换；重做期间其他章节照常排队。',
							)
						: t('这一章会从写剧本开始重做，已有的中间结果会废弃重跑。')
				}
				confirmLabel={t('重做这一章')}
				busy={pending('production.redoChapter')}
				onConfirm={() => {
					setConfirmRedo(false)
					void run('production.redoChapter', { workId, chapterId }).then(
						(done) => {
							if (done) toast(t('已排入重做'), RotateCcw)
						},
					)
				}}
				onCancel={() => setConfirmRedo(false)}
			/>
		</>
	)
}

/** 执行头行动作分派：按 kind + 快照状态给一个主操作，其余进 ⋯ 菜单。 */
export function ExecutionActions({
	workflow,
	snapshot,
	onOpenAgent,
}: {
	workflow: WorkflowSummary
	snapshot: ProductionSnapshot
	onOpenAgent?(sessionId: string): void
}) {
	const { workId } = snapshot
	switch (workflow.kind) {
		case 'preparation':
			return <PreparationActions workflow={workflow} snapshot={snapshot} />
		case 'chapter':
			return <ChapterActions workflow={workflow} snapshot={snapshot} />
		case 'agent': {
			const sessionId = workflow.subject.sessionId
			if (!sessionId || !onOpenAgent) return null
			return (
				<Button
					variant="secondary"
					icon={MessageCircle}
					onClick={() => onOpenAgent(sessionId)}
				>
					{t('打开对话')}
				</Button>
			)
		}
		case 'redraw': {
			const chapterId = workflow.subject.chapterId
			const sceneId = workflow.subject.sceneId
			return (
				<>
					{chapterId ? (
						<ButtonLink
							variant="secondary"
							icon={SquarePen}
							to={`${workRoute('editor', workId)}?chapterId=${encodeURIComponent(chapterId)}${sceneId ? `&sceneId=${encodeURIComponent(sceneId)}` : ''}`}
						>
							{t('在编辑器中打开')}
						</ButtonLink>
					) : (
						<ButtonLink
							variant="secondary"
							icon={BookOpen}
							to={workRoute('bible', workId)}
						>
							{t('在设定集中查看')}
						</ButtonLink>
					)}
				</>
			)
		}
	}
}
