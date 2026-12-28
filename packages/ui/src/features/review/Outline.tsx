import type {
	CommandOutput,
	OutlineSelection,
	OutlineSnapshot,
} from '@novelive/creator/contract'
import {
	ArrowDown,
	ArrowUp,
	Book,
	BookCopy,
	BookOpen,
	Check,
	ChevronDown,
	ChevronUp,
	Columns2,
	FileText,
	ListChecks,
	Pencil,
	RotateCcw,
	Sparkles,
	Trash2,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { chapterPrefix } from '../../format/chapter'
import {
	Button,
	Card,
	ChapterNav,
	Collapse,
	ConfirmDialog,
	IconButton,
	KvRow,
	Pane,
	ReadingColumn,
	TextInput,
	WorkbenchPage,
} from '../../kit'
import { useSessions } from '../sessions'
import { call } from '../studio'
import { type ReviewProps, resolve, useReviewDraft } from './api'
import { IllustrationGrid } from './Illustrations'
import { Impact, type ImpactChoice } from './Impact'
import { ProposalLink, ReturnForRevision } from './ProposalLink'
import s from './Review.module.css'
import { previewVolumes } from './volumes'

type Chapter = OutlineSnapshot['chapters'][number]
type Change = NonNullable<OutlineSelection['changes']>[number]
type Paragraph = CommandOutput<'bibleAssets.sourcePage'>['items'][number]
type Edit = 'chapter' | 'volume' | 'split' | 'splitVolume'
function ordered(shape: OutlineSnapshot, draft: OutlineSelection) {
	const chapters = shape.chapters.map((x) => ({ ...x }))
	for (const rename of draft.renames ?? []) {
		const chapter = chapters.find((x) => x.chapterId === rename.id)
		if (chapter && rename.kind === 'chapter') chapter.title = rename.title
	}
	for (const change of draft.participation ?? []) {
		for (const c of chapters) {
			if (
				'volumeId' in change
					? change.volumeId === c.volumeId
					: 'chapterIds' in change
						? change.chapterIds.includes(c.chapterId)
						: change.chapterId === c.chapterId
			)
				c.participatesInAdaptation = change.participatesInAdaptation
		}
	}
	for (const move of draft.moves ?? []) {
		if (move.kind !== 'chapter') continue
		const i = chapters.findIndex((x) => x.chapterId === move.id)
		if (i < 0) continue
		const [row] = chapters.splice(i, 1)
		chapters.splice(
			move.afterId
				? chapters.findIndex((x) => x.chapterId === move.afterId) + 1
				: 0,
			0,
			row,
		)
	}
	return chapters
}
export function Outline({
	workId,
	title,
	back,
	data,
	refresh,
	imported,
}: ReviewProps & { imported: boolean }) {
	const { t } = useTranslation('review')
	const { open } = useSessions()
	const { shape, revisit, item } = data
	const ref = item?.decisionRef
	const base: OutlineSelection = { baseRevisions: shape.baseRevisions }
	const draft = useReviewDraft(
		{
			workId,
			ownerId: 'outline',
			kind: 'review',
			baseRevision:
				shape.baseRevisions.find((x) => x.workId === workId)?.outlineRevision ??
				1,
			partId: item?.partId,
		},
		{ outline: base },
		item?.itemId,
	)
	const [active, select] = useState<string>()
	const [selected, check] = useState(new Set<string>())
	const [bulk, toggle] = useState(false)
	const [moreActions, showMoreActions] = useState(false)
	const [volumes, expand] = useState(false)
	const [source, read] = useState(false)
	const [edit, begin] = useState<Edit>()
	const [name, rename] = useState('')
	const [split, point] = useState<Paragraph>()
	const [discard, ask] = useState(false)
	const [impactChoice, setImpactChoice] = useState<ImpactChoice>('finish_old')
	const [paragraphs, show] = useState<Paragraph[]>([])
	const [cursor, more] = useState<string | null>(null)
	const outline = draft.content?.outline ?? shape.draft ?? base
	const chapters = ordered(shape, outline)
	const chapter =
		chapters.find((c) => c.chapterId === active) ??
		chapters.find((c) => c.participatesInAdaptation) ??
		chapters[0]
	const chapterId = chapter?.chapterId
	const { fail } = draft
	useEffect(() => {
		if (!chapterId || imported) return
		let live = true
		show([])
		more(null)
		void call('bibleAssets.sourcePage', { workId, chapterId, limit: 50 }).then(
			(page) => {
				if (live) {
					show(page.items)
					more(page.nextCursor)
				}
			},
			fail,
		)
		return () => {
			live = false
		}
	}, [workId, chapterId, imported, fail])
	const grouped = previewVolumes(shape.volumes, chapters, outline)
		.map((v) => ({
			...v,
			title:
				outline.renames?.find((r) => r.kind === 'volume' && r.id === v.volumeId)
					?.title ?? v.title,
			chapters: chapters.filter((c) => c.volumeId === v.volumeId),
		}))
		.filter((v) => v.chapters.length)
	const index = grouped.findIndex((x) => x.volumeId === chapter?.volumeId)
	const volume = grouped[index]
	const nextVolume = grouped[index + 1]
	const position =
		volume?.chapters.findIndex((x) => x.chapterId === chapterId) ?? 0
	const next = volume?.chapters[position + 1]
	const change = (update: Partial<OutlineSelection>) =>
		draft.change({ outline: { ...outline, ...update } })
	const structure = (c: Change) =>
		change({ changes: [...(outline.changes ?? []), c] })
	function submit() {
		if (!ref) return
		void draft.run(async () => {
			await draft.flush()
			await resolve(ref, outline)
			back()
		})
	}
	function openEditor(kind: Edit, label = '', before?: Paragraph) {
		rename(label)
		begin(kind)
		point(before)
	}
	function save() {
		if (!edit || !name.trim()) return
		const title = name.trim()
		if (edit === 'splitVolume')
			structure({
				kind: edit,
				workId,
				volumeId: crypto.randomUUID(),
				chapterId,
				title,
			})
		else if (edit === 'split') {
			if (!split) return
			structure({
				workId,
				kind: edit,
				chapterId,
				title,
				before: split.citation,
				newChapterId: crypto.randomUUID(),
			})
		} else {
			const id = edit === 'chapter' ? chapterId : volume.volumeId
			change({
				renames: [
					...(outline.renames ?? []).filter(
						(x) => x.id !== id || x.kind !== edit,
					),
					{ workId, id, kind: edit, title },
				],
			})
		}
		begin(undefined)
	}
	function move(delta: number) {
		const i = chapters.indexOf(chapter)
		const afterId = chapters[delta < 0 ? i - 2 : i + 1]?.chapterId ?? null
		change({
			moves: [
				...(outline.moves ?? []),
				{ workId, kind: 'chapter', id: chapterId, afterId },
			],
		})
	}
	function pick(rows: Chapter[], include: boolean) {
		check((old) => {
			const set = new Set(old)
			for (const c of rows)
				if (include) set.add(c.chapterId)
				else set.delete(c.chapterId)
			return set
		})
	}
	function participate(value: boolean, whole = false) {
		const span = whole
			? { volumeId: volume.volumeId }
			: { chapterIds: bulk ? [...selected] : [chapterId] }
		change({
			participation: [
				...(outline.participation ?? []),
				{ workId, ...span, participatesInAdaptation: value },
			],
		})
	}
	const remove = (all: boolean) =>
		structure(
			all
				? { kind: 'excludeVolume', workId, volumeId: volume.volumeId }
				: {
						kind: 'exclude',
						workId,
						chapterIds: bulk ? [...selected] : [chapterId],
					},
		)
	const actions: Record<Change['kind'], string> = {
		split: t('拆分'),
		merge: t('与下章合并'),
		splitVolume: t('从本章拆卷'),
		mergeVolumes: t('与下卷合并'),
		moveBoundary: t('将卷界移到本章'),
		exclude: t('删除章节'),
		excludeVolume: t('删除本卷'),
		restoreOriginal: t('恢复原始划分'),
	}
	const editable = !!draft.content && !draft.busy && (revisit || !!ref)
	const single = chapters.length === 1
	const bulkButton = (
		<Button
			variant="ghost"
			icon={ListChecks}
			disabled={!editable}
			onClick={() => {
				toggle(!bulk)
				check(new Set())
			}}
		>
			{bulk ? t('取消批量') : t('批量选择')}
		</Button>
	)
	const suggestButton = (
		<Button
			variant="ghost"
			icon={Sparkles}
			onClick={() =>
				open({
					workId,
					role: 'archivist',
					item,
					sessionId: item?.sessionId,
					decisionRef: ref,
					focus: {
						kind: 'chapter',
						id: chapterId,
						chapterId,
						label: chapter.title,
					},
				})
			}
		>
			{t('整理建议')}
		</Button>
	)
	const sourceButton = (
		<Button
			variant={single ? 'secondary' : 'ghost'}
			icon={BookOpen}
			onClick={() => read(!source)}
		>
			{source ? t('返回目录') : t('查看原文')}
		</Button>
	)
	const reviewTitle = imported
		? t('回看导入')
		: revisit
			? t('回看目录')
			: t('审阅目录')
	return (
		<WorkbenchPage
			testId="outline"
			title={reviewTitle}
			context={
				imported
					? title
					: t('{{title}} · {{volumes}} 卷 · {{chapters}} 章', {
							title,
							volumes: grouped.length,
							chapters: chapters.length,
						})
			}
			onBack={back}
			backLabel={t('返回制作台')}
			actions={
				!imported &&
				!source && (
					<div className={s.headerActions}>
						{!single && bulkButton}
						{!revisit && ref && (
							<ReturnForRevision decision={ref} draft={draft} back={back} />
						)}
						{revisit ? (
							draft.impact ? (
								<Button
									variant="primary"
									icon={Check}
									disabled={draft.busy || !draft.impact.diff.length}
									onClick={() =>
										void draft.run(async () => {
											await draft.submit(
												false,
												draft.impact?.affectedTasks.length
													? impactChoice
													: undefined,
											)
											back()
										})
									}
								>
									{t('应用修改')}
								</Button>
							) : (
								<Button
									variant="primary"
									icon={Check}
									disabled={!draft.draftId || draft.busy}
									onClick={draft.inspect}
								>
									{t('查看影响')}
								</Button>
							)
						) : ref ? (
							<Button
								variant="primary"
								disabled={draft.busy || !editable}
								icon={Check}
								onClick={submit}
							>
								{t('确认目录')}
							</Button>
						) : (
							<Button
								variant="primary"
								disabled={draft.busy}
								onClick={() =>
									void draft.run(async () => {
										await call('crew.start', { workId, autoStart: true })
										refresh()
									})
								}
							>
								{t('继续核对')}
							</Button>
						)}
					</div>
				)
			}
		>
			<Pane width={280} padding="compact" scroll={false}>
				<div className={s.directory}>
					<ChapterNav
						height="fill"
						testId="directory"
						volumes={grouped.map((v) => ({
							...v,
							chapters: v.chapters.map((c) => ({
								...c,
								excluded: !c.participatesInAdaptation,
								status: !c.participatesInAdaptation
									? t('仅参考')
									: c.published
										? t('已发布')
										: t('{{count}} 段', { count: c.paragraphCount }),
							})),
						}))}
						activeChapterId={chapterId}
						onSelectChapter={(id) => {
							select(id)
							begin(undefined)
						}}
						selectable={bulk}
						selectedChapterIds={selected}
						onToggleSelectChapter={(id, value) =>
							pick(
								chapters.filter((c) => c.chapterId === id),
								value,
							)
						}
						onToggleSelectVolume={(id, value) =>
							pick(
								chapters.filter((c) => c.volumeId === id),
								value,
							)
						}
					/>
				</div>
				{single && !imported && !source && (
					<div className={s.sideActions}>
						<Button
							variant="ghost"
							icon={moreActions ? ChevronUp : ChevronDown}
							aria-expanded={moreActions}
							onClick={() => showMoreActions(!moreActions)}
						>
							{t('更多操作')}
						</Button>
						<Collapse open={moreActions}>
							<div className={s.stack}>
								{suggestButton}
								{bulkButton}
							</div>
						</Collapse>
					</div>
				)}
				{!imported && !source && (ref || draft.draftId) && (
					<div className={s.sideActions}>
						<ProposalLink decision={ref} item={data.item} draft={draft} />
						{draft.draftId && (
							<Button
								variant="ghost"
								icon={RotateCcw}
								onClick={() =>
									void draft.run(async () => {
										await draft.clear()
										refresh()
									})
								}
							>
								{t('放弃修改')}
							</Button>
						)}
						{!revisit && ref && (
							<Button variant="ghost" onClick={() => ask(true)}>
								{t('放弃核对')}
							</Button>
						)}
					</div>
				)}
			</Pane>
			<Pane key={chapterId}>
				<ReadingColumn
					width={820}
					className={imported ? s.paper : s.outlineBody}
				>
					{imported ? (
						<>
							<h2>{t('原文与归属')}</h2>
							<Card>
								<div className={s.head}>
									<div className={s.lineup}>
										<FileText size={16} strokeWidth={1.8} aria-hidden="true" />
										<strong>{title}</strong>
									</div>
									<span className={s.muted}>
										{t('{{chapters}} 章 · {{images}} 张插图', {
											chapters: chapters.length,
											images: data.canvas.illustrations?.length ?? 0,
										})}
									</span>
								</div>
							</Card>
							<div className={s.kvGroup}>
								<KvRow label={t('系列')}>
									{data.work?.project?.seriesTitle || t('独立作品')}
								</KvRow>
								<KvRow label={t('所属卷')}>
									{data.work?.project?.volumeTitle ||
										volume?.title ||
										t('未分卷')}
								</KvRow>
								<KvRow label={t('作品')}>{title}</KvRow>
								{data.work?.project?.directory && (
									<KvRow label={t('工程位置')}>
										<span
											className={s.path}
											title={data.work.project.directory}
										>
											{data.work.project.directory
												.split(/[\\/]/)
												.filter(Boolean)
												.slice(-2)
												.join(' / ')}
										</span>
									</KvRow>
								)}
								<KvRow label={t('当前目录')}>
									{t('{{chapters}} 章 · {{images}} 张插图', {
										chapters: chapters.length,
										images: data.canvas.illustrations?.length ?? 0,
									})}
								</KvRow>
							</div>
							<h3>{t('原书插图')}</h3>
							<IllustrationGrid data={data} />
						</>
					) : (
						chapter && (
							<>
								<div className={s.head}>
									<span className={s.muted}>
										{chapterPrefix.test(chapter.title)
											? volume.title
											: t('第 {{volume}} 卷 · 第 {{chapter}} 章', {
													volume: index + 1,
													chapter: position + 1,
												})}
										{'　'}
										{t('{{count}} 段', { count: chapter.paragraphCount })}
									</span>
									<div className={s.lineup}>
										{single ? sourceButton : suggestButton}
										{!source && (
											<Button
												variant="ghost"
												icon={Book}
												aria-expanded={volumes}
												disabled={!editable}
												onClick={() => expand(!volumes)}
											>
												{t('卷设置')}
											</Button>
										)}
									</div>
								</div>
								{volumes && !source && (
									<Card padding="compact">
										<div className={s.lineup}>
											<Button
												onClick={() => openEditor('volume', volume.title)}
											>
												{t('卷改名')}
											</Button>
											<Button
												disabled={!position}
												onClick={() => openEditor('splitVolume')}
											>
												{actions.splitVolume}
											</Button>
											<Button
												disabled={!nextVolume}
												onClick={() =>
													structure({
														kind: 'mergeVolumes',
														workId,
														volumeId: volume.volumeId,
														nextVolumeId: nextVolume.volumeId,
													})
												}
											>
												{actions.mergeVolumes}
											</Button>
											<Button
												disabled={!position || (!index && !nextVolume)}
												onClick={() =>
													structure({
														kind: 'moveBoundary',
														workId,
														volumeId: index
															? volume.volumeId
															: nextVolume.volumeId,
														chapterId,
													})
												}
											>
												{actions.moveBoundary}
											</Button>
											<Button
												onClick={() =>
													participate(
														!volume.chapters.some(
															(c) => c.participatesInAdaptation,
														),
														true,
													)
												}
											>
												{volume.chapters.some((c) => c.participatesInAdaptation)
													? t('整卷不参与改编')
													: t('整卷参与改编')}
											</Button>
											{!revisit && (
												<>
													<Button
														variant="ghost"
														icon={Trash2}
														onClick={() => remove(true)}
													>
														{actions.excludeVolume}
													</Button>
													<Button
														onClick={() =>
															draft.change({
																outline: {
																	...base,
																	changes: [
																		{ kind: 'restoreOriginal', workId },
																	],
																},
															})
														}
													>
														{actions.restoreOriginal}
													</Button>
												</>
											)}
										</div>
									</Card>
								)}
								{bulk && !source && (
									<Card>
										<div className={s.stack}>
											<div className={s.head}>
												<strong>
													{t('已选 {{count}} 章', { count: selected.size })}
												</strong>
												<Button
													variant="ghost"
													onClick={() => {
														toggle(false)
														check(new Set())
													}}
												>
													{t('取消')}
												</Button>
											</div>
											<div className={s.lineup}>
												<Button onClick={() => pick(volume.chapters, true)}>
													{t('全选本卷')}
												</Button>
												<Button onClick={() => pick(chapters, true)}>
													{t('选择全部章节')}
												</Button>
												<Button
													disabled={!selected.size}
													onClick={() => participate(true)}
												>
													{t('参与改编')}
												</Button>
												<Button
													disabled={!selected.size}
													onClick={() => participate(false)}
												>
													{t('不参与改编')}
												</Button>
												{!revisit && (
													<Button
														variant="ghost"
														icon={Trash2}
														disabled={!selected.size}
														onClick={() => remove(false)}
													>
														{actions.exclude}
													</Button>
												)}
											</div>
										</div>
									</Card>
								)}
								<div className={s.head}>
									<h2 className={s.flex}>{chapter.title}</h2>
									{editable && !source && (
										<div className={s.actions}>
											<IconButton
												icon={Pencil}
												label={t('改名')}
												onClick={() => openEditor('chapter', chapter.title)}
											/>
											{!revisit && !bulk && (
												<IconButton
													icon={Trash2}
													label={actions.exclude}
													onClick={() => remove(false)}
												/>
											)}
										</div>
									)}
								</div>
								{edit && !source && (
									<div className={s.editRow}>
										<div className={s.flex}>
											<TextInput
												onKeyDown={(event) => {
													if (
														event.key === 'Enter' &&
														!event.nativeEvent.isComposing
													)
														save()
												}}
												aria-label={t('新标题')}
												value={name}
												onChange={rename}
												placeholder={t('新标题')}
											/>
										</div>
										<Button
											disabled={!name.trim() || (edit === 'split' && !split)}
											onClick={save}
										>
											{t('保存')}
										</Button>
										<Button variant="ghost" onClick={() => begin(undefined)}>
											{t('取消')}
										</Button>
									</div>
								)}
								{!source && !bulk && editable && (
									<div className={s.chapterActions}>
										<Button
											onClick={() =>
												participate(!chapter.participatesInAdaptation)
											}
										>
											{chapter.participatesInAdaptation
												? t('不参与改编')
												: t('参与改编')}
										</Button>
										<Button
											icon={Columns2}
											disabled={chapter.paragraphCount < 2}
											onClick={() => openEditor('split')}
										>
											{actions.split}
										</Button>
										{!single && (
											<>
												<Button
													icon={BookCopy}
													disabled={!next}
													onClick={() =>
														structure({
															kind: 'merge',
															workId,
															chapterId,
															nextChapterId: next.chapterId,
														})
													}
												>
													{actions.merge}
												</Button>
												<div className={s.move}>
													<IconButton
														label={t('上移')}
														icon={ArrowUp}
														disabled={position === 0}
														onClick={() => move(-1)}
													/>
													<IconButton
														label={t('下移')}
														icon={ArrowDown}
														disabled={!next}
														onClick={() => move(1)}
													/>
												</div>
											</>
										)}
									</div>
								)}
								{!source &&
									outline.changes?.map((c, i) => (
										<div key={c.kind + String(i)} className={s.head}>
											<span>
												{actions[c.kind]} ·{' '}
												{'title' in c
													? c.title
													: chapters.find(
															(x) =>
																'chapterId' in c && x.chapterId === c.chapterId,
														)?.title}
											</span>
											<Button
												variant="ghost"
												onClick={() =>
													change({
														changes: outline.changes?.filter((a) => a !== c),
													})
												}
											>
												{t('撤销')}
											</Button>
										</div>
									))}
								{draft.impact && !source && (
									<Impact
										draft={draft}
										scope={draft.impact}
										data={data}
										done={back}
										inlineActions={false}
										choice={impactChoice}
										onChoiceChange={setImpactChoice}
									/>
								)}
								{!source && !edit && chapter.summary && (
									<div className={s.stack}>
										<h3>{t('本章剧情')}</h3>
										<p>{chapter.summary}</p>
									</div>
								)}
								<div className={s.stack}>
									<div className={s.head}>
										<h3>
											{source
												? t('原文')
												: edit === 'split'
													? t('选择下一章的起始段落')
													: t('原文对照')}
										</h3>
										{!single && sourceButton}
									</div>
									{paragraphs.map((p, i) => (
										<div
											key={p.paragraphId + String(i)}
											className={s.paragraph}
										>
											<span className={s.ordinal}>{i + 1}</span>
											<p>{p.text}</p>
											{edit === 'split' && i > 0 && !source && (
												<Button
													aria-pressed={p === split}
													onClick={() => point(p)}
												>
													{t('从这里拆分')}
												</Button>
											)}
										</div>
									))}
									{cursor && (
										<Button
											onClick={() =>
												void draft.run(async () => {
													const page = await call('bibleAssets.sourcePage', {
														workId,
														chapterId,
														cursor,
													})
													show([...paragraphs, ...page.items])
													more(page.nextCursor)
												})
											}
										>
											{t('继续阅读')}
										</Button>
									)}
								</div>
							</>
						)
					)}
				</ReadingColumn>
			</Pane>
			<ConfirmDialog
				open={discard}
				title={t('放弃核对')}
				message={t('将放弃本次核对和草稿，原始工程仍会保留。')}
				danger
				busy={draft.busy}
				onConfirm={() =>
					void draft.run(async () => {
						if (ref) {
							await draft.flush()
							await resolve(ref, undefined, 'reject')
							back()
						}
					})
				}
				onCancel={() => ask(false)}
			/>
		</WorkbenchPage>
	)
}
