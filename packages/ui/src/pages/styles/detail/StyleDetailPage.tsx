import type { StyleDto, StyleReferenceDto } from '@novelive/creator/contract'
import { ArrowLeft, Ellipsis, Palette } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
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
import { StyleStatusChip } from '../StyleStatusChip'
import { DescriptionSection } from './DescriptionSection'
import {
	type DescriptionItem,
	descriptionMatchesRaw,
	formatGeneratedDescription,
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
	const { style } = useStyle(id ?? '')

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
	return <LoadedDetailPage key={style.id} style={style} />
}

function LoadedDetailPage({ style }: { style: StyleDto }) {
	const navigate = useNavigate()
	const toast = useToast()
	const liveProgress = useStyleProgress(style.id)
	const [confirmingDelete, setConfirmingDelete] = useState(false)
	const [deletingReference, setDeletingReference] =
		useState<StyleReferenceDto>()
	const [deleteBusy, setDeleteBusy] = useState(false)
	const [actionBusy, setActionBusy] = useState(false)

	/* 步骤进度的合并视图。注意 store 的读侧把 running 一律回落成 pending
	   （崩溃恢复设计，store.ts settleRunning）——IPC DTO 里永远不会出现
	   running，所以「在跑」只能来自 styleLibrary.progress 事件流：
	   live.state === 'running' 时该步就是在跑（叠加 detail/imagesDone/
	   imagesTotal 颗粒进度）；live 报终态（done/failed/pending）时不强制，
	   终态以落盘重读为准（styleLibrary.changed 驱动的重读随即收敛）。 */
	const steps = useMemo(() => {
		const merged: Record<StyleStepName, MergedStep> = {
			classify: { ...style.steps.classify },
			describe: { ...style.steps.describe },
			samples: { ...style.steps.samples },
			trial: { ...style.steps.trial },
		}
		for (const name of stepOrder) {
			const live = liveProgress[name]
			if (live?.state !== 'running') continue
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
	// 停止/从未开始：没有在跑的步、四步未全 done、也没有失败——
	// 页面给出「继续分析」，只补没完成的部分（契约 startAnalysis 语义）。
	const stopped = !anyRunning && !allDone && failedStep === undefined
	// 从未开跑（四步全 pending）时「继续」在语义上是「开始」；中断过的分析才是继续。
	const neverStarted = stepOrder.every(
		(name) => steps[name].state === 'pending',
	)

	// 生成描述的八项编辑态：落库原文变化（重画/确认入库回写、或重新生成）时重同步；
	// 编辑本身不落库，随 redrawTrial/confirmTrial 的 generatedDescription 参数发。
	const [items, setItems] = useState<DescriptionItem[]>(() =>
		parseGeneratedDescription(style.generatedDescription),
	)
	useEffect(() => {
		setItems((current) =>
			descriptionMatchesRaw(current, style.generatedDescription)
				? current
				: parseGeneratedDescription(style.generatedDescription),
		)
	}, [style.generatedDescription])

	/** 编辑后与落库原文不同才带 generatedDescription（契约：两命令可顺带改描述）。 */
	const descriptionPatch = () =>
		descriptionMatchesRaw(items, style.generatedDescription)
			? {}
			: { generatedDescription: formatGeneratedDescription(items) }

	const runCommand = (command: () => Promise<unknown>) => {
		setActionBusy(true)
		void command()
			.catch((failure: unknown) => {
				toast(humanizeError(failure).message)
			})
			.finally(() => setActionBusy(false))
	}

	const startAnalysis = () =>
		runCommand(
			() =>
				window.novelive.call('styleLibrary.startAnalysis', {
					styleId: style.id,
				}).promise,
		)
	const stopAnalysis = () =>
		runCommand(
			() =>
				window.novelive.call('styleLibrary.stopAnalysis', { styleId: style.id })
					.promise,
		)
	const redraw = () =>
		runCommand(
			() =>
				window.novelive.call('styleLibrary.redrawTrial', {
					styleId: style.id,
					...descriptionPatch(),
				}).promise,
		)
	const confirmLibrary = () =>
		runCommand(
			() =>
				window.novelive.call('styleLibrary.confirmTrial', {
					styleId: style.id,
					...descriptionPatch(),
				}).promise,
		)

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

	/* 「确认入库」前置门槛的 UI 镜像（后端 confirmTrial 同款规则）：四步全部
	   done 且 samples 模式下至少一张已确认样本。不满足时按钮禁用 + 可见
	   提示指向样本区/分析进度——创作者不靠撞错误发现前置（M2 rework）。
	   门槛用合并后的 steps（live running 也算没跑完），与页头 Stepper 同口径。 */
	const confirmedSampleCount = style.references.filter(
		(reference) =>
			reference.origin === 'sample' && reference.sampleStatus === 'confirmed',
	).length
	const sampleGateOpen =
		style.referenceMode !== 'samples' || confirmedSampleCount > 0
	const confirmBlockers: string[] = [
		...(allDone ? [] : [t('分析还没有跑完，等四步全部完成后再确认入库')]),
		...(sampleGateOpen
			? []
			: [t('还没有确认任何样本，先在下方样本区挑出要保留的样本')]),
	]
	const confirmDisabledReason =
		confirmBlockers.length > 0 ? confirmBlockers.join(t('；')) : undefined

	/* 页头主操作随状态迁移：analyzing 无（停止在 ⋯ 菜单）；review 确认入库；
	   ready 重新试画；needs_attention 继续/重试（与「重试这一步」同款 startAnalysis，
	   只跑非 done 的步骤）。 */
	const primary =
		style.status === 'review' ? (
			// 前置未满足时禁用并给可见提示：Tooltip（悬停/聚焦浮层）+ 按钮下方
			// 的提示行（Tooltip 触屏点不到，提示行常驻可见）。禁用的 button 不
			// 触发悬停/聚焦事件，所以 Tooltip 套在外层 span 上而不是按钮本身。
			<span className={styles.confirmWrap}>
				{confirmDisabledReason ? (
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
				)}
				{confirmDisabledReason ? (
					<span className={styles.confirmHint} data-testid="style-confirm-hint">
						{confirmDisabledReason}
					</span>
				) : null}
			</span>
		) : style.status === 'ready' ? (
			<Button
				variant="primary"
				loading={actionBusy}
				data-testid="style-redraw"
				onClick={redraw}
			>
				{t('重新试画')}
			</Button>
		) : style.status === 'needs_attention' ? (
			<Button variant="primary" loading={actionBusy} onClick={startAnalysis}>
				{t('重试')}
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
						<StyleStatusChip status={style.status} />
					</span>
					{style.version > 0 ? (
						<span className={styles.version}>v{style.version}</span>
					) : null}
				</span>
			}
			actions={
				<>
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
				</>
			}
		>
			<div className={styles.content} data-testid="style-detail">
				<div>
					<StyleStepper steps={steps} />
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
					{stopped ? (
						<div className={styles.stepProgress}>
							<Button
								variant="secondary"
								data-testid="style-continue"
								loading={actionBusy}
								onClick={startAnalysis}
							>
								{neverStarted ? t('开始分析') : t('继续分析')}
							</Button>
						</div>
					) : null}
				</div>

				{/* 各区随步骤完成逐个出现（创作者边等边检查）；参考图与描述区常显——
				   参考图区带着上传入口，你的描述随时可写，生成描述的八项在写出后出现。 */}
				<ReferencesSection
					style={style}
					onDeleteReference={(reference) => setDeletingReference(reference)}
				/>
				<DescriptionSection
					style={style}
					items={items}
					onItemsChange={setItems}
				/>
				<SamplesSection style={style} />
				{steps.samples.state === 'done' ? (
					<ReferenceModeSection style={style} />
				) : null}
				{style.trials.length > 0 || steps.trial.state !== 'pending' ? (
					<TrialSection
						style={style}
						trialRunning={steps.trial.state === 'running'}
						showRedraw={style.status === 'review'}
						redrawBusy={actionBusy}
						onRedraw={redraw}
					/>
				) : null}
			</div>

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
