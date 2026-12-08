import {
	type StyleDto,
	type StyleReferenceDto,
	styleConfirmBlockers,
} from '@novelive/creator/contract'
import { ArrowLeft, Ellipsis, Palette } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
	Banner,
	Button,
	buttonClasses,
	ConfirmDialog,
	Details,
	Dropdown,
	type DropdownItem,
	EmptyState,
	Page,
	ProgressBar,
	Skeleton,
	Tooltip,
	useToast,
} from '../../../components'
import { useDelayedVisible } from '../../../components/Motion'
import { humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import { type StyleStepName, useStyle, useStyleProgress } from '../api'
import { RenameStyleModal } from '../RenameStyleModal'
import { StyleStatusChip } from '../StyleStatusChip'
import { DescriptionSection } from './DescriptionSection'
import {
	descriptionMatchesRaw,
	formatGeneratedDescription,
	type GeneratedDescriptionFields,
	parseGeneratedDescription,
} from './description'
import { ReferenceModeSection } from './ReferenceModeSection'
import { ReferencesSection } from './ReferencesSection'
import { SamplesSection } from './SamplesSection'
import styles from './StyleDetailPage.module.css'
import { StyleStepper, stepOrder } from './StyleStepper'
import { TrialSection } from './TrialSection'

const t = scoped('styles')

/** 冷启动骨架：Stepper + 区块占位，延迟 150ms 出现（DESIGN.md 骨架规则）。 */
function DetailSkeleton() {
	const visible = useDelayedVisible(150)
	if (!visible) return null
	return (
		<div
			className={styles.skeletonBlock}
			role="status"
			aria-label={t('正在读取画风')}
		>
			<Skeleton width="72%" height={34} radius="var(--radius-md)" />
			<Skeleton width="100%" height={180} radius="var(--radius-lg)" />
			<Skeleton width="100%" height={180} radius="var(--radius-lg)" />
		</div>
	)
}

type StepFailureDetail = NonNullable<
	StyleDto['steps'][StyleStepName]['details']
>[number]

type MergedStep = {
	state: StyleDto['steps'][StyleStepName]['state']
	error?: string
	details?: StepFailureDetail[]
	detail?: string
	imagesDone?: number
	imagesTotal?: number
}

/**
 * Details 折叠里的一行失败细节：参考图用 1-based 上传序号指代（创作者上传
 * 参考图时的第几张，参考图区按素材类型分组排列、与此序号顺序不同），
 * 出图单元直接给中文单元名——绝不渲染内部存储路径（契约 §2，D-06/V-01）。
 */
function failureDetailLine(detail: StepFailureDetail): string {
	if (detail.unit)
		return t('{{unit}}：{{message}}', {
			unit: detail.unit,
			message: detail.message,
		})
	return t('第 {{index}} 张参考图：{{message}}', {
		index: detail.index,
		message: detail.message,
	})
}

export function StyleDetailPage() {
	const { id } = useParams<{ id: string }>()
	const { style, reload } = useStyle(id ?? '')

	if (!id) return null
	if (style === undefined)
		return (
			<Page title="" width="list">
				<DetailSkeleton />
			</Page>
		)
	if (style === null)
		return (
			<Page title={t('找不到这个画风')} width="list">
				<EmptyState
					icon={Palette}
					text={t('这个画风已经被删除，或者链接写错了。')}
					actions={
						<Link to="/styles" className="nl-btn nl-btn-primary">
							{t('画风库')}
						</Link>
					}
				/>
			</Page>
		)
	// key 按画风 id：路由参数切换到另一个画风时整页状态（描述编辑态等）重建。
	return <LoadedDetailPage key={style.id} style={style} onReload={reload} />
}
function LoadedDetailPage({
	style,
	onReload,
}: {
	style: StyleDto
	onReload: () => void
}) {
	const navigate = useNavigate()
	const toast = useToast()
	const liveProgress = useStyleProgress(style.id)
	const [renaming, setRenaming] = useState(false)
	const [confirmingDelete, setConfirmingDelete] = useState(false)
	const [deletingReference, setDeletingReference] =
		useState<StyleReferenceDto>()
	const [deleteBusy, setDeleteBusy] = useState(false)
	const [actionBusy, setActionBusy] = useState(false)
	const [activeView, setActiveView] = useState<'analysis' | 'trial'>('analysis')
	const sectionRefs = useRef<Record<StyleStepName, HTMLDivElement | null>>({
		classify: null,
		describe: null,
		samples: null,
	})
	const descriptionFlushRef = useRef<(() => Promise<void> | undefined) | null>(
		null,
	)
	const selectStep = (step: StyleStepName) => {
		const wasTrial = activeView === 'trial'
		setActiveView('analysis')
		const scroll = () =>
			sectionRefs.current[step]?.scrollIntoView?.({
				behavior: 'smooth',
				block: 'start',
			})
		if (wasTrial) requestAnimationFrame(scroll)
		else scroll()
	}
	/* 步骤进度的合并视图：以快照为底，叠加实时 progress 事件里的在跑状态与
	   颗粒进度（detail、imagesDone/imagesTotal）。终态收敛以 style.steps 为准。 */
	const steps = useMemo(() => {
		const merged: Record<StyleStepName, MergedStep> = {
			classify: { ...style.steps.classify },
			describe: { ...style.steps.describe },
			samples: { ...style.steps.samples },
		}
		for (const name of stepOrder) {
			const live = liveProgress[name]
			if (live?.state !== 'running') continue
			// 若落盘态已是 done/failed，只在确认当前确有在跑事件时保留；若后端
			// 已在内存态标成 running，优先保留最新颗粒进度。
			if (merged[name].state !== 'pending' && merged[name].state !== 'running')
				continue
			merged[name] = {
				...merged[name],
				state: 'running',
				detail: live.detail,
				imagesDone: live.imagesDone,
				imagesTotal: live.imagesTotal,
			}
		}
		return merged
	}, [style, liveProgress])

	const runningStep = stepOrder.find((name) => steps[name].state === 'running')
	const failedStep = stepOrder.find((name) => steps[name].state === 'failed')
	const anyRunning = runningStep !== undefined
	const allDone = stepOrder.every((name) => steps[name].state === 'done')
	// 停止/从未开始：没有在跑的步、三步未全 done、也没有失败——
	// 页面给出「继续分析」，只补没完成的部分（契约 startAnalysis 语义）。
	const stopped = !anyRunning && !allDone && failedStep === undefined
	// 从未开跑（三步全 pending 且无已有产物）时「开始分析」，中断过的分析才是「继续分析」。
	const neverStarted =
		stepOrder.every((name) => steps[name].state === 'pending') &&
		!style.generatedDescription &&
		style.trials.length === 0

	// 生成描述的两栏编辑态：落库原文变化时（仅当没有本地未存改动或重生成了新描述）
	// 同步；DescriptionSection 失焦自动落库，离开页面也补存。
	const [descriptionFields, setDescriptionFields] =
		useState<GeneratedDescriptionFields>(() =>
			parseGeneratedDescription(style.generatedDescription),
		)
	const syncedRawRef = useRef(style.generatedDescription)
	useEffect(() => {
		if (style.generatedDescription === syncedRawRef.current) return
		syncedRawRef.current = style.generatedDescription
		setDescriptionFields((current) =>
			descriptionMatchesRaw(current, style.generatedDescription)
				? current
				: parseGeneratedDescription(style.generatedDescription),
		)
	}, [style.generatedDescription])

	/** 编辑后与落库原文不同才带 generatedDescription（契约：两命令可顺带改描述）。 */
	const descriptionPatch = () =>
		descriptionMatchesRaw(descriptionFields, style.generatedDescription)
			? {}
			: {
					generatedDescription: formatGeneratedDescription(descriptionFields),
				}
	const runCommand = (command: () => Promise<unknown>) => {
		if (actionBusy) return
		setActionBusy(true)
		void command()
			.catch((failure: unknown) => {
				toast(humanizeError(failure).message)
			})
			.finally(() => setActionBusy(false))
	}

	const startAnalysis = () =>
		runCommand(() => {
			const pending = descriptionFlushRef.current?.()
			const run = () =>
				window.novelive.call('styleLibrary.startAnalysis', {
					styleId: style.id,
				}).promise
			return pending ? pending.then(run) : run()
		})
	const stopAnalysis = () =>
		runCommand(
			() =>
				window.novelive.call('styleLibrary.stopAnalysis', { styleId: style.id })
					.promise,
		)
	const confirmLibrary = () =>
		runCommand(() => {
			const pending = descriptionFlushRef.current?.()
			const patch = descriptionPatch()
			const run = () =>
				window.novelive.call('styleLibrary.confirm', {
					styleId: style.id,
					...patch,
				}).promise
			return pending ? pending.then(run) : run()
		})

	const deleteStyle = async () => {
		setDeleteBusy(true)
		try {
			await window.novelive.call('styleLibrary.deleteStyle', {
				styleId: style.id,
			}).promise
			navigate('/styles')
		} catch (failure) {
			toast(humanizeError(failure).message)
			setDeleteBusy(false)
			setConfirmingDelete(false)
		}
	}

	const deleteReference = async () => {
		if (!deletingReference) return
		setDeleteBusy(true)
		try {
			await window.novelive.call('styleLibrary.deleteReference', {
				styleId: style.id,
				referenceId: deletingReference.id,
			}).promise
			setDeletingReference(undefined)
		} catch (failure) {
			toast(humanizeError(failure).message)
		} finally {
			setDeleteBusy(false)
		}
	}

	/* 「确认入库」前置门槛（与后端 styleLibrary.confirm 共用 styleConfirmBlockers）：
	   三步全部 done 且无论 samples 还是 originals 模式至少一张已确认样本（试画可跳过）。 */
	const confirmBlockers = styleConfirmBlockers({
		steps,
		references: style.references,
	}).map((blocker) =>
		blocker === 'unfinished_analysis'
			? t('分析还没有跑完，等三步全部完成后再确认入库')
			: t('还没有确认任何样本，先在下方样本区挑出要保留的样本'),
	)
	const confirmDisabledReason =
		confirmBlockers.length > 0 ? confirmBlockers.join(t('；')) : undefined

	/* 页头主操作随状态迁移：analyzing 且在跑无（停止在 ⋯ 菜单）；analyzing 但
	   停止/未开始为「继续分析」/「开始分析」；review 确认入库；ready 无主按钮；
	   needs_attention 的「重试这一步」已在错误横幅上，页头不重复放第二个重试钮。 */
	const primary =
		style.status === 'review' ? (
			confirmDisabledReason ? (
				<Tooltip text={confirmDisabledReason}>
					<span className={styles.confirmDisabledShell}>
						<Button
							variant="primary"
							disabled
							data-testid="style-confirm-library"
							onClick={confirmLibrary}
						>
							{t('确认入库')}
						</Button>
					</span>
				</Tooltip>
			) : (
				<Button
					variant="primary"
					loading={actionBusy}
					data-testid="style-confirm-library"
					onClick={confirmLibrary}
				>
					{t('确认入库')}
				</Button>
			)
		) : style.status === 'analyzing' && stopped ? (
			<Button
				variant="primary"
				loading={actionBusy}
				data-testid="style-continue"
				onClick={startAnalysis}
			>
				{neverStarted ? t('开始分析') : t('继续分析')}
			</Button>
		) : null

	const menuItems: DropdownItem[] = [
		...(anyRunning
			? [
					{
						label: t('停止'),
						testId: 'style-stop',
						onSelect: stopAnalysis,
					},
				]
			: []),
		{
			label: t('重命名…'),
			testId: 'style-rename',
			onSelect: () => setRenaming(true),
		},
		{
			label: t('删除画风…'),
			danger: true,
			onSelect: () => setConfirmingDelete(true),
		},
	]

	const imagesTotal = runningStep ? steps[runningStep].imagesTotal : undefined
	const imagesDone = runningStep ? steps[runningStep].imagesDone : undefined
	const showCounts = imagesTotal !== undefined && imagesTotal > 0

	return (
		<Page
			width="list"
			eyebrow={
				<Link to="/styles" className={styles.backRow}>
					<ArrowLeft size={13} strokeWidth={1.8} aria-hidden="true" />
					{t('画风库')}
				</Link>
			}
			title={
				<span className={styles.titleRow}>
					{style.name}
					<span data-testid="style-status" data-status={style.status}>
						<StyleStatusChip
							status={style.status}
							running={anyRunning}
							neverStarted={neverStarted}
						/>
					</span>
					{style.version > 0 ? (
						<span className={styles.version}>v{style.version}</span>
					) : null}
				</span>
			}
			actions={
				<div className={styles.headerActions}>
					{primary}
					<Dropdown
						label={t('更多操作')}
						className={buttonClasses('secondary')}
						trigger={
							<>
								<Ellipsis aria-hidden="true" size={16} strokeWidth={1.8} />
								{t('更多操作')}
							</>
						}
						items={menuItems}
					/>
				</div>
			}
			actionsNote={
				style.status === 'review' && confirmDisabledReason ? (
					<span className={styles.confirmHint} data-testid="style-confirm-hint">
						{confirmDisabledReason}
					</span>
				) : undefined
			}
		>
			<div className={styles.content} data-testid="style-detail">
				<div>
					<StyleStepper
						steps={steps}
						activeView={activeView}
						trialCount={style.trials.length}
						onSelectStep={selectStep}
						onSelectTrial={() => setActiveView('trial')}
					/>
					{runningStep ? (
						<div className={styles.stepProgress}>
							<ProgressBar
								active
								value={showCounts ? (imagesDone ?? 0) / imagesTotal : undefined}
								label={steps[runningStep].detail}
							/>
							<span className={styles.stepProgressMeta}>
								{steps[runningStep].detail ? (
									<span>{steps[runningStep].detail}</span>
								) : null}
								{showCounts ? (
									<span
										className={styles.stepProgressCount}
										data-testid="style-progress-count"
									>
										{t('{{done}}/{{total}}', {
											done: imagesDone ?? 0,
											total: imagesTotal,
										})}
									</span>
								) : null}
							</span>
						</div>
					) : null}
					{failedStep ? (
						<div className={styles.stepError}>
							<Banner
								kind="error"
								className={styles.stepErrorBanner}
								action={
									<Button
										variant="secondary"
										size="sm"
										data-testid="style-retry"
										loading={actionBusy}
										onClick={startAnalysis}
									>
										{t('重试这一步')}
									</Button>
								}
							>
								<span className={styles.stepErrorText}>
									{steps[failedStep].error}
								</span>
								{steps[failedStep].details?.length ? (
									<Details
										className={styles.stepErrorDetails}
										summary={t('查看失败细节')}
										testId="style-failure-details"
									>
										<ul
											className={styles.stepErrorList}
											data-testid="style-failure-detail-list"
										>
											{steps[failedStep].details?.map((detail) => (
												<li
													key={`${detail.index}-${detail.unit ?? detail.referenceId ?? ''}`}
												>
													{failureDetailLine(detail)}
												</li>
											))}
										</ul>
									</Details>
								) : null}
							</Banner>
						</div>
					) : null}
				</div>

				{activeView === 'trial' ? (
					<TrialSection
						style={style}
						analysisRunning={anyRunning}
						onReload={onReload}
					/>
				) : (
					<>
						<div
							ref={(node) => {
								sectionRefs.current.classify = node
							}}
						>
							<ReferencesSection
								style={style}
								running={anyRunning}
								onDeleteReference={(reference) =>
									setDeletingReference(reference)
								}
							/>
						</div>
						<div
							ref={(node) => {
								sectionRefs.current.describe = node
							}}
						>
							<DescriptionSection
								style={style}
								fields={descriptionFields}
								onFieldsChange={setDescriptionFields}
								flushRef={descriptionFlushRef}
							/>
						</div>
						<div
							ref={(node) => {
								sectionRefs.current.samples = node
							}}
						>
							<SamplesSection style={style} />
						</div>
						{steps.samples.state === 'done' ? (
							<ReferenceModeSection style={style} />
						) : null}
					</>
				)}
			</div>

			<RenameStyleModal
				style={renaming ? style : undefined}
				onClose={() => setRenaming(false)}
			/>
			<ConfirmDialog
				open={confirmingDelete}
				title={t('删除这个画风？')}
				message={t(
					'「{{name}}」的参考图、样本和试画会一起彻底删除，无法恢复。',
					{ name: style.name },
				)}
				confirmLabel={t('彻底删除')}
				cancelLabel={t('取消')}
				danger
				busy={deleteBusy}
				onConfirm={() => void deleteStyle()}
				onCancel={() => {
					if (!deleteBusy) setConfirmingDelete(false)
				}}
			/>
			<ConfirmDialog
				open={deletingReference !== undefined}
				title={t('删除这张参考图？')}
				message={t('这张参考图会一起从分析里移除，无法恢复。')}
				confirmLabel={t('删除')}
				cancelLabel={t('取消')}
				danger
				busy={deleteBusy}
				onConfirm={() => void deleteReference()}
				onCancel={() => {
					if (!deleteBusy) setDeletingReference(undefined)
				}}
			/>
		</Page>
	)
}
