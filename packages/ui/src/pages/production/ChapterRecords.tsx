import {
	type CommandOutput,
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
type ChapterRunRecord = Pick<
	CommandOutput<'agentTrace.chapterRecords'>['records'][number],
	'status' | 'detail' | 'seq' | 'at'
> & {
	workId: string
	chapterId: string
	/** 出图记录只来自事件流（journal 没有章节归属）；journal 是写/审稿/演出之一。 */
	step: 'write' | 'review' | 'stage' | 'draw'
	errorKind?: IssueKind
	/**
	 * 步骤级运行身份（IPC-09）：写/审稿/演出的 journal 记录与事件记录带
	 * 同一个值（journal workflow_id = run_step.step_id），两路据此对齐成
	 * 同一张卡；出图事件没有 journal 双生，runId 缺省，身份退回事件信封
	 * seq（同一信封的实时投递与缓冲重放同 seq；重启后缓冲蒸发，重放行
	 * 每会话只发一次，不会重复）。
	 */
	runId?: string
}

/** 步骤的时间轴顺序：步骤段内的记录按真实时间排，不分来源。 */
const stepOrder = { write: 0, review: 1, stage: 2, draw: 3 } as const

/** 记录的真实时间（毫秒）：`at` 在事件侧是步骤落定/开始的诚实时刻（重启
 *  重放不受 emission 时间污染），journal 侧是组内结束/开始时间——同源
 *  同时钟；解析失败退回 seq（journal 的 started_at 毫秒）。 */
function recordTime(record: ChapterRunRecord): number {
	const ms = Date.parse(record.at)
	return Number.isNaN(ms) ? record.seq : ms
}

/**
 * 记录身份键（IPC-09 去重/合并的唯一规则）：runId 在场时它就是身份——
 * journal 与实时事件同指一次步骤尝试；不在场（出图事件）退回事件信封
 * seq。journal 记录与事件记录内容互补：事件带 errorKind，journal 带失败
 * 原因 detail——合并时保留双方已有的字段，实时/缓冲事件优先（它更新、
 * 带类型化的 errorKind）。
 */
function mergeRecords(
	base: ChapterRunRecord[],
	incoming: ChapterRunRecord[],
): ChapterRunRecord[] {
	const byKey = new Map<string, ChapterRunRecord>()
	// journal 在前、事件在后：同键时事件覆盖（live 状态比 journal 新，
	// 事件还独有 errorKind）；合并对象保留 journal 独有的 detail。
	for (const record of [...base, ...incoming]) {
		const key =
			record.runId !== undefined
				? `run/${record.runId}`
				: `event/${record.seq}/${record.step}`
		const existing = byKey.get(key)
		byKey.set(
			key,
			existing
				? {
						...existing,
						...record,
						detail: record.detail ?? existing.detail,
						errorKind: record.errorKind ?? existing.errorKind,
					}
				: record,
		)
	}
	// 排序按真实时间轴（两源同时钟的 at/startedAt 毫秒）；同刻先按步骤
	// 序 write→review→stage→draw，再按到来序（journal seq / 事件信封 seq）
	// 稳定落位——步骤段内分组渲染时主键即时间，重试按开始先后排开。
	return [...byKey.values()].sort(
		(a, b) =>
			recordTime(a) - recordTime(b) ||
			stepOrder[a.step] - stepOrder[b.step] ||
			a.seq - b.seq,
	)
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
		function merge(entries: ChapterRunRecord[]) {
			if (!entries.length) return
			setRecords((previous) => mergeRecords(previous, entries))
		}
		const unsubscribe = window.novelive.on('event', (event) => {
			const record = chapterRecord(event, workId, chapterId)
			if (record) merge([record])
		})
		// 两路来源并行加载（IPC-09）：
		// - events.list：创作端内存里的事件缓冲，唯一带 errorKind 与出图记录的
		//   来源，重启后蒸发；gap 语义只对这一路成立。
		// - agentTrace.chapterRecords：project.db 里的 run journal，重启后仍在，
		//   是运行记录抽屉跨越创作端重启的底账。
		const load = window.novelive.call('events.list', {
			scope: 'work',
			scopeId: workId,
			afterSeq: 0,
		})
		const journal = window.novelive.call('agentTrace.chapterRecords', {
			workId,
			chapterId,
		})
		void journal.promise.then(
			({ records: persisted }) => {
				if (!active) return
				merge(persisted.map((record) => ({ ...record, workId, chapterId })))
			},
			() => {
				// journal 读不出来不致命：实时事件流照常工作，只是重启前的记录
				// 缺失——与今天的退化行为一致，不再叠加一条错误横幅。
			},
		)
		void load.promise.then(
			({ events, gap }) => {
				if (!active) return
				merge(
					events.flatMap((envelope) => {
						const record = chapterRecord(envelope, workId, chapterId)
						return record ? [record] : []
					}),
				)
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
			journal.cancel()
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
									<RecordCard
										key={record.runId ?? `event-${record.seq}`}
										record={record}
									/>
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
