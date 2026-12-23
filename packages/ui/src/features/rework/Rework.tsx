import type { CommandOutput } from '@novelive/creator/contract'
import { Brush, ChevronDown, ChevronUp } from 'lucide-react'
import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	Chip,
	ErrorNotice,
	KvRow,
	NumberInput,
	Pane,
	SegmentedTabs,
	Skeleton,
	Spinner,
	StatusWord,
	Textarea,
	Tile,
	TileGrid,
	Tooltip,
	WorkbenchPage,
	ZoomTile,
} from '../../kit'
import {
	type PictureData,
	type Target,
	useLabels,
	usePictures,
} from '../assets'
import { CandidateList, useCandidates } from '../candidates'
import type { LibrarySelection } from '../library'
import { References, reviewStyles as s, type Workspace } from '../review'
import { call, thumbnail } from '../studio'
import { Compare } from './Compare'
import layout from './Rework.module.css'

function isCast(kind: Target['kind']) {
	return kind === 'character' || kind === 'expression'
}

type Origin = { assetId?: string; candidateId?: string; reason?: string }
type View = 'chapter' | 'character' | 'location' | 'single'
type Filter = 'all' | 'failed' | 'stale'
export function Rework({
	selectedWork,
	back,
}: {
	selectedWork?: LibrarySelection
	back: () => void
}) {
	const location = useLocation()
	return selectedWork && !selectedWork.imported ? (
		<Page
			key={selectedWork.workId + location.key}
			workId={selectedWork.workId}
			title={selectedWork.title}
			back={back}
		/>
	) : (
		<Navigate to="/" replace />
	)
}
function Page(props: Workspace) {
	const { workId } = props
	const { t } = useTranslation('rework')
	const { data, error, refresh } = usePictures(workId)
	if (!data || error)
		return (
			<WorkbenchPage title={t('重画')} onBack={props.back}>
				<Pane>
					{error ? (
						<Button onClick={refresh}>{t('读取失败，重试')}</Button>
					) : (
						<Skeleton />
					)}
				</Pane>
			</WorkbenchPage>
		)
	return <Choose {...props} data={data} refresh={refresh} />
}
function Choose({
	workId,
	title,
	back,
	data,
	refresh,
}: Workspace & { data: PictureData; refresh: () => void }) {
	const { t } = useTranslation('rework')
	const { label, uses } = useLabels(data)
	const { run, busy } = useJob()
	const origin = useLocation().state as Origin | null
	const [view, tab] = useState<View>(origin?.assetId ? 'single' : 'chapter')
	const [filter, show] = useState<Filter>('all')
	const [selected, set] = useState(
		new Set(origin?.assetId ? [origin.assetId] : []),
	)
	const [expanded, expand] = useState<string>()
	const [reason, edit] = useState(origin?.reason ?? '')
	const [candidateId, pick] = useState(origin?.candidateId)
	const [count, number] = useState<number | undefined>(1)
	const [references, attach] = useState<string[]>([])
	const storageKey = 'redraw:' + workId
	const [batchId, remember] = useState(() => sessionStorage.getItem(storageKey))
	const [compare, open] = useState(false)
	const [preview, explain] = useState<CommandOutput<'crew.rework.preview'>>()
	const chosen = data.targets.filter((x) => selected.has(x.targetId))
	const single = chosen.length === 1 ? chosen[0] : undefined
	const {
		rows: sources,
		error: candidateError,
		isLoading: candidatesLoading,
		refresh: refreshCandidates,
	} = useCandidates(workId, single?.targetId)
	const matching = data.targets.filter((x) => filter === 'all' || x[filter])
	const grouped = (id: string, label: string, rows: Target[]) => ({
		id,
		label,
		rows,
	})
	const groups = (
		view === 'chapter'
			? data.shape.chapters.map((c) =>
					grouped(
						c.chapterId,
						c.title,
						matching.filter((x) =>
							x.uses.some((u) => u.chapterId === c.chapterId),
						),
					),
				)
			: view === 'location'
				? data.book.bible.location.map((x) =>
						grouped(
							x.id,
							x.name,
							matching.filter((a) => a.locationIds.includes(x.id)),
						),
					)
				: view === 'character'
					? data.book.bible.character.map((x) =>
							grouped(
								x.id,
								x.name,
								matching.filter((a) => a.characterIds.includes(x.id)),
							),
						)
					: matching.map((x) => grouped(x.targetId, label(x.targetId), [x]))
	).filter((x) => x.rows.length)
	function change(rows: Target[], on: boolean) {
		const ids = new Set(selected)
		for (const x of rows)
			if (on) ids.add(x.targetId)
			else ids.delete(x.targetId)
		set(ids)
		pick(undefined)
		attach([])
		explain(undefined)
	}
	function start() {
		void run(async () => {
			const input = {
				workId,
				targets: chosen.map((x) => x.targetId),
				count,
				candidateId,
				reason: reason.trim(),
				actionKind: 'batch_redraw' as const,
				referenceIds: references,
			}
			if (!preview) {
				explain(await call('crew.rework.preview', input))
				return
			}
			const plan = await call('crew.rework.propose', {
				...input,
				previewRef: preview.previewRef,
				start: true,
			})
			if (!plan.batchId) throw new Error(t('未建立重画批次'))
			sessionStorage.setItem(storageKey, plan.batchId)
			remember(plan.batchId)
			open(true)
			explain(undefined)
		})
	}
	const path = (id: string) =>
		data.book.assets.find((a) => a.assetId === id)?.cachePath
	function tile(id: string, name: string, rows: Target[]) {
		const cover =
			view === 'chapter'
				? (rows.find(
						(r) =>
							r.kind === 'location' || r.kind === 'cg' || r.kind === 'variant',
					) ?? rows[0])
				: rows[0]
		const image = path(cover.targetId)
		const num = rows.filter((r) => selected.has(r.targetId)).length
		const all = num === rows.length
		const detail = view === 'single' ? uses(rows[0]) : []
		return (
			<div className={s.list}>
				<Tile
					testId="redraw-tile"
					variant="redraw"
					fit={isCast(cover.kind) ? 'contain' : 'cover'}
					src={image && thumbnail(image)}
					caption={<strong>{name}</strong>}
					selected={all}
					ariaLabel={name}
					onClick={() => change(rows, !all)}
				/>
				{view === 'single' ? (
					<>
						<span className={s.muted}>{detail.join(' · ')}</span>
						{rows[0].failed ? (
							<StatusWord tone="danger">{t('出错')}</StatusWord>
						) : (
							rows[0].stale && (
								<StatusWord tone="warning">{t('过期')}</StatusWord>
							)
						)}
					</>
				) : (
					<Button
						variant="ghost"
						className={layout.expandRow}
						aria-expanded={expanded === id}
						onClick={() => expand(expanded === id ? undefined : id)}
					>
						<span>
							{t('{{n}} / {{count}} 张', { n: num, count: rows.length })}
						</span>
						{expanded === id ? (
							<ChevronUp size={14} strokeWidth={1.8} aria-hidden="true" />
						) : (
							<ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
						)}
					</Button>
				)}
			</div>
		)
	}
	const rows = preview?.frozenTargets ?? chosen
	const touchedChapters = data.shape.chapters
		.filter((c) =>
			rows.some((r) => r.uses.some((u) => u.chapterId === c.chapterId)),
		)
		.map((c) => c.title)
	const touchedCharacters = data.book.bible.character
		.filter((ch) => rows.some((r) => r.characterIds.includes(ch.id)))
		.map((ch) => ch.name)
	const submitDisabled =
		busy ||
		!chosen.length ||
		!reason.trim() ||
		!count ||
		!Number.isInteger(count) ||
		count < 1
	const submitHint = !chosen.length
		? t('请先选择需要重画的图片')
		: !reason.trim()
			? t('请先填写或点选重画原因')
			: ''
	if (compare && batchId)
		return (
			<Compare
				workId={workId}
				title={title}
				data={data}
				batchId={batchId}
				redraw={(assetId, candidateId) => {
					set(new Set([assetId]))
					tab('single')
					pick(candidateId)
					attach([])
					edit('')
					explain(undefined)
					open(false)
					void refreshCandidates()
				}}
				back={() => {
					open(false)
					void refreshCandidates()
					refresh()
				}}
			/>
		)
	return (
		<WorkbenchPage
			testId="redraw"
			onBack={back}
			backLabel={t('返回制作台')}
			title={t('重画')}
			context={title}
			actions={
				<div className={s.lineup}>
					<SegmentedTabs
						value={view}
						items={[
							{ value: 'chapter', label: t('按章节') },
							{ value: 'character', label: t('按角色') },
							{ value: 'location', label: t('按地点') },
							{ value: 'single', label: t('单张') },
						]}
						onChange={(next) => {
							tab(next)
							expand(undefined)
						}}
					/>
					{batchId && (
						<Button onClick={() => open(true)}>{t('重画候选')}</Button>
					)}
					<Tooltip text={submitDisabled ? submitHint : ''}>
						<Button
							variant="primary"
							icon={Brush}
							disabled={submitDisabled}
							onClick={start}
						>
							{preview ? t('开始重画') : t('预览影响')}
						</Button>
					</Tooltip>
				</div>
			}
		>
			<Pane>
				<div className={s.paper}>
					<div className={s.head}>
						<h2>
							{
								{
									chapter: t('按章节'),
									character: t('角色造型与表情'),
									location: t('地点与变体'),
									single: t('全部图片'),
								}[view]
							}
						</h2>
						<SegmentedTabs
							value={filter}
							items={[
								{ value: 'all', label: t('全部') },
								{ value: 'stale', label: t('只看过期') },
								{ value: 'failed', label: t('只看出错') },
							]}
							onChange={show}
						/>
					</div>
					<TileGrid cell="redraw" gap="lg" className={layout.groups}>
						{groups.map(({ id, label: name, rows }) => (
							<Fragment key={id}>
								{tile(id, name, rows)}
								{expanded === id && (
									<section
										className={[s.section, layout.expanded].join(' ')}
										ref={(section) =>
											section?.scrollIntoView({ block: 'nearest' })
										}
									>
										<h3>{name}</h3>
										<TileGrid cell="redraw" gap="lg">
											{rows.map((x) => {
												const src = path(x.targetId)
												return (
													<Tile
														variant="redraw"
														fit={isCast(x.kind) ? 'contain' : 'cover'}
														ariaLabel={label(x.targetId)}
														key={x.targetId}
														src={src && thumbnail(src)}
														caption={label(x.targetId)}
														selected={selected.has(x.targetId)}
														onClick={() =>
															change([x], !selected.has(x.targetId))
														}
													/>
												)
											})}
										</TileGrid>
									</section>
								)}
							</Fragment>
						))}
					</TileGrid>
					{!groups.length && (
						<span className={s.muted}>
							{t('没有符合条件的图，请切换筛选或查看单张。')}
						</span>
					)}
					{rows.length > 0 && (
						<div className={s.section} data-testid="selected-pictures">
							<h3>{t('已选图片')}</h3>
							<div className={layout.selectedGrid}>
								{rows.map((row) => {
									const src = path(row.targetId)
									return (
										<div key={row.targetId} className={layout.selectedItem}>
											<ZoomTile
												variant={isCast(row.kind) ? 'cover' : 'thumb'}
												fit={isCast(row.kind) ? 'contain' : 'cover'}
												src={src ? thumbnail(src) : undefined}
												alt={label(row.targetId)}
											/>
											<span className={s.choiceMeta}>
												<strong className={s.choiceTitle}>
													{label(row.targetId)}
												</strong>
												<span className={s.choiceSub}>
													{uses(row).join(' · ') || t('尚未引用')}
												</span>
											</span>
											<Button
												variant="ghost"
												onClick={() => change([row], false)}
											>
												{t('移除')}
											</Button>
										</div>
									)
								})}
							</div>
						</div>
					)}
				</div>
			</Pane>
			<Pane
				width={300}
				viewportTestId="redraw-options"
				className={layout.scopePane}
			>
				<div className={s.stack}>
					<div className={s.head}>
						<h2>{t('将重画 {{count}} 张', { count: rows.length })}</h2>
						<Button
							variant="ghost"
							disabled={!rows.length}
							onClick={() => change(chosen, false)}
						>
							{t('清空')}
						</Button>
					</div>
					{rows.length === 0 && (
						<span className={s.muted}>{t('请先选择需要重画的图片')}</span>
					)}
					{rows.length > 0 && (
						<div className={s.kvGroup}>
							{touchedChapters.length > 0 && (
								<KvRow label={t('涉及章节')} align="start">
									{touchedChapters.join(' · ')}
								</KvRow>
							)}
							{touchedCharacters.length > 0 && (
								<KvRow label={t('相关角色')} align="start">
									{touchedCharacters.join(' · ')}
								</KvRow>
							)}
						</div>
					)}
					{preview ? (
						<div className={s.stack} data-testid="redraw-preview">
							<strong>
								{t('生成 {{count}} 张候选', { count: preview.usageRef.images })}
							</strong>
							<span>{preview.reason}</span>
							<Button onClick={() => explain(undefined)}>
								{t('返回修改')}
							</Button>
						</div>
					) : (
						<>
							<KvRow label={t('每张候选数')}>
								<NumberInput
									min={1}
									ariaLabel={t('每张候选数')}
									value={count}
									onChange={number}
								/>
							</KvRow>
							<div className={[s.head, layout.reasonHead].join(' ')}>
								<h3>{t('重画原因')}</h3>
								{!reason.trim() && (
									<span className={s.muted}>{t('请填写或点选')}</span>
								)}
							</div>
							<div className={s.lineup}>
								{[
									t('画风不符'),
									t('造型不一致'),
									t('构图不合适'),
									t('光影不自然'),
								].map((x) => (
									<Chip
										key={x}
										active={reason.trim() === x}
										aria-pressed={reason.trim() === x}
										onClick={() => edit(x)}
									>
										{x}
									</Chip>
								))}
							</div>
							<Textarea
								rows={3}
								value={reason}
								placeholder={t('告诉画师哪里需要调整…')}
								aria-label={t('重画原因')}
								onChange={edit}
							/>
							{single && (
								<References
									key={single.targetId}
									workId={workId}
									assetId={single.targetId}
									revision={single.inputRef.assetRevision}
									onUpload={(id) => attach((old) => [...old, id])}
								/>
							)}
							{candidateError && (
								<ErrorNotice
									error={{ message: humanizeError(candidateError).message }}
								/>
							)}
							{single && candidatesLoading && <Spinner />}
							{sources.length > 0 && (
								<>
									<h3>{t('基于候选修改')}</h3>
									{single && (
										<CandidateList
											workId={workId}
											assetId={single.targetId}
											rows={sources}
											selectedId={candidateId}
											tileTestId="redraw-source"
											stripAspect={isCast(single.kind) ? 'cast' : 'scene'}
											onPick={(id) => {
												pick(id === candidateId ? undefined : id)
												explain(undefined)
											}}
											afterWrite={() => {
												refreshCandidates()
												refresh()
											}}
										/>
									)}
								</>
							)}
						</>
					)}
				</div>
			</Pane>
		</WorkbenchPage>
	)
}
