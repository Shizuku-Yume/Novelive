import {
	type EventEnvelope,
	type IssueKind,
	type ProductionSnapshot,
	productionChapterRecordEvent,
} from '@novelive/creator/contract'
import { CircleCheck, CircleX, Clock, XCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
	Details,
	Drawer,
	EmptyState,
	ErrorNotice,
	LoadingState,
	Spinner,
} from '../../components'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../format/errors'
import { i18n, scoped } from '../../i18n'
import { stepName, steps } from './ChapterState'
import styles from './Production.module.css'

const t = scoped('production')

/** 一条章节运行记录：production.chapterRecord 事件载荷加上事件信封的序号与时间 */
interface ChapterRunRecord {
	workId: string
	chapterId: string
	step: 'write' | 'review' | 'stage' | 'draw'
	status: 'running' | 'done' | 'failed' | 'cancelled'
	errorKind?: IssueKind
	detail?: string
	seq: number
	at: string
}

function chapterRecord(
	envelope: EventEnvelope,
	workId: string,
	chapterId: string,
): ChapterRunRecord | undefined {
	const { event, seq, at } = envelope
	if (
		envelope.scope !== 'work' ||
		envelope.scopeId !== workId ||
		!productionChapterRecordEvent.check(event) ||
		event.payload.workId !== workId ||
		event.payload.chapterId !== chapterId
	)
		return
	return { ...event.payload, seq, at }
}

const recordStatus = {
	running: { tone: 'running', label: () => t('进行中') },
	done: { tone: 'done', label: () => t('完成') },
	failed: { tone: 'failed', label: () => t('失败') },
	cancelled: { tone: 'cancelled', label: () => t('已取消') },
} as const

function StatusMark({ status }: { status: ChapterRunRecord['status'] }) {
	const meta = recordStatus[status]
	return (
		<span className={styles.recordStatus} data-tone={meta.tone}>
			{status === 'running' ? (
				<Spinner size={12} />
			) : status === 'done' ? (
				<CircleCheck aria-hidden="true" size={12} strokeWidth={1.8} />
			) : status === 'failed' ? (
				<CircleX aria-hidden="true" size={12} strokeWidth={1.8} />
			) : (
				<XCircle aria-hidden="true" size={12} strokeWidth={1.8} />
			)}
			<span className={status === 'running' ? 'ink-shimmer' : undefined}>
				{meta.label()}
			</span>
		</span>
	)
}

/** 记录时间跟随 UI 语言，精确到分（不显示秒） */
function formatRecordTime(at: string): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return ''
	return new Intl.DateTimeFormat(i18n.language, {
		dateStyle: 'medium',
		timeStyle: 'short',
	}).format(date)
}

function RecordCard({ record }: { record: ChapterRunRecord }) {
	const issue = record.errorKind
		? humanizeError({ kind: record.errorKind, detail: record.detail })
		: undefined
	const headline = issue
		? `${t(stepName[record.step])} · ${formatErrorText(issue)}`
		: `${t(stepName[record.step])} · ${recordStatus[record.status].label()}`
	const detail = issue?.detail ?? record.detail
	return (
		<li className={`glass-panel ${styles.recordCard}`}>
			<div className={styles.recordCardMain}>
				<span className={styles.recordMessage}>{headline}</span>
				<time className={styles.recordTime} dateTime={record.at}>
					{formatRecordTime(record.at)}
				</time>
			</div>
			{detail ? (
				<div className={styles.recordDetail}>
					<Details>
						<p className={styles.recordDetailText}>{detail}</p>
					</Details>
				</div>
			) : null}
		</li>
	)
}

function Records({ workId, chapterId }: { workId: string; chapterId: string }) {
	const [records, setRecords] = useState<ChapterRunRecord[]>([])
	const [state, setState] = useState<'loading' | 'ready' | 'gap' | 'failed'>(
		'loading',
	)
	const [failure, setFailure] = useState<HumanizedError>()
	useEffect(() => {
		let active = true
		function merge(events: EventEnvelope[]) {
			const entries = events.flatMap((envelope) => {
				const record = chapterRecord(envelope, workId, chapterId)
				return record ? [record] : []
			})
			if (entries.length)
				setRecords((previous) => {
					const bySeq = new Map(
						[...entries, ...previous].map((record) => [record.seq, record]),
					)
					return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
				})
		}
		const unsubscribe = window.novelive.on('event', (event) => merge([event]))
		const load = window.novelive.call('events.list', {
			scope: 'work',
			scopeId: workId,
			afterSeq: 0,
		})
		void load.promise.then(
			({ events, gap }) => {
				if (!active) return
				merge(events)
				setState(gap ? 'gap' : 'ready')
			},
			(cause: unknown) => {
				if (!active) return
				setFailure(humanizeError(cause))
				setState('failed')
			},
		)
		return () => {
			active = false
			unsubscribe()
			load.cancel()
		}
	}, [workId, chapterId])

	const byStep = steps
		.map((step) => ({
			step,
			entries: records.filter((record) => record.step === step),
		}))
		.filter(({ entries }) => entries.length > 0)

	const empty = state !== 'loading' && state !== 'failed' && !records.length
	return (
		<>
			{state === 'loading' && <LoadingState text={t('正在读取运行记录…')} />}
			{state === 'failed' && (
				<ErrorNotice
					message={t('无法读取历史记录，请关闭后重试。')}
					detail={failure?.detail ?? failure?.message}
				/>
			)}
			{state === 'gap' && !empty && (
				<p className={styles.recordNotice} role="status">
					{t('部分较早的运行记录已不可用。')}
				</p>
			)}
			{empty ? (
				<EmptyState
					icon={Clock}
					title={t('尚未开始制作')}
					text={t('排到本章后，写剧本、审稿和演出的运行记录会显示在这里。')}
				/>
			) : null}
			<div className={styles.recordSteps}>
				{byStep.map(({ step, entries }) => {
					const latest = entries[entries.length - 1]
					return (
						<section className={styles.recordStep} key={step}>
							<div className={styles.recordHead}>
								<span className={`glass-panel ${styles.recordIndex}`}>
									{steps.indexOf(step) + 1}
								</span>
								<span className={styles.recordStepName}>
									{t(stepName[step])}
								</span>
								<StatusMark status={latest.status} />
								<span className={styles.recordRule} />
							</div>
							<ol className={styles.recordCards}>
								{entries.map((record) => (
									<RecordCard key={record.seq} record={record} />
								))}
							</ol>
						</section>
					)
				})}
			</div>
		</>
	)
}

/**
 * 一章的制作运行记录抽屉：写 → 审稿 → 演出 → 出图分段，
 * 与 Agent 面板同一套视觉（编号玻璃分节、状态标记、可折叠详情卡），全部只读。
 */
export function ChapterRecords({
	workId,
	chapter,
	title,
	open,
	onClose,
}: {
	workId: string
	chapter: ProductionSnapshot['chapters'][number] | undefined
	title: string
	open: boolean
	onClose: () => void
}) {
	const chapterId = chapter?.chapterId ?? ''
	return (
		<Drawer
			open={open}
			title={t('运行记录 · {{title}}', { title })}
			onClose={onClose}
			width={520}
		>
			<section aria-label={t('章节运行记录')}>
				{open && chapter ? (
					<Records key={chapterId} workId={workId} chapterId={chapterId} />
				) : null}
			</section>
		</Drawer>
	)
}
