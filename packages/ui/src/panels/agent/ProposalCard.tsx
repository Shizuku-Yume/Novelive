import type { ChatJob, RewriteProposal } from '@novelive/creator/contract'
import {
	Ban,
	BookOpen,
	Check,
	CircleAlert,
	FilePenLine,
	Image as ImageIcon,
	Languages,
	RefreshCw,
	RotateCcw,
	ScrollText,
	SlidersHorizontal,
	Square,
} from 'lucide-react'
import { memo, useState } from 'react'
import { Button } from '../../components/Button'
import { Chip } from '../../components/Card'
import { Checkbox, ConfirmDialog, Tooltip } from '../../components/Extended'
import { Details, ErrorNotice } from '../../components/Feedback'
import { formatAssetLabel } from '../../format/asset'
import { formatChapterLabel } from '../../format/chapter'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { msg, scoped } from '../../i18n'
import styles from './MessageView.module.css'
import { isPlainObject, readString } from './part-values'
import {
	chapterOrdinalLookup,
	type Proposal,
	type ProposalActions,
} from './proposal-types'
import { ScrollField } from './ScrollField'
import type { Part } from './session'

const t = scoped('agent')

const proposalKinds: Record<Proposal['payload']['kind'], string> = {
	bible: msg('修改设定集'),
	glossary: msg('修改术语表'),
	requirements: msg('修改改编要求'),
	rule: msg('新增规则'),
	rewriteScene: msg('重写场景'),
	redrawImage: msg('重画图片'),
	redoChapter: msg('重做章节'),
	resynthesizeVolume: msg('重新综合'),
}

const proposalIcons = {
	bible: BookOpen,
	glossary: Languages,
	requirements: SlidersHorizontal,
	rule: ScrollText,
	rewriteScene: FilePenLine,
	redrawImage: ImageIcon,
	redoChapter: RotateCcw,
	resynthesizeVolume: RefreshCw,
} as const

/** 工作流任务状态行：已确认的重做/重新综合卡在面板里持续可见进度与结局。 */
function jobStateText(
	job: ChatJob,
	progress: string | undefined,
): { tone?: 'error'; icon: 'check' | 'alert' | 'stop' | 'run'; text: string } {
	if (job.status === 'pending')
		return {
			icon: 'run',
			text: progress ? t('进行中 · {{progress}}', { progress }) : t('进行中'),
		}
	if (job.status === 'done')
		return { icon: 'check', text: job.summary?.trim() || t('已完成') }
	if (job.status === 'failed')
		return {
			tone: 'error',
			icon: 'alert',
			text: job.summary?.trim() || t('工作流失败'),
		}
	if (job.status === 'stopped')
		return { icon: 'stop', text: t('已停止，不再追踪这次工作流的结果') }
	return {
		icon: 'stop',
		text: job.summary?.trim() || t('已取消'),
	}
}

/* ---- 确认卡 ---- */
function patchSummary(proposal: Proposal): { lines: string[]; note: string } {
	const { payload } = proposal
	if (payload.kind === 'bible') {
		const counts = { add: 0, update: 0, delete: 0 }
		const names: string[] = []
		for (const change of payload.changes) {
			if (
				change.op === 'add' ||
				change.op === 'update' ||
				change.op === 'delete'
			)
				counts[change.op] += 1
			if ('entry' in change && isPlainObject(change.entry)) {
				const name = readString(change.entry, 'name')
				if (name) names.push(name)
			}
		}
		const lines: string[] = []
		if (counts.add) lines.push(t('新增 {{count}} 条', { count: counts.add }))
		if (counts.update)
			lines.push(t('更新 {{count}} 条', { count: counts.update }))
		if (counts.delete)
			lines.push(t('删除 {{count}} 条', { count: counts.delete }))
		return { lines, note: names.slice(0, 3).join(t('、')) }
	}
	if (payload.kind === 'glossary') {
		const names = payload.changes
			.map((entry) =>
				'original' in entry && typeof entry.original === 'string'
					? entry.original
					: '',
			)
			.filter(Boolean)
			.slice(0, 4)
		const lines = payload.changes.length
			? [t('调整 {{count}} 条术语', { count: payload.changes.length })]
			: []
		return { lines, note: names.join(t('、')) }
	}
	return { lines: [], note: '' }
}

/* 章节 id → 「第 N 章 · 标题」；查不到时返回空串，由调用方舍弃该段，绝不渲染原始 id */
function impactChapterLabel(
	chapterId: string,
	actions: ProposalActions,
): string {
	const title = actions.chapterTitles[chapterId]
	const index = chapterOrdinalLookup(actions.chapterOrder, chapterId)
	if (!title && index === undefined) return ''
	return formatChapterLabel({ index, title })
}

export const ProposalCard = memo(
	function ProposalCard({
		proposal,
		savedRewrite,
		actions,
	}: {
		proposal: Proposal
		savedRewrite?: RewriteProposal
		actions: ProposalActions
		/**
		 * 所属消息行依赖的制作章节版本号（AgentPanel 逐行现算）：props 上
		 * 承载它只为参与 memo 比较——版本号变化说明依赖的章节行内容变了，
		 * 卡片据此重渲，经 actions.productionChapter 读到最新进度。
		 * 不重渲期间读取也安全：卡内代码只在渲染时求值进度。
		 */
		productionTick?: number
	}) {
		const [current, setCurrent] = useState(proposal)
		const [stale, setStale] = useState(false)
		const [restriction, setRestriction] = useState('')
		const [rejecting, setRejecting] = useState(false)
		const [reason, setReason] = useState('')
		const [busy, setBusy] = useState(false)
		const [error, setError] = useState<HumanizedError | undefined>()
		const [rewrite, setRewrite] = useState(savedRewrite)
		const [confirming, setConfirming] = useState(false)
		const [selected, setSelected] = useState<string[]>(
			savedRewrite?.hunks.map((hunk) => hunk.id) ?? [],
		)
		const chapters = current.chapterIds
			.map((chapterId) => impactChapterLabel(chapterId, actions))
			.filter(Boolean)
		const decide = async (
			decision: { kind: 'approve' } | { kind: 'reject'; reason?: string },
		) => {
			setBusy(true)
			setError(undefined)
			try {
				const result = await actions.resolve(current, decision)
				setCurrent(result.proposal)
				if (result.status === 'resolved') {
					if (result.rewrite) {
						setRewrite(result.rewrite)
						setSelected(result.rewrite.hunks.map((hunk) => hunk.id))
					}
					if (
						decision.kind === 'approve' &&
						result.proposal.payload.kind === 'redrawImage'
					)
						window.dispatchEvent(
							new CustomEvent('novelive:asset-changed', {
								detail: {
									workId: result.proposal.workId,
									assetId: result.proposal.payload.assetId,
								},
							}),
						)
				}
				setStale(result.status === 'stale')
				setRestriction(result.status === 'restricted' ? result.reason : '')
				setRejecting(false)
			} catch (failure) {
				setError({
					...humanizeError(failure),
					message: t('无法提交，请重试'),
				})
			} finally {
				setBusy(false)
			}
		}
		const { payload } = current
		const job = actions.jobs?.[current.id]
		const workflow =
			payload.kind === 'redoChapter' || payload.kind === 'resynthesizeVolume'
		const chapterProgress =
			job?.status === 'pending' &&
			payload.kind === 'redoChapter' &&
			actions.productionChapter
				? (() => {
						const chapter = actions.productionChapter(payload.chapterId)
						if (!chapter) return undefined
						if (chapter.status === 'producing') {
							const steps: Record<string, string> = {
								write: msg('写剧本'),
								review: msg('审稿'),
								stage: msg('演出'),
								draw: msg('出图'),
							}
							return t('制作中 · {{step}}', {
								step: t(steps[chapter.step] ?? chapter.step),
							})
						}
						if (chapter.status === 'waiting') return t('排队等待中')
						return undefined
					})()
				: undefined
		const jobState = job && workflow ? jobStateText(job, chapterProgress) : null
		const stopJob = async () => {
			if (job?.status !== 'pending') return
			setBusy(true)
			setError(undefined)
			try {
				// redoChapter 的重做已经排进制作队列：先按制作页同款命令停下队列，
				// 再中止面板侧的结果追踪；重新综合没有制作队列入口，仅中止追踪。
				if (payload.kind === 'redoChapter' && actions.stopProduction)
					await actions.stopProduction()
				if (actions.abortJob) await actions.abortJob(current.id)
			} catch (failure) {
				setError({
					...humanizeError(failure),
					message: t('无法停止，请重试'),
				})
			} finally {
				setBusy(false)
			}
		}
		const destructive =
			payload.kind === 'resynthesizeVolume' ||
			payload.kind === 'redrawImage' ||
			(payload.kind === 'redoChapter' && current.chapterIds.length > 1)
		const approve = () => {
			if (destructive) setConfirming(true)
			else void decide({ kind: 'approve' })
		}
		const summary = patchSummary(current)
		const KindIcon = proposalIcons[payload.kind]
		return (
			<section
				className={`glass-panel ${styles.proposal}`}
				aria-label={t('确认卡')}
				data-resolved={current.status === 'rejected' ? 'rejected' : undefined}
			>
				{rewrite && (
					<section className={styles.rewrite} aria-label={t('重写差异')}>
						{rewrite.hunks.map((hunk, index) => (
							<div key={hunk.id} className={styles.rewriteHunk}>
								<Checkbox
									checked={selected.includes(hunk.id)}
									onChange={(checked) =>
										setSelected((ids) =>
											checked
												? [...ids, hunk.id]
												: ids.filter((id) => id !== hunk.id),
										)
									}
									label={
										<span className={styles.rewriteHunkLabel}>
											{t('第 {{index}} 处改动', { index: index + 1 })}
										</span>
									}
								/>
								<del>{hunk.before.join('\n')}</del>
								<ins>{hunk.after.join('\n')}</ins>
							</div>
						))}
						<div className={styles.actions}>
							<Button
								size="sm"
								variant="primary"
								disabled={busy || !selected.length}
								onClick={async () => {
									setBusy(true)
									try {
										await window.novelive.call('editor.applyRewrite', {
											workId: rewrite.workId,
											chapterId: rewrite.chapterId,
											sceneId: rewrite.sceneId,
											expectedRevision: rewrite.expectedRevision,
											proposalId: rewrite.proposalId,
											hunkIds: selected,
										}).promise
										setRewrite(undefined)
									} catch (failure) {
										setError({
											...humanizeError(failure),
											message: t('无法应用差异，请刷新后重试'),
										})
									} finally {
										setBusy(false)
									}
								}}
							>
								{t('应用勾选差异')}
							</Button>
						</div>
					</section>
				)}
				<div className={styles.proposalHead}>
					<KindIcon
						aria-hidden="true"
						size={15}
						strokeWidth={1.8}
						className={styles.proposalKindIcon}
					/>
					<span className={styles.proposalTitle}>{current.prompt}</span>
					<Chip>{t(proposalKinds[payload.kind])}</Chip>
					{current.status === 'approved' ? (
						<Chip active>{t('已确认')}</Chip>
					) : current.status === 'rejected' ? (
						<Chip>{t('已拒绝')}</Chip>
					) : null}
				</div>
				{payload.kind === 'requirements' && (
					<div className={styles.diffLines}>
						{payload.previous ? (
							<span className={styles.diffBefore}>{payload.previous}</span>
						) : null}
						{payload.next ? (
							<span className={styles.diffAfter}>{payload.next}</span>
						) : null}
					</div>
				)}
				{payload.kind === 'rule' && (
					<div className={styles.diffLines}>
						<span className={styles.diffAfter}>{payload.rule}</span>
						<span className={styles.diffNote}>
							{payload.scope === 'chapter'
								? t('仅作用于本章')
								: t('作用于整部作品')}
						</span>
					</div>
				)}
				{(payload.kind === 'bible' || payload.kind === 'glossary') &&
				summary.lines.length ? (
					<div className={styles.diffLines}>
						{summary.lines.map((line) => (
							<span key={line} className={styles.diffAfter}>
								{line}
							</span>
						))}
						{summary.note ? (
							<span className={styles.diffNote}>{summary.note}</span>
						) : null}
					</div>
				) : null}
				{payload.kind === 'redrawImage' && (
					<div className={styles.diffLines}>
						<span className={styles.diffAfter}>
							{formatAssetLabel(payload.assetId, actions.assetInfo)}
						</span>
						{payload.instruction ? (
							<span className={styles.diffNote}>{payload.instruction}</span>
						) : null}
					</div>
				)}
				{payload.kind === 'rewriteScene' && payload.request.instruction ? (
					<div className={styles.diffLines}>
						<span className={styles.diffNote}>
							{payload.request.instruction}
						</span>
					</div>
				) : null}
				{chapters.length ? (
					<p className={styles.impact}>
						{t('影响 {{chapters}}', { chapters: chapters.join(t('、')) })}
					</p>
				) : null}
				{restriction && (
					<div className={styles.restriction}>
						<p className={styles.resolution} data-tone="error" role="status">
							{t('现在无法确认这张卡，请刷新或调整后再试')}
						</p>
						<Details>
							<pre className={styles.code}>{restriction}</pre>
						</Details>
					</div>
				)}
				{stale ? (
					<p className={styles.resolution} role="status">
						{t('内容已经变了，这张卡已过期')}
					</p>
				) : current.status === 'approved' ? (
					<>
						<p className={styles.resolution} role="status">
							<Check aria-hidden="true" size={14} strokeWidth={1.8} />{' '}
							{t('已确认')}
						</p>
						{jobState ? (
							<p
								className={styles.resolution}
								data-tone={jobState.tone}
								role="status"
							>
								{jobState.icon === 'check' ? (
									<Check aria-hidden="true" size={14} strokeWidth={1.8} />
								) : jobState.icon === 'alert' ? (
									<CircleAlert aria-hidden="true" size={14} strokeWidth={1.8} />
								) : jobState.icon === 'stop' ? (
									<Ban aria-hidden="true" size={14} strokeWidth={1.8} />
								) : (
									<RefreshCw
										aria-hidden="true"
										size={14}
										strokeWidth={1.8}
										className="ink-shimmer"
									/>
								)}{' '}
								{jobState.text}
								{job?.status === 'pending' && actions.abortJob ? (
									// 停止的实际范围按工作流种类如实告知（AG-2 不许含糊）：
									// 重做章节会停下整部作品在制作队列里的全部排队章节；
									// 重新综合没有制作侧取消入口，停止只是不再追踪结果，
									// 已经开始的综合仍会在后台跑完。
									<Tooltip
										text={
											payload.kind === 'redoChapter'
												? t(
														'停止这部作品所有排队中的章节制作，并不再追踪这次重做的结果',
													)
												: t(
														'不再追踪这次综合的结果；已经开始的综合会在后台继续完成',
													)
										}
									>
										<Button
											size="sm"
											variant="ghost"
											icon={Square}
											disabled={busy}
											onClick={() => void stopJob()}
										>
											{t('停止')}
										</Button>
									</Tooltip>
								) : null}
							</p>
						) : null}
					</>
				) : current.status === 'rejected' ? (
					<p className={styles.resolution} role="status">
						<Ban aria-hidden="true" size={14} strokeWidth={1.8} /> {t('已拒绝')}
						{current.feedback
							? t('：{{feedback}}', { feedback: current.feedback })
							: ''}
					</p>
				) : rejecting ? (
					<div className={styles.rejectBox}>
						<ScrollField
							aria-label={t('拒绝理由')}
							placeholder={t('理由（可不填），Novelive Agent 会据此调整')}
							rows={2}
							value={reason}
							onChange={(event) => setReason(event.target.value)}
						/>
						<div className={styles.actions}>
							<Button
								size="sm"
								variant="ghost"
								onClick={() => setRejecting(false)}
							>
								{t('取消')}
							</Button>
							<Button
								size="sm"
								variant="danger"
								disabled={busy}
								onClick={() =>
									void decide({
										kind: 'reject',
										...(reason.trim() ? { reason: reason.trim() } : {}),
									})
								}
							>
								{t('确认拒绝')}
							</Button>
						</div>
					</div>
				) : (
					<div className={styles.actions}>
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={() => setRejecting(true)}
						>
							{t('拒绝')}
						</Button>
						<Button
							size="sm"
							variant="primary"
							disabled={busy || Boolean(restriction)}
							onClick={approve}
						>
							{t('确认')}
						</Button>
					</div>
				)}
				{error && (
					<ErrorNotice className={styles.proposalErrorNotice} error={error} />
				)}
				<ConfirmDialog
					open={confirming}
					title={t(proposalKinds[payload.kind])}
					message={
						payload.kind === 'redrawImage'
							? t('会重新画这张图，现有的画面会被替换。')
							: payload.kind === 'resynthesizeVolume'
								? t(
										'会重新综合这一卷，已有的综合结果会被覆盖，待处理的设定候选也会失效。',
									)
								: t('会重做 {{count}} 章已生成的内容。', {
										count: current.chapterIds.length,
									})
					}
					confirmLabel={t('确认')}
					cancelLabel={t('取消')}
					danger
					busy={busy}
					onConfirm={() => {
						setConfirming(false)
						void decide({ kind: 'approve' })
					}}
					onCancel={() => setConfirming(false)}
				/>
			</section>
		)
	},
	(prev, next) =>
		prev.proposal === next.proposal &&
		prev.savedRewrite === next.savedRewrite &&
		prev.actions === next.actions &&
		prev.productionTick === next.productionTick,
)

/* ---- 批量确认卡：一回合多项提议合成一张，逐条同意/拒绝 ---- */
export const BatchProposalCard = memo(
	function BatchProposalCard({
		parts,
		actions,
		productionTick,
	}: {
		parts: Extract<Part, { type: 'proposal' }>[]
		actions: ProposalActions
		/** 透传给组内每张确认卡：参与 memo 比较的制作章节版本号。 */
		productionTick?: number
	}) {
		const pending = parts.filter(
			(part) => part.proposal.status === 'pending',
		).length
		return (
			<section className={styles.batch} aria-label={t('批量确认卡')}>
				<div className={styles.batchHead}>
					<span className={styles.batchTitle}>
						{pending
							? t('{{count}} 项提议待确认', { count: pending })
							: t('{{count}} 项提议', { count: parts.length })}
					</span>
				</div>
				{parts.map((part) => (
					<ProposalCard
						key={part.proposal.id}
						proposal={part.proposal}
						savedRewrite={part.rewrite}
						actions={actions}
						productionTick={productionTick}
					/>
				))}
			</section>
		)
	},
	(prev, next) =>
		prev.parts.length === next.parts.length &&
		prev.parts.every((part, index) => part === next.parts[index]) &&
		prev.actions === next.actions &&
		prev.productionTick === next.productionTick,
)
