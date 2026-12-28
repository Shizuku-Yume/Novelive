import type { SessionEntryDto } from '@novelive/creator/contract'
import {
	BookOpen,
	Brain,
	ChevronRight,
	PenLine,
	RefreshCw,
	Wrench,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { formatLanguage } from '../../format/language'
import { Button, Collapse, CREW_ROLE_META, ZoomTile } from '../../kit'
import s from './Activity.module.css'
import { activityRow, activityTitle } from './activity-copy'
import { imageUrl } from './api'
import { useSessions } from './host'
import { compactChapterLabel } from './presentation'

type Result = NonNullable<SessionEntryDto['activity']>
type Card = NonNullable<SessionEntryDto['card']>
type Row = Result['rows'][number]
export type ActivityPart = {
	id: string
	title: string
	live?: boolean
} & (
	| { kind: 'thinking'; summary?: string }
	| {
			kind: Result['kind'] | 'tool'
			layout: Result['layout']
			outcome?: Result['outcome']
			publication?: Result['publication']
			rows: Row[]
			extra?: ReactNode
	  }
)

export function cardActivity(id: string, card: Card): ActivityPart {
	return {
		id,
		title: card.title,
		kind: card.kind === 'sync_notice' ? 'sync' : 'tool',
		layout: 'fields',
		rows: [
			...(card.summary !== card.title ? [{ label: card.summary }] : []),
			...(card.fields ?? []),
		],
	}
}

/** 成员之间的进展和审稿退回：收成一行，点开看全文。 */
export function syncActivity(
	{ entryId, isError, syncKind, syncTitle, syncSummary }: SessionEntryDto,
	fallback: string,
): ActivityPart | undefined {
	if (
		isError ||
		!syncSummary ||
		/^同步更新$/u.test(syncSummary.trim()) ||
		(syncKind !== 'crew_sync_report' && syncKind !== 'review_return_to_writer')
	)
		return
	return {
		id: entryId,
		kind: 'sync',
		layout: 'fields',
		title: syncTitle || fallback,
		rows: syncSummary
			.split('\n')
			.filter((line) => line.trim())
			.map((label) => ({ label })),
	}
}

const icons = {
	read: BookOpen,
	write: PenLine,
	sync: RefreshCw,
	thinking: Brain,
	tool: Wrench,
}

function Disclosure({
	open,
	toggle,
	children,
}: {
	open: boolean
	toggle: () => void
	children: ReactNode
}) {
	return (
		<Button
			variant="unstyled"
			aria-expanded={open}
			onClick={toggle}
			className={s.line}
		>
			<ChevronRight
				size={14}
				strokeWidth={1.8}
				aria-hidden="true"
				className={s.arrow}
			/>
			{children}
		</Button>
	)
}

function Fold({
	title,
	expandedTitle,
	children,
}: {
	title: string
	expandedTitle?: string
	children: () => ReactNode
}) {
	const [open, setOpen] = useState(false)
	return (
		<>
			<Disclosure open={open} toggle={() => setOpen(!open)}>
				{open && expandedTitle ? expandedTitle : title}
			</Disclosure>
			<Collapse open={open}>{open && children()}</Collapse>
		</>
	)
}

function Excerpt({ text }: { text: string }) {
	const { t } = useTranslation('sessions')
	const [open, setOpen] = useState(false)
	const start = text.match(/^.{0,72}/u)?.[0] ?? ''
	const long = start.length < text.length
	return (
		<div className={s.value} data-long={long}>
			{long && !open ? `${start}…` : text}
			{long && (
				<Disclosure open={open} toggle={() => setOpen(!open)}>
					{open ? t('收起') : t('展开全文')}
				</Disclosure>
			)}
		</div>
	)
}

function Results({
	workId,
	layout,
	rows,
}: {
	workId: string
	layout: Result['layout']
	rows: Row[]
}) {
	const { t } = useTranslation('sessions')
	const { SourceLink } = useSessions()
	const gates = {
		manual: t('手动确认'),
		auto: t('自动'),
		disabled: t('已停用'),
	}
	function render(
		{ label, value, language, step, cachePath, citation }: Row,
		position: number,
	) {
		if (step)
			return (
				<div key={step.index} className={s.step}>
					<span className={s.index}>{step.index}</span>
					<span className={s.label}>{label}</span>
					<span className={s.meta}>
						{CREW_ROLE_META[step.role].label} · {gates[step.gate]}
					</span>
				</div>
			)
		return (
			<div
				key={position}
				className={s.result}
				data-image={cachePath ? true : undefined}
				data-reference={citation ? true : undefined}
			>
				{cachePath && (
					<ZoomTile
						variant="thumb"
						fit="contain"
						alt={label}
						src={imageUrl(cachePath)}
					/>
				)}
				<div className={s.copy}>
					<div className={s.label}>
						{label}
						{citation && (
							<SourceLink
								workId={workId}
								label={t('查看原文')}
								citation={citation}
							/>
						)}
					</div>
					{value && (
						<Excerpt
							text={language ? `${formatLanguage(language)} · ${value}` : value}
						/>
					)}
				</div>
			</div>
		)
	}

	function content() {
		if (layout === 'steps') {
			const first = rows.findIndex((row) => row.step)
			if (first < 0) return rows.map(render)
			const steps = rows.filter((row) => row.step)
			const manual = steps.filter((row) => row.step?.gate === 'manual')
			const settings = rows.slice(first + steps.length)
			return (
				<>
					{rows.slice(0, first).map(render)}
					<div className={s.summary}>
						<span>{t('手动确认 {{count}} 项', { count: manual.length })}</span>
						{manual.map((row) => row.label).join(' · ')}
					</div>
					<Fold title={t('全部 {{count}} 步', { count: steps.length })}>
						{() => steps.map(render)}
					</Fold>
					{settings.length > 0 && (
						<Fold title={t('更多设置')}>{() => settings.map(render)}</Fold>
					)}
				</>
			)
		}

		function item(row: Row, index: number) {
			if (layout === 'outline' && index > 0 && row.value)
				return (
					<Fold key={index} title={row.label}>
						{() => <div className={s.chapter}>{row.value}</div>}
					</Fold>
				)
			return render(row, index)
		}

		// 大纲首项是概述，后面依序显示章标题及可选的卷摘要。
		const limit = 4
		return (
			<>
				{rows.slice(0, limit).map(item)}
				{rows.length > limit && (
					<Fold
						title={t('查看其余 {{count}} 项', { count: rows.length - limit })}
						expandedTitle={t('收起')}
					>
						{() =>
							rows.slice(limit).map((row, index) => item(row, index + limit))
						}
					</Fold>
				)}
			</>
		)
	}
	return (
		<div className={s.results} data-layout={layout}>
			{content()}
		</div>
	)
}

function Operation({
	workId,
	part,
	open,
	toggle,
}: {
	workId: string
	part: ActivityPart
	open: boolean
	toggle: () => void
}) {
	const { t } = useTranslation('sessions')
	const Icon = icons[part.kind]
	const title = compactChapterLabel(
		display(part.kind === 'thinking' ? part.title : activityTitle(part)),
	)
	let body: ReactNode
	let empty = false
	if (part.kind === 'thinking') {
		if (part.summary) body = <div className={s.thought}>{part.summary}</div>
	} else {
		const rows = part.rows
			.map((row, index) => {
				const localized = activityRow(row, part.outcome, index)
				return {
					...localized,
					label: compactChapterLabel(display(localized.label)),
					value: display(localized.value),
				}
			})
			.filter(
				(row) =>
					row.label || row.value || row.citation || row.cachePath || row.step,
			)
		if (rows.length || part.extra) {
			body = (
				<>
					<Results workId={workId} layout={part.layout} rows={rows} />
					{part.extra}
				</>
			)
		} else if (part.kind === 'read') {
			empty = true
		}
	}
	const heading = (
		<>
			<Icon className={s.icon} size={14} strokeWidth={1.8} aria-hidden="true" />
			<span className={s.caption}>
				<span className={part.live ? 'ink-shimmer' : s.name}>{title}</span>
				{empty && <span className={s.empty}>{t('没有匹配结果')}</span>}
			</span>
		</>
	)
	return (
		<div data-kind={part.kind}>
			{body ? (
				<>
					<Disclosure open={open} toggle={toggle}>
						{heading}
					</Disclosure>
					<Collapse open={open}>
						{open && <div className={s.detail}>{body}</div>}
					</Collapse>
				</>
			) : (
				<div className={s.line}>{heading}</div>
			)}
		</div>
	)
}

export function Activity({
	workId,
	parts,
}: {
	workId: string
	parts: ActivityPart[]
}) {
	const { t } = useTranslation('sessions')
	const [open, setOpen] = useState(false)
	const [expanded, setExpanded] = useState(() => new Set<string>())
	const single = parts.length === 1
	const operation = (part: ActivityPart) => {
		const shown = expanded.has(part.id)
		return (
			<Operation
				key={part.id}
				workId={workId}
				part={part}
				open={shown}
				toggle={() => {
					const next = new Set(expanded)
					if (shown) next.delete(part.id)
					else next.add(part.id)
					setExpanded(next)
					// 单条变成多条时，保留用户已展开的结果。
					if (single) setOpen(!shown)
				}}
			/>
		)
	}
	const counts = new Map<ActivityPart['kind'], number>()
	for (const { kind, live } of parts)
		if (!live) counts.set(kind, (counts.get(kind) ?? 0) + 1)
	const labels = {
		thinking: t('思考'),
		read: t('查阅'),
		write: t('写入'),
		sync: t('同步'),
		tool: t('工具'),
	}
	const last = parts[parts.length - 1]
	const CurrentIcon = icons[last.kind]
	return (
		<div
			className={s.activity}
			data-testid="session-activity"
			data-kind={single ? last.kind : 'group'}
		>
			{single ? (
				operation(last)
			) : (
				<>
					<Disclosure open={open} toggle={() => setOpen(!open)}>
						<span className={s.overview}>
							{Array.from(counts, ([kind, count]) => {
								const Icon = icons[kind]
								return (
									<span className={s.count} key={kind}>
										<Icon
											className={s.icon}
											size={14}
											strokeWidth={1.8}
											aria-hidden="true"
										/>
										{labels[kind]} <b>{count}</b>
									</span>
								)
							})}
							{!open && last.live && (
								<span className={s.count}>
									<CurrentIcon
										className={s.icon}
										size={14}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
									<span className="ink-shimmer">{display(last.title)}</span>
								</span>
							)}
						</span>
					</Disclosure>
					<Collapse open={open}>
						{open && <div className={s.rail}>{parts.map(operation)}</div>}
					</Collapse>
				</>
			)}
		</div>
	)
}
