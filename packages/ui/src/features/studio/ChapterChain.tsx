import type { CommandOutput } from '@novelive/creator/contract'
import { ArrowUp, Brush, RotateCcw, ScanEye } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { actionLabel } from '../../format/action'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import {
	Button,
	CREW_ROLE_META,
	RoleAvatar,
	Skeleton,
	StatusWord,
} from '../../kit'
import { useSessions } from '../sessions'
import { type Chapter, call } from './api'
import s from './Studio.module.css'
import type { Destination } from './StudioDialog'
export function ChapterChain({
	row,
	reviewReason,
	canResume,
	canRetry,
	stopped,
	refresh,
	show,
}: {
	row: Chapter
	reviewReason?: string
	canResume: boolean
	canRetry: boolean
	stopped: boolean
	refresh: () => void
	show: (target: Destination) => void
}) {
	const { workId, chapterId, revision, title, priorityOrder } = row
	const { open } = useSessions()
	const go = useNavigate()
	const { t } = useTranslation('studio')
	const [chain, setChain] = useState<CommandOutput<'workflow.chapter.chain'>>()
	const [error, setError] = useState<string>()
	const [busy, setBusy] = useState(false)
	useEffect(() => {
		let live = true
		call('workflow.chapter.chain', {
			workId: row.workId,
			chapterId: row.chapterId,
		}).then(
			(result) => {
				if (live) setChain(result)
			},
			(reason) => {
				if (live) setError(humanizeError(reason).message)
			},
		)
		return () => {
			live = false
		}
	}, [row])
	async function act(fn: () => Promise<unknown>) {
		setBusy(true)
		setError(undefined)
		try {
			await fn()
		} catch (reason) {
			setError(humanizeError(reason).message)
		} finally {
			refresh()
			setBusy(false)
		}
	}
	const statuses = {
		pending: t('未开始'),
		running: t('进行中'),
		completed: t('已完成'),
		failed: t('出错'),
		interrupted: t('已中断'),
		disabled: t('已跳过'),
		waiting: t('待确认'),
	}
	const resultText = (
		step: NonNullable<typeof chain>['steps'][number],
		fallback?: string,
	) =>
		reviewReason && step.stepId === 'chapter_review' && step.status === 'failed'
			? reviewReason
			: step.issueKind
				? humanizeError(step.issueKind).message
				: display(step.lastResult, fallback)
	const focus = {
		kind: 'chapter',
		id: chapterId,
		chapterId,
		label: title,
		objectRevision: revision,
	} as const
	const page = { workId, view: 'studio', chapterId }
	// 尚未执行的常规步骤没有进度可看；保留自定义检查、跳过项和可打开的会话。
	const steps = chain?.steps.filter(
		(step) =>
			step.status !== 'pending' ||
			step.action ||
			step.sessionId ||
			step.lastResult,
	)
	return (
		<div className={s.detail} data-testid="chapter-chain">
			{error && (
				<span role="alert" className={s.warning}>
					{error}
				</span>
			)}
			{!chain ? (
				<Skeleton />
			) : (
				<>
					{steps && steps.length > 0 && (
						<div className={s.steps}>
							{steps.map((step) => {
								const clickable = Boolean(step.sessionId && step.role)
								return (
									<Button
										key={step.stepId}
										variant="unstyled"
										className={s.step}
										title={resultText(step)}
										disabled={!clickable}
										onClick={() => {
											if (!step.sessionId || !step.role) return
											open({
												workId,
												role: step.role,
												sessionId: step.sessionId,
												focus,
												page,
											})
										}}
									>
										{step.role && (
											<span className={s.stepRole}>
												<RoleAvatar role={step.role} size="sm" />
												<span>{CREW_ROLE_META[step.role].label}</span>
											</span>
										)}
										{step.action && (
											<span className={s.stepAction}>
												{actionLabel(step.action)}
											</span>
										)}
										<StatusWord
											tone={step.status === 'failed' ? 'danger' : 'neutral'}
										>
											{statuses[step.status]}
										</StatusWord>
									</Button>
								)
							})}
						</div>
					)}
					{chain.steps
						.filter(
							(step) =>
								step.status === 'failed' ||
								step.status === 'interrupted' ||
								step.status === 'running',
						)
						.map((step) => (
							<div
								className={step.status === 'failed' ? s.warning : s.muted}
								key={step.stepId}
								data-testid="step-result"
							>
								{[
									actionLabel(step.action),
									resultText(
										step,
										step.status === 'failed' ? t('执行失败，请查看会话') : '',
									),
								]
									.filter(Boolean)
									.join(' · ')}
							</div>
						))}
					{(row.paint.total > 0 || row.inspect.total > 0) && (
						<div className={s.muted}>
							{t('出图 {{paint}}，监修 {{inspect}}', {
								paint: row.paint.done + ' / ' + row.paint.total,
								inspect: row.inspect.done + ' / ' + row.inspect.total,
							})}
						</div>
					)}
					{chain.scenes.length > 0 && (
						<div className={s.actions}>
							{chain.scenes.map(({ sceneId }, index) => {
								const label = t('第 {{number}} 场', { number: index + 1 })
								return (
									<Button
										key={sceneId}
										size="sm"
										variant="ghost"
										onClick={() =>
											open({
												workId,
												role: 'director',
												anchorKind: 'chapter',
												anchorId: chapterId,
												page,
												focus: {
													kind: 'scene',
													id: sceneId,
													sceneId,
													chapterId,
													label: title + ' · ' + label,
												},
											})
										}
									>
										{label} · {t('讨论')}
									</Button>
								)
							})}
						</div>
					)}
					<div className={s.actions}>
						{chain.scenes.length > 0 && (
							<Button
								icon={ScanEye}
								size="sm"
								onClick={() =>
									go('/script', {
										state: {
											preview: true,
											screening: true,
											position: { chapterId },
										},
									})
								}
							>
								{t('成片检查')}
							</Button>
						)}
						{canRetry && (
							<Button
								icon={RotateCcw}
								size="sm"
								disabled={busy}
								onClick={() =>
									void act(() =>
										call('workflow.chapter.retry', {
											workId,
											chapterId,
											startProduction: !stopped,
										}),
									)
								}
							>
								{t('重试本章')}
							</Button>
						)}
						{canResume && (
							<Button
								size="sm"
								disabled={busy}
								onClick={() =>
									void act(() => call('crew.resume', { workId, chapterId }))
								}
							>
								{t('恢复本章制作')}
							</Button>
						)}
						{(chain.scenes.length > 0 || row.published) && (
							<Button
								size="sm"
								icon={RotateCcw}
								disabled={busy}
								onClick={() =>
									show({ type: 'redo', title: t('重做本章'), row })
								}
							>
								{t('重做本章')}
							</Button>
						)}
						<Button
							icon={ArrowUp}
							size="sm"
							disabled={busy}
							onClick={() =>
								void act(() =>
									call('workflow.chapter.setPriority', {
										workId,
										chapterId,
										expectedRevision: revision,
										priority: priorityOrder === null,
									}),
								)
							}
						>
							{priorityOrder === null ? t('优先制作') : t('取消优先')}
						</Button>
						{chain.assets.length > 0 && (
							<Button
								icon={Brush}
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() =>
									show({ type: 'redraw', title: t('重画本章'), row })
								}
							>
								{t('重画本章')}
							</Button>
						)}
						<Button
							size="sm"
							variant="ghost"
							onClick={() =>
								open({
									workId,
									role: 'writer',
									anchorId: chapterId,
									anchorKind: 'chapter',
									page,
									focus,
								})
							}
						>
							{t('讨论本章')}
						</Button>
					</div>
				</>
			)}
		</div>
	)
}
