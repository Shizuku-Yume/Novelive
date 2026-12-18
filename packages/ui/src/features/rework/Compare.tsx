import type { CommandOutput } from '@novelive/creator/contract'
import { Check, Images } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	CandidateCompare,
	type CandidateCompareItem,
	Details,
	EmptyState,
	ErrorNotice,
	Pane,
	ProgressMeter,
	StatusWord,
	WorkbenchPage,
} from '../../kit'
import { type PictureData, useLabels } from '../assets'
import {
	type Candidate,
	CandidateActions,
	CandidateList,
	candidateLabel,
	candidates,
	labelCandidate,
	refreshAssetCandidates,
} from '../candidates'
import { reviewStyles as s, type Workspace } from '../review'
import { call, onCreatorEvent, thumbnail } from '../studio'
import layout from './Rework.module.css'

type Batch = CommandOutput<'crew.rework.get'>
type Row = Batch['targets'][number]
export function Compare({
	workId,
	title,
	back,
	data,
	batchId,
	redraw,
}: Workspace & {
	data: PictureData
	batchId: string
	redraw: (assetId: string, candidateId: string) => void
}) {
	const { t } = useTranslation('rework')
	const { run, busy } = useJob()
	const { label, uses } = useLabels(data)
	const [snapshot, set] = useState<{
		batch: Batch
		options: Map<string, Candidate[]>
	}>()
	const [selected, select] = useState<Record<string, string>>({})
	const [detail, inspect] = useState<string>()
	const [version, refresh] = useState(0)
	const [error, fail] = useState<unknown>()
	useEffect(() => {
		let live = true
		let seq = version
		const read = async () => {
			const token = ++seq
			const batch = await call('crew.rework.get', { workId, batchId })
			const options = new Map<string, Candidate[]>()
			await Promise.all(
				batch.targets.map(async (row) => {
					if (!row.groupId || !row.candidateIds.length) return
					const list = await candidates(workId, row.targetId, row.groupId)
					options.set(
						row.targetId,
						list.filter((c) => row.candidateIds.includes(c.candidateId)),
					)
				}),
			)
			if (live && seq === token) {
				set({ batch, options })
				fail(undefined)
			}
		}
		const update = () =>
			void read().catch((reason) => {
				if (live) fail(reason)
			})
		const stop = onCreatorEvent(({ event: { type, payload } }) => {
			if (
				type === 'crew.reworkChanged' &&
				payload.workId === workId &&
				payload.batchId === batchId
			)
				update()
		})
		update()
		return () => {
			live = false
			stop()
		}
	}, [workId, batchId, version])
	const batch = snapshot?.batch
	const rows = batch?.targets ?? []
	const errors = rows.filter((x) => x.status === 'failed')
	const running = rows.some((x) =>
		['queued', 'running', 'proposed'].includes(x.status),
	)
	const finished = rows.filter((x) => x.status === 'success').length
	const retry = (failed: Row[]) =>
		void run(async () => {
			await call('crew.rework.retryFailed', {
				workId,
				batchId,
				targetIds: failed
					.filter((x) => x.status === 'failed')
					.map((x) => x.targetId),
			})
			refresh((n) => n + 1)
		})
	// Closing a target removes it from the pending queue, not from its batch history.
	const completed = [...(snapshot?.options ?? [])].filter(([, options]) =>
		options.some((c) => c.decision !== 'pending'),
	)
	const closedIds = new Set(completed.map(([id]) => id))
	const items: CandidateCompareItem[] = rows.flatMap(
		(row): CandidateCompareItem[] => {
			const id = row.targetId
			const target = data.targets.find((x) => x.targetId === id)
			const asset = data.book.assets.find((a) => a.assetId === id)
			const options = snapshot?.options.get(id) ?? []
			if (closedIds.has(id) || (row.status === 'success' && !options.length))
				return []
			const current = asset?.cachePath
			const failed = row.status === 'failed'
			const pending = row.status === 'success'
			const locations = target ? [...target.uses, ...target.sharedUses] : []
			const chapters = new Set(locations.map((use) => use.chapterId))
			const scenes = new Set(
				locations.map((use) => JSON.stringify([use.chapterId, use.sceneId])),
			)
			const summary = [
				options.length ? t('{{count}} 张候选', { count: options.length }) : '',
				chapters.size ? t('{{count}} 章', { count: chapters.size }) : '',
				scenes.size ? t('{{count}} 场', { count: scenes.size }) : '',
			]
				.filter(Boolean)
				.join(' · ')
			return [
				{
					id,
					label: label(id),
					aspect:
						asset?.kind === 'character'
							? 'portrait'
							: asset?.kind === 'expression'
								? 'expression'
								: 'scene',
					meta: summary || undefined,
					detailLabel: t('使用位置'),
					onOpenDetail: () => inspect(id),
					status: failed ? 'failed' : pending ? 'pending' : 'running',
					statusText: failed
						? display(row.errorRef, t('出错'))
						: row.status === 'stopped'
							? t('已中断')
							: row.status === 'stale'
								? t('过期')
								: pending
									? undefined
									: row.status === 'running'
										? t('绘制中')
										: t('排队中'),
					onRetry: failed && !running && !busy ? () => retry([row]) : undefined,
					options: [
						...(current
							? [
									{
										id: 'current',
										label: t('保留当前图'),
										src: thumbnail(current),
										isCurrent: true,
									},
								]
							: []),
						...options.flatMap((c) =>
							c.cachePath
								? [
										{
											id: c.candidateId,
											src: thumbnail(c.cachePath),
											label: [labelCandidate(c), candidateLabel(c)].join(' · '),
										},
									]
								: [],
						),
					],
					selectedOptionId: selected[id],
				},
			]
		},
	)
	const summaryItems = items.map((item) => {
		const current = item.options.find((option) => option.isCurrent)
		const candidate =
			item.options.find(
				(option) => !option.isCurrent && option.id === item.selectedOptionId,
			) ?? item.options.find((option) => !option.isCurrent)
		return {
			...item,
			options: [
				...(current ? [current] : []),
				...(candidate ? [candidate] : []),
			],
		}
	})
	const active = items.find((x) => x.id === detail)
	const source =
		active &&
		snapshot?.options
			.get(active.id)
			?.find((c) => c.candidateId === selected[active.id])
	const keepable = items.filter(
		(x) => x.status === 'pending' && x.options.some((o) => o.id === 'current'),
	)
	const activeUses = active
		? uses(data.targets.find((x) => x.targetId === active.id))
		: []
	const expandedItem: CandidateCompareItem | undefined = active && {
		...active,
		detailLabel: undefined,
		onOpenDetail: undefined,
		footer: (
			<div className={s.stack}>
				{source?.reason && <p>{source.reason}</p>}
				{source && (
					<CandidateActions
						workId={workId}
						assetId={active.id}
						candidate={source}
						afterWrite={async () => {
							select((old) => {
								const next = { ...old }
								if (next[active.id] === source.candidateId)
									delete next[active.id]
								return next
							})
							refresh((n) => n + 1)
							await refreshAssetCandidates(workId, active.id)
						}}
						redraw={(c) => redraw(active.id, c.candidateId)}
					/>
				)}

				<h3>{t('使用位置')}</h3>
				{activeUses.length > 0 ? (
					<div className={layout.usageGrid}>
						{activeUses.map((entry) => (
							<span key={entry} className={s.muted}>
								{entry}
							</span>
						))}
					</div>
				) : (
					<span className={s.muted}>{t('尚未引用')}</span>
				)}
			</div>
		),
	}
	const chosen = items.filter(
		(x) =>
			x.status === 'pending' && x.options.some((o) => o.id === selected[x.id]),
	)
	function apply() {
		void run(async () => {
			for (const item of chosen) {
				const assetId = item.id
				const id = selected[assetId]
				const groupId = rows.find((x) => x.targetId === assetId)?.groupId
				const candidate = snapshot?.options
					.get(assetId)
					?.find((x) => x.candidateId === id)
				if (id === 'current' && groupId)
					await call('bibleAssets.abandonCandidate', {
						workId,
						assetId,
						groupId,
					})
				else if (candidate)
					await call('bibleAssets.adoptCandidate', {
						workId,
						assetId,
						candidateId: id,
						targetRevision: candidate.targetRevision,
					})
				else throw new Error(t('候选已变化，请重新选择'))
				refresh((n) => n + 1)
			}
			select({})
		})
	}
	const heading = t('重画候选')
	return (
		<WorkbenchPage
			title={heading}
			context={
				items.length
					? `${title} · ${t('{{count}} 张图', { count: items.length })}`
					: title
			}
			onBack={active ? () => inspect(undefined) : back}
			backLabel={active ? t('返回') : t('返回重画')}
			testId="comparison"
			actions={
				items.length > 0 && (
					<div className={s.lineup}>
						{active ? (
							<Button variant="primary" onClick={() => inspect(undefined)}>
								{t('返回全部候选')}
							</Button>
						) : (
							<>
								{running && (
									<Button
										disabled={busy}
										onClick={() =>
											void run(async () => {
												await call('crew.rework.stop', { workId, batchId })
												refresh((n) => n + 1)
											})
										}
									>
										{t('停止重画')}
									</Button>
								)}
								{errors.length > 0 && (
									<Button
										disabled={busy || running}
										onClick={() => retry(errors)}
									>
										{t('只重试失败项')}
									</Button>
								)}
								{!running && keepable.length > 0 && (
									<Button
										variant="ghost"
										disabled={busy}
										onClick={() =>
											select((old) => {
												const next = { ...old }
												for (const item of keepable) next[item.id] = 'current'
												return next
											})
										}
									>
										{t('全部保留当前图')}
									</Button>
								)}
								<Button
									icon={Check}
									variant="primary"
									disabled={busy || !chosen.length || running}
									onClick={apply}
								>
									{t('应用选择 · {{count}} 张', { count: chosen.length })}
								</Button>
							</>
						)}
					</div>
				)
			}
		>
			<Pane tone="sunken">
				{!active && !!completed.length && (
					<Details summary={t('已处理', { ns: 'assets' })}>
						<div className={s.stack}>
							{completed.map(([id, options]) => (
								<div key={id} className={s.list}>
									<h3>{label(id)}</h3>
									<CandidateList
										workId={workId}
										assetId={id}
										rows={options}
										afterWrite={async () => {
											refresh((n) => n + 1)
											await refreshAssetCandidates(workId, id)
										}}
										redraw={(c) => redraw(id, c.candidateId)}
									/>
								</div>
							))}
						</div>
					</Details>
				)}
				{error ? (
					<ErrorNotice error={{ message: humanizeError(error).message }} />
				) : !batch ? (
					<ProgressMeter />
				) : !items.length ? (
					<EmptyState
						placement="page"
						icon={Images}
						title={heading}
						text={t('没有待选图片')}
					/>
				) : (
					<div className={s.stack}>
						{running && (
							<ProgressMeter
								active
								size="sm"
								value={finished}
								max={rows.length}
								ariaLabel={heading}
							/>
						)}
						{batch?.status === 'stopped' && (
							<StatusWord tone="warning">{t('已中断')}</StatusWord>
						)}
						<CandidateCompare
							testId="redraw-candidates"
							layout={expandedItem ? 'single' : 'grid'}
							zoomable
							items={expandedItem ? [expandedItem] : summaryItems}
							onSelect={(id, option) =>
								select((old) => ({ ...old, [id]: option }))
							}
						/>
					</div>
				)}
			</Pane>
		</WorkbenchPage>
	)
}
