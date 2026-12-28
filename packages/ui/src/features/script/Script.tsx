import {
	type CommandInput,
	chapterChangedEvent,
	commandError,
	type DraftContent,
	type ProposedMarkDto,
} from '@novelive/creator/contract'
import type { StageSnapshot } from '@novelive/format/playback'
import type { SentenceRef } from '@novelive/player/contract'
import {
	Check,
	Columns2,
	FileText,
	ListChecks,
	MessageCircle,
	PlayCircle,
	Plus,
	Sparkles,
	Undo2,
} from 'lucide-react'
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import {
	Banner,
	Button,
	ChapterNav,
	EmptyState,
	ErrorNotice,
	IconButton,
	Pane,
	ReadingColumn,
	ScrollArea,
	Skeleton,
	SortableDragHandle,
	SortableList,
	StatusWord,
	useToast,
	WorkbenchPage,
} from '../../kit'
import type { LibrarySelection } from '../library'
import { useSessions } from '../sessions'
import {
	call,
	chapterKey,
	directory,
	type Position,
	resolved,
	type Series,
} from '../source'
import { SideStoryPublish } from '../story'
import { Apply, type Decision, type Review } from './Apply'
import { ConflictView } from './ConflictView'
import { Direction, type DirectionSelection } from './Direction'
import {
	adoptArtDraft,
	applied,
	clear,
	type Document,
	different,
	enqueue,
	flushDraft,
	keyFor,
	prepare,
	read,
	withArt,
	write,
} from './Drafts'
import {
	compile,
	content,
	joinLines,
	type Line,
	type Pending,
	pending,
	plain,
	readScene,
	type Scene,
	type SceneGroup,
	savedSentence,
	sceneCandidates,
	withSource,
} from './document'
import { PendingView } from './PendingImages'
import { Preview, type Replay } from './Preview'
import { Rewrite } from './Rewrite'
import { Rows } from './Rows'
import { SceneAudio } from './SceneAudio'
import { SceneSource } from './SceneSource'
import s from './Script.module.css'

export function Script({
	selectedWork,
	back,
}: {
	selectedWork?: LibrarySelection
	back: () => void
}) {
	const go = useNavigate()
	const fromPlayer = useLocation().state?.fromPlayer
	if (!selectedWork || selectedWork.imported) return <Navigate to="/" replace />
	return (
		<Book
			key={selectedWork.workId}
			workId={selectedWork.workId}
			back={fromPlayer ? () => go(-1) : back}
		/>
	)
}

function Book({ workId, back }: { workId: string; back: () => void }) {
	const { t } = useTranslation('script')
	const target = useLocation().state?.position?.chapterId
	const [series, setSeries] = useState<Series>()
	const [at, choose] = useState<Position>()
	const [error, setError] = useState<string>()
	useEffect(() => {
		let live = true
		call('crew.series', { workId }).then(
			(book) => {
				if (!live) return
				setSeries(book)
				// 不改编的章节没有剧本，不在这里出现。
				const chapters =
					book.volumes
						.flatMap((v) => v.works)
						.find((w) => w.workId === workId)
						?.chapters.filter((c) => c.participatesInAdaptation) ?? []
				const first =
					chapters.find((c) => c.chapterId === target) ??
					chapters.find((c) => c.published) ??
					chapters[0]
				if (first)
					choose((current) =>
						current?.workId === workId && current.chapterId === first.chapterId
							? current
							: { workId, chapterId: first.chapterId },
					)
			},
			(reason) => {
				if (live) setError(humanizeError(reason).message)
			},
		)
		return () => {
			live = false
		}
	}, [workId, target])
	return series && at ? (
		<Chapter
			key={chapterKey(at)}
			setSeries={setSeries}
			at={at}
			choose={choose}
			series={series}
			back={back}
		/>
	) : (
		<WorkbenchPage title={t('剧本')}>
			<Pane>
				{error ? (
					<ErrorNotice error={{ message: error }} />
				) : series ? (
					<EmptyState
						placement="page"
						icon={FileText}
						text={t('还没有章节，请先整理目录。')}
					/>
				) : (
					<Skeleton />
				)}
			</Pane>
		</WorkbenchPage>
	)
}

type Place = {
	setSeries: (series: Series) => void
	at: Position
	choose: (next: Position) => void
	series: Series
	back: () => void
}

type ReadingPosition = { sceneId?: string; scrollTop: number }

function Chapter(props: Place) {
	const { t } = useTranslation('script')
	const { at, series, back, choose } = props
	const [doc, setDoc] = useState<Document>()
	const beforeApply = useRef<Scene[] | undefined>(undefined)
	const [version, refresh] = useState(0)
	const [error, setError] = useState<string>()
	const toast = useToast()
	const [restore, setRestore] = useState<ReadingPosition>()
	const [latestRevision, setLatestRevision] = useState(0)
	const reload = useCallback((position?: ReadingPosition, before?: Scene[]) => {
		beforeApply.current = before
		setRestore(position)
		setError(undefined)
		setDoc(undefined)
		refresh((n) => n + 1)
	}, [])
	useEffect(
		() =>
			window.novelive.on('event', ({ scope, scopeId, event }) => {
				if (
					scope !== 'work' ||
					scopeId !== at.workId ||
					!chapterChangedEvent.check(event)
				)
					return
				const { workId, chapterId, chapterRevision } = event.payload
				if (
					workId === at.workId &&
					chapterId === at.chapterId &&
					chapterRevision !== undefined
				)
					setLatestRevision((revision) => Math.max(revision, chapterRevision))
			}),
		[at],
	)
	useEffect(() => {
		let live = true
		let editorId: string | undefined
		const close = (id: string) =>
			void call('editor.close', { ...at, editorId: id }).catch((reason) =>
				toast(humanizeError(reason).message),
			)
		const timer = setTimeout(
			() => {
				void read(at, beforeApply.current).then(
					(result) => {
						editorId = result.editor.editorId
						if (!live) return close(editorId)
						beforeApply.current = undefined
						setDoc(result)
					},
					(reason) => {
						if (live) setError(humanizeError(reason).message)
					},
				)
			},
			version ? 1 : 0,
		)
		return () => {
			clearTimeout(timer)
			live = false
			if (editorId) close(editorId)
		}
	}, [at, toast, version])
	if (doc)
		return (
			<Page
				key={doc.editor.editorId}
				{...props}
				doc={doc}
				reload={reload}
				restore={restore}
				latestRevision={latestRevision}
			/>
		)
	return (
		<WorkbenchPage title={t('剧本')}>
			<Nav series={series} at={at} choose={choose} />
			<Pane>
				{error ? (
					<div className={s.stack}>
						<ErrorNotice error={{ message: error }} />
						<div className={s.tools}>
							<Button onClick={() => reload()}>{t('重试')}</Button>
							<Button onClick={back}>{t('返回制作台')}</Button>
						</div>
					</div>
				) : (
					<Skeleton />
				)}
			</Pane>
		</WorkbenchPage>
	)
}

function Nav({
	at,
	choose,
	series,
	scenes,
	active,
	jump,
	reorder,
	add,
	busy,
	collapseBelow,
}: {
	at: Position
	choose: Place['choose']
	series: Series
	scenes?: Scene[]
	active?: Scene
	jump?: (s: Scene) => void
	reorder?: (scenes: Scene[]) => void
	add?: () => void
	busy?: boolean
	collapseBelow?: 1440 | 1600
}) {
	const { t } = useTranslation('script')
	const volumes = directory(series)
		.map((v) => ({
			...v,
			chapters: v.chapters
				.filter((ch) => ch.participatesInAdaptation)
				.map((ch) => ({
					...ch,
					status: ch.published ? t('已发布') : t('等待'),
					statusTone: ch.published
						? ('success' as const)
						: ('neutral' as const),
				})),
		}))
		.filter((v) => v.chapters.length > 0)
	return (
		<Pane
			width={280}
			className={s.directory}
			padding="compact"
			scroll={false}
			collapseBelow={collapseBelow}
		>
			<ChapterNav
				height="fill"
				volumes={volumes}
				activeChapterId={chapterKey(at)}
				onSelectChapter={(id) => {
					const c = volumes
						.flatMap((v) => v.chapters)
						.find((ch) => ch.chapterId === id)
					if (c && id !== chapterKey(at))
						choose({ workId: c.workId, chapterId: c.original })
				}}
				renderDetail={() =>
					!!scenes?.length && (
						<div className={s.nav} inert={busy}>
							<SortableList
								items={scenes}
								getId={(item) => item.sceneId}
								onReorder={(next) => reorder?.(next)}
								renderItem={(scene, { index, handleProps }) => (
									<div className={s.tools} data-current={scene === active}>
										<SortableDragHandle
											{...handleProps}
											label={t('拖动场次')}
										/>
										<Button
											size="sm"
											variant="ghost"
											className={s.navScene}
											onClick={() => jump?.(scene)}
										>
											{t('第 {{n}} 场', { n: index + 1 })} · {scene.title}
										</Button>
									</div>
								)}
							/>
							{active && (
								<Button
									size="sm"
									icon={Plus}
									variant="ghost"
									className={s.navAdd}
									onClick={add}
								>
									{t('新增场次')}
								</Button>
							)}
						</div>
					)
				}
			/>
		</Pane>
	)
}

type Conflict = { revision: number; current: Scene[] }

function Page({
	setSeries,
	at,
	choose,
	series,
	back,
	doc,
	reload,
	restore,
	latestRevision,
}: Place & {
	doc: Document
	reload: (position?: ReadingPosition, before?: Scene[]) => void
	restore?: ReadingPosition
	latestRevision: number
}) {
	const { t } = useTranslation('script')
	const { key, initial, base } = doc
	const [editor, setEditor] = useState(doc.editor)
	const { markSuggestions } = editor.chapter
	const { workId, chapterId } = at
	const { open, active: session } = useSessions()
	const go = useNavigate()
	const toast = useToast()
	const [scenes, setScenes] = useState(initial)
	const [stack, setStack] = useState<Scene[][]>([])
	const [error, setError] = useState<string>()
	const [state, status] = useState<'saving' | 'saved' | 'failed'>('saved')
	const [syncPending, setSyncPending] = useState(doc.syncPending)
	const [uncertainSave, setUncertainSave] = useState<number>()
	const { state: locationState } = useLocation()
	const target = locationState?.position
	const arrival =
		doc.change ?? (target?.chapterId === chapterId ? target : undefined)
	const [sceneId, current] = useState<string>(
		restore?.sceneId ?? arrival?.sceneId ?? initial[0]?.sceneId,
	)
	const [lineId, focus] = useState<string | undefined>(arrival?.sentenceId)
	const [working, wait] = useState(false)
	const [pendingArt, setPendingArt] = useState(doc.pendingMaterialization)
	const busy = working || pendingArt
	const [split, toggle] = useState(false)
	const [preview, setPreview] = useState(
		Boolean(locationState?.preview || locationState?.screening),
	)
	const stageHost = useRef<HTMLDivElement>(null)
	const [proposing, setProposing] = useState(false)
	const [snapshot, setSnapshot] = useState<StageSnapshot>()
	const [replay, setReplay] = useState<Replay>()
	const [selection, select] = useState<
		DirectionSelection & { anchor?: string }
	>()
	const [compareHost, setCompareHost] = useState<HTMLDivElement | null>(null)
	const viewport = useRef<HTMLDivElement>(null)
	const beforeCompare = useRef<number>(undefined)
	const closeCompare = useRef<() => void>(undefined)
	const [comparing, setComparing] = useState(false)
	const onComparing = useCallback((close?: () => void) => {
		if (close && beforeCompare.current === undefined)
			beforeCompare.current = viewport.current?.scrollTop
		closeCompare.current = close
		setComparing(!!close)
	}, [])
	useLayoutEffect(() => {
		if (!viewport.current || beforeCompare.current === undefined) return
		viewport.current.scrollTop = comparing ? 0 : beforeCompare.current
		if (!comparing) beforeCompare.current = undefined
	}, [comparing])
	function play(enabled: boolean) {
		setReplay(undefined)
		select(undefined)
		setSnapshot(undefined)
		setPreview(enabled)
		if (enabled) {
			toggle(false)
			showRewrite(undefined)
		}
	}
	const locate = useCallback(
		(
			sceneId: string,
			fromLineId: string,
			toLineId = fromLineId,
			instruction?: string,
			anchor = fromLineId,
		) => {
			current(sceneId)
			focus(fromLineId)
			setReplay(undefined)
			select({ sceneId, fromLineId, toLineId, instruction, anchor })
		},
		[],
	)
	const [review, showReview] = useState<Review & { before?: Scene[] }>()
	const [conflict, compare] = useState<Conflict>()
	const [rewrite, showRewrite] = useState<Scene>()
	const [initialPick, setInitialPick] = useState<string>()
	const [items, setItems] = useState<Pending[]>([])
	const [list, showList] = useState(false)
	const [groups, setGroups] = useState<SceneGroup[]>([])
	const ticket = useRef(0)
	const saveFailed = useRef(false)
	const adopting = useRef(false)
	const stale = latestRevision > Number(key.baseRevision)
	const liveDraft = useRef<{ scenes: Scene[]; selection: typeof selection }>(
		undefined,
	)
	useLayoutEffect(() => {
		if (preview && !stale) liveDraft.current = { scenes, selection }
		return () => {
			liveDraft.current = undefined
		}
	}, [scenes, selection, preview, stale])
	function checkDraft() {
		if (
			liveDraft.current?.scenes !== scenes ||
			liveDraft.current.selection !== selection
		)
			throw new Error(t('要求、选段或草稿已变化，请重新预览。'))
		if (saveFailed.current) throw new Error(t('暂存失败'))
	}
	async function flush() {
		await flushDraft(at)
		checkDraft()
	}
	async function adoptArt(input: CommandInput<'direction.adoptArt'>) {
		if (busy || adopting.current || stale)
			throw new Error(t('要求、选段或草稿已变化，请重新预览。'))
		adopting.current = true
		wait(true)
		try {
			const result = await adoptArtDraft(at, input, checkDraft)
			const next = result.scenes.map(readScene)
			// 后端已在采用素材的同一次事务里保存草稿。撤销只退剧本，不退素材。
			setStack((old) => [...old, scenes])
			setReplay(undefined)
			setEditor((current) => withArt(current, result.registry))
			setScenes(next)
			setError(undefined)
			setPendingArt(result.pendingMaterialization)
			return {
				scenes: next,
				pendingMaterialization: result.pendingMaterialization,
			}
		} finally {
			adopting.current = false
			wait(false)
		}
	}
	const refs = useRef(new Map<string, HTMLElement>())
	useLayoutEffect(() => {
		if (restore && viewport.current)
			viewport.current.scrollTop = restore.scrollTop
	}, [restore])
	const arriving = useRef(preview || !!restore || !!doc.change)
	useEffect(() => {
		// 预览会自己滚到正放的那一句。
		if (arrival?.sceneId && !arriving.current)
			refs.current.get(arrival.sceneId)?.scrollIntoView({ block: 'start' })
		arriving.current = false
	}, [arrival?.sceneId])
	const active = scenes.find((scene) => scene.sceneId === sceneId) ?? scenes[0]
	const activeSelection =
		selection?.sceneId === active?.sceneId ? selection : undefined
	const dirty = useMemo(() => different(content(base, scenes)), [base, scenes])
	// 保留本地修改的原始基准；应用时由 prepare 合并或对照冲突。
	useLayoutEffect(() => {
		if (
			latestRevision <= Number(key.baseRevision) ||
			dirty ||
			state !== 'saved' ||
			busy ||
			review ||
			conflict ||
			rewrite ||
			list ||
			uncertainSave !== undefined
		)
			return
		if (preview) toast(t('正式稿已变化，已重新载入本章。'))
		reload({
			sceneId: active?.sceneId,
			scrollTop: viewport.current?.scrollTop ?? 0,
		})
	}, [
		latestRevision,
		key.baseRevision,
		dirty,
		state,
		busy,
		review,
		conflict,
		rewrite,
		list,
		uncertainSave,
		active?.sceneId,
		preview,
		toast,
		t,
		reload,
	])
	const fail = useCallback(
		(cause: unknown) => setError(humanizeError(cause).message),
		[],
	)
	useEffect(() => {
		let live = true
		void pending(at).then((rows) => {
			if (live) setItems(rows)
		}, fail)
		return () => {
			live = false
		}
	}, [at, fail])
	function save(next: Scene[]) {
		saveFailed.current = false
		if (selection) {
			const before = scenes.find((s) => s.sceneId === selection.sceneId)?.lines
			const after = next.find((s) => s.sceneId === selection.sceneId)?.lines
			const first =
				before?.findIndex((l) => l.id === selection.fromLineId) ?? -1
			const last = before?.findIndex((l) => l.id === selection.toLineId) ?? -1
			const start = after?.findIndex((l) => l.id === selection.fromLineId) ?? -1
			let intact = first >= 0 && last >= first && start >= 0
			for (let i = first; intact && i <= last; i++) {
				intact = before?.[i].id === after?.[start + i - first]?.id
			}
			if (!intact) {
				select(undefined)
				focus(undefined)
			}
		}
		setReplay(undefined)
		setScenes(next)
		setError(undefined)
		status('saving')
		const n = ++ticket.current
		enqueue(
			at,
			async () => {
				await write(at, key, base, content(base, next))
				if (n === ticket.current) status('saved')
			},
			(reason) => {
				if (n === ticket.current) {
					saveFailed.current = true
					status('failed')
					fail(reason)
					toast(humanizeError(reason).message)
				}
			},
		)
	}
	function retrySync() {
		run(async () => {
			const revision = ticket.current
			if (state === 'failed') save(scenes)
			const result = await call('editor.retrySync', at)
			setSyncPending(false)
			toast(
				result.playable
					? t('修改已应用，播放器已更新。')
					: t('修改已应用，等待可玩内容就绪。'),
			)
			if (state === 'saved' && revision === ticket.current) reload()
		})
	}
	useEffect(() =>
		window.novelive.on('creator.ready', () => {
			if (syncPending) retrySync()
			else if (uncertainSave !== undefined)
				run(async () => {
					await call('editor.retrySync', at)
					setUncertainSave(undefined)
					if (state === 'failed') save(scenes)
					else if (state === 'saved' && ticket.current === uncertainSave)
						reload()
				})
			else if (state === 'failed') save(scenes)
		}),
	)
	function update(next: Scene[]) {
		if (adopting.current) return
		setStack((old) => [...old, scenes])
		save(next)
	}
	function undo() {
		if (adopting.current) return
		const prev = stack.at(-1)
		if (prev) {
			setStack(stack.slice(0, -1))
			save(prev)
		}
	}
	useEffect(() => {
		function keydown(event: KeyboardEvent) {
			if (
				event.isComposing ||
				session ||
				refs.current.get(active?.sceneId)?.closest('[hidden]') ||
				document.querySelector('[role="dialog"], [aria-modal="true"]')
			)
				return
			if (
				event.key === 'Escape' &&
				(conflict || list || rewrite || review || preview || split)
			) {
				event.preventDefault()
				event.stopImmediatePropagation()
				if (adopting.current) return
				if (closeCompare.current) closeCompare.current()
				else if (conflict) compare(undefined)
				else if (list) showList(false)
				else if (rewrite) showRewrite(undefined)
				else if (review) showReview(undefined)
				else if (preview) play(false)
				else toggle(false)
			}
			if (
				!busy &&
				!conflict &&
				!list &&
				!review &&
				(event.ctrlKey || event.metaKey) &&
				!event.altKey &&
				event.key.toLowerCase() === 'z'
			) {
				// 只有台词框使用整章撤销栈，给编剧和导演的要求保留原生撤销与重做。
				const target = event.target
				if (
					target instanceof HTMLElement &&
					(target.isContentEditable ||
						target.matches('input, textarea:not([data-script-body])'))
				)
					return
				event.preventDefault()
				if (!event.shiftKey) undo()
			}
		}
		window.addEventListener('keydown', keydown, true)
		return () => window.removeEventListener('keydown', keydown, true)
	})
	function run(task: () => Promise<void>) {
		if (busy) return
		wait(true)
		setError(undefined)
		void task()
			.catch(fail)
			.finally(() => wait(false))
	}
	// 待选标记也计入章节版本。只刷新正式稿快照，保留草稿基准、台词和撤销栈。
	async function refreshEditor() {
		const snapshot = await call('editor.snapshot', at)
		setEditor({ ...editor, ...snapshot })
	}
	function proposeMark(mark: ProposedMarkDto) {
		run(async () => {
			await call('editor.proposeMarks', { ...at, marks: [mark] })
			await refreshEditor()
		})
	}
	function jump(scene: Scene) {
		select(undefined)
		setReplay(undefined)
		current(scene.sceneId)
		focus(undefined)
		refs.current.get(scene.sceneId)?.scrollIntoView({ block: 'start' })
	}
	function discuss(
		scene: Scene,
		quotes?: DraftContent['citations'],
		action: 'quote' | 'ask' | 'edit' | 'direction' = 'quote',
		stageFrame?: string,
	) {
		const ask = action === 'ask' || action === 'direction'
		open({
			authority:
				action === 'edit'
					? 'selected_lines'
					: action === 'direction'
						? 'read_only'
						: undefined,
			workId,
			role: ask ? 'producer' : 'writer',
			anchorKind: ask ? 'work' : 'chapter',
			anchorId: ask ? workId : chapterId,
			page: { workId, view: 'script', chapterId },
			focus: {
				kind: 'scene',
				id: scene.sceneId,
				sceneId: scene.sceneId,
				chapterId,
				label: scene.title,
			},
			citations: quotes,
			stageFrame,
		})
	}
	async function quote(id: string) {
		const citation = editor.chapter.paragraphs.find(
			(p) => p.id === id,
		)?.citation
		if (!citation) {
			setError(t('原文定位不可用，请重新打开本章。'))
			return
		}
		const result = await resolved(workId, citation)
		discuss(active, [
			{
				label: result.label,
				excerpt: result.highlights.map((h) => h.excerpt).join('\n'),
				citation,
			},
		])
	}
	function ask(
		scene: Scene,
		lines: Line[],
		action: 'quote' | 'ask' | 'edit' | 'direction',
		range?: { from: number; to: number },
		context?: string,
		stageFrame?: string,
	) {
		if (action === 'edit') {
			if (dirty) return toast(t('请先应用当前修改，再按正式稿改写。'))
			if (!lines.every(savedSentence))
				return toast(t('请选择正式稿中的台词、旁白或字幕。'))
		}
		const citations = lines.flatMap((line) => {
			const clean = plain(line.body)
			const startOffset = range?.from ?? 0,
				endOffset = range?.to ?? clean.length
			const excerpt = clean.slice(startOffset, endOffset)
			return excerpt
				? [
						{
							label:
								context && line === lines[0]
									? scene.title + ' · ' + context
									: scene.title,
							excerpt,
							startOffset,
							endOffset,
							target: {
								kind: 'sentence',
								chapterId,
								sceneId: scene.sceneId,
								id: line.id,
								revision: key.baseRevision,
							},
						},
					]
				: []
		})
		if (action === 'quote' && session?.workId === workId)
			open({ ...session, citations })
		else discuss(scene, citations, action, stageFrame)
	}
	async function check() {
		const invalid = scenes.find(
			(scene) =>
				!scene.lines.length ||
				scene.lines.some((l) => l.kind !== 'wait' && !plain(l.body).trim()),
		)
		if (invalid) {
			jump(invalid)
			setError(t('请先补全空白台词，或删除空行。'))
			return
		}
		try {
			compile(editor, scenes)
		} catch (reason) {
			setError(
				t('剧本无法编译，请核对原段、文字标记和演出。') +
					' ' +
					humanizeError(reason).message,
			)
			return
		}
		const result = await prepare(at, doc, scenes)
		if (result.conflict) compare(result.conflict)
		else if (result.review) showReview(result.review)
		else toast(t('没有变化'))
	}
	async function confirm(choice?: Decision) {
		if (!review) return
		const receipt = await call('editor.applyDraft', {
			workId,
			draftId: review.draftId,
			impactRef: review.impact.impactRef,
			choice,
		}).catch(async (error: unknown) => {
			if (!commandError.check(error)) throw error
			if (error.code === 'creator_down' || error.code === 'creator_slow') {
				setUncertainSave(ticket.current)
				showReview(undefined)
				throw error
			}
			if (error.code !== 'stale_revision') throw error
			showReview(undefined)
			await check()
			return undefined
		})
		if (!receipt) return
		if (receipt.syncPending) {
			applied(at)
			showReview(undefined)
			toast(t('剧本已保存，同步到播放器未完成。'))
			reload()
			return
		}
		if (!receipt.writes.length) {
			setError(t('没有变化'))
			return
		}
		applied(at)
		if (receipt.publicationId && published) {
			reload(undefined, review.before ?? base)
		} else {
			toast(t('修改已应用，等待可玩内容就绪。'))
			reload()
		}
	}
	async function adopt(pick: NonNullable<DraftContent['rewrite']>) {
		const { draft } = await call('crew.draft.put', {
			...key,
			partId: pick.itemId,
			content: { rewrite: pick },
		})
		const impact = await call('editor.previewImpact', {
			workId,
			draftId: draft.draftId,
		})
		showRewrite(undefined)
		showReview({ impact, draftId: draft.draftId })
	}
	function start(scene: Scene, pendingId?: string) {
		setInitialPick(pendingId)
		if (dirty) {
			setError(t('请先应用当前修改，再按正式稿改写。'))
			return
		}
		current(scene.sceneId)
		showList(false)
		toggle(false)
		play(false)
		showRewrite(scene)
	}

	if (conflict)
		return (
			<ConflictView
				editor={editor}
				base={base}
				current={conflict.current}
				draft={scenes}
				busy={busy}
				error={error}
				onBack={() => {
					compare(undefined)
					setError(undefined)
				}}
				onUseCurrent={() =>
					run(async () => {
						await clear(at, key)
						reload()
					})
				}
				onRebaseDraft={() =>
					run(async () => {
						const target = keyFor(at, conflict.revision)
						await write(
							at,
							target,
							conflict.current,
							content(conflict.current, scenes),
						)
						if (target.baseRevision !== key.baseRevision)
							await call('crew.draft.discard', key)
						reload()
					})
				}
			/>
		)

	if (list)
		return (
			<PendingView
				at={at}
				editor={editor}
				scenes={scenes}
				groups={groups}
				items={items}
				busy={busy}
				error={error}
				onBack={() => {
					showList(false)
					setError(undefined)
				}}
				onRewrite={start}
				onResolveMark={(suggestionId, decision) =>
					run(async () => {
						await call('editor.resolveMark', {
							...at,
							editorId: editor.editorId,
							expectedRevision: editor.chapter.revision,
							suggestionId,
							decision,
						})
						await refreshEditor()
						showList(false)
					})
				}
				onDone={() => {
					showList(false)
					reload()
				}}
			/>
		)

	const published = series.volumes
		.flatMap((v) => v.works)
		.find((w) => w.workId === workId)
		?.chapters.find((c) => c.chapterId === chapterId)?.published
	if (review)
		return (
			<Apply
				editor={editor}
				scenes={scenes}
				review={review}
				applying={busy}
				error={error}
				confirm={(choice) => run(() => confirm(choice))}
				back={() => {
					showReview(undefined)
					setError(undefined)
				}}
			/>
		)

	const change = !dirty && !syncPending && !proposing && published && doc.change
	const playingScene =
		preview && replay ? snapshot?.position.sceneId : active?.sceneId
	const playingLine = preview
		? replay
			? snapshot?.position.sentenceId
			: activeSelection?.fromLineId
		: change
			? lineId
			: undefined
	// 试玩带着没应用的草稿；退出后回到这一句的预览。
	function playtest() {
		if (!active) return
		try {
			compile(editor, scenes)
		} catch (reason) {
			setError(humanizeError(reason).message)
			return
		}
		const selected = Math.max(
			0,
			active.lines.findIndex((l) => l.id === lineId),
		)
		const visible =
			active.lines.slice(selected).find((l) => l.kind !== 'wait') ??
			active.lines.findLast((l) => l.kind !== 'wait')
		const position =
			replay && snapshot
				? snapshot.position
				: visible && {
						chapterId,
						sceneId: active.sceneId,
						sentenceId: visible.id,
					}
		openPlayer(position, true)
	}
	function openPlayer(
		position: SentenceRef | undefined,
		playtest: true | 'published',
	) {
		go('/script', { replace: true, state: { position, preview: true } })
		go('/player', {
			state: {
				player: { workId, chapterId, position, playtest, from: 'script' },
			},
		})
	}
	const aside = {
		editor,
		scenes,
		scene: active,
		split,
		toggle: () => {
			if (!split) showRewrite(undefined)
			toggle(!split)
		},
		selectScene: (nextId: string) => current(nextId),
		update,
		rewrite: start,
		quote: (id: string) => run(() => quote(id)),
	}

	return (
		<WorkbenchPage
			title={t('剧本')}
			context={editor.chapter.title}
			onBack={locationState?.fromPlayer && !busy ? back : undefined}
			testId="script"
			className={
				session && !split && !rewrite
					? preview
						? s.discussingPreview
						: s.discussing
					: undefined
			}
			actions={
				<div className={s.actions} inert={busy}>
					<Button
						size="sm"
						variant={preview ? 'secondary' : 'ghost'}
						icon={PlayCircle}
						disabled={!active}
						aria-pressed={preview}
						onClick={() => play(!preview)}
					>
						{t('预览编辑')}
					</Button>
					<Button
						size="sm"
						variant={split ? 'secondary' : 'ghost'}
						icon={Columns2}
						disabled={!active}
						onClick={() => {
							if (!split) {
								showRewrite(undefined)
								play(false)
							}
							toggle(!split)
						}}
					>
						{t('原文对照')}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						icon={ListChecks}
						onClick={() =>
							run(async () => {
								setItems(await pending(at))
								setGroups(await sceneCandidates(at))
								showList(true)
							})
						}
					>
						{t('待选结果')}
						{items.length + markSuggestions.length
							? ` · ${items.length + markSuggestions.length}`
							: ''}
					</Button>
					<StatusWord tone={state === 'failed' ? 'danger' : 'neutral'}>
						{state === 'failed'
							? t('暂存失败')
							: state === 'saving'
								? t('暂存中')
								: t('已暂存')}
					</StatusWord>
					<IconButton
						icon={Undo2}
						size="sm"
						disabled={!stack.length || busy}
						label={t('撤销')}
						onClick={undo}
					/>
					{!published && (
						<SideStoryPublish
							workId={workId}
							chapterId={chapterId}
							disabled={dirty || busy}
							onPublished={() =>
								run(async () => {
									setSeries(await call('crew.series', { workId }))
									reload()
								})
							}
						/>
					)}
					<Button
						size="sm"
						icon={Check}
						variant={rewrite || preview ? 'secondary' : 'primary'}
						disabled={!dirty || proposing || state === 'saving'}
						loading={working}
						onClick={() => run(check)}
					>
						{t('应用修改')}
					</Button>
				</div>
			}
		>
			<Nav
				at={at}
				choose={(next) => !busy && choose(next)}
				series={series}
				active={active}
				scenes={scenes}
				busy={busy}
				jump={jump}
				collapseBelow={preview || split || rewrite ? 1600 : undefined}
				reorder={(next) =>
					update(
						next.map((item, index) =>
							withSource(item, scenes[index].sourceIds),
						),
					)
				}
				add={() => {
					showRewrite(undefined)
					play(false)
					toggle(true)
					if (active.sourceIds.length < 2)
						setError(t('本场只有一段，请先调整相邻场次的分界。'))
				}}
			/>
			<Pane scroll={false} padding="none">
				{pendingArt && (
					<Banner className={s.applied} kind="warning">
						{t(
							'演出已放进草稿，但部分文件未写入。请检查磁盘空间和写入权限，重启 Novelive 后再编辑。',
						)}
					</Banner>
				)}
				<div className={s.workspace} inert={busy}>
					{change && (
						<Banner
							className={s.applied}
							kind="success"
							action={
								<Button
									size="sm"
									icon={PlayCircle}
									disabled={busy}
									onClick={() =>
										openPlayer({ chapterId, ...change }, 'published')
									}
								>
									{t('从改动处重看')}
								</Button>
							}
						>
							{t('修改已应用，播放器已更新。')}
						</Banner>
					)}
					{preview && active && (
						<Preview
							editor={editor}
							scenes={scenes}
							sceneId={active.sceneId}
							lineId={lineId}
							host={stageHost}
							paused={busy || !!session}
							replay={replay}
							onPlay={(next) => {
								if (!next && !selection && !proposing && snapshot) {
									current(snapshot.position.sceneId)
									focus(snapshot.position.sentenceId)
								}
								setReplay(next)
							}}
							onSnapshot={setSnapshot}
							onPick={(target) => {
								const id =
									activeSelection?.fromLineId ?? snapshot?.position.sentenceId
								if (snapshot?.position.sceneId !== active.sceneId) return
								if (id)
									select({
										sceneId: active.sceneId,
										fromLineId: id,
										toLineId: activeSelection?.toLineId ?? id,
										anchor: activeSelection?.anchor,
										target,
									})
							}}
							playtest={published && !proposing ? playtest : undefined}
							close={() => play(false)}
						/>
					)}
					<ScrollArea
						className={s.workspaceBody}
						viewportClassName={s.editor}
						viewportRef={viewport}
						viewportTestId="script-viewport"
					>
						{!active && (
							<EmptyState
								placement="page"
								icon={FileText}
								text={t('本章还没有剧本。请先在制作台完成编剧。')}
								actions={<Button onClick={back}>{t('返回制作台')}</Button>}
							/>
						)}
						<div ref={setCompareHost} hidden={!comparing} />
						<ReadingColumn width={820}>
							{syncPending && (
								<Button onClick={retrySync} disabled={busy}>
									{t('重试播放器同步')}
								</Button>
							)}
							{error && (
								<div className={s.notice}>
									<ErrorNotice error={{ message: error }} />
								</div>
							)}
							<div
								className={s.chapter}
								data-inline-scenes={split || !!rewrite}
								data-comparing={comparing || undefined}
							>
								{scenes.map((scene, index) => (
									<section
										key={scene.sceneId}
										className={s.block}
										ref={(el) => {
											if (el) refs.current.set(scene.sceneId, el)
											else refs.current.delete(scene.sceneId)
										}}
										data-testid="scene"
									>
										<header className={s.sceneHeader}>
											<h2 className={s.title}>
												{t('第 {{n}} 场', { n: index + 1 })} · {scene.title}
											</h2>
											<SceneAudio
												scene={scene}
												editor={editor}
												onChange={(changed) => {
													current(scene.sceneId)
													update(
														scenes.map((item) =>
															item === scene ? changed : item,
														),
													)
												}}
											/>
											<Button
												icon={Sparkles}
												variant="ghost"
												onClick={() => start(scene)}
											>
												{t('改写本场')}
											</Button>
											<Button
												icon={MessageCircle}
												variant="ghost"
												onClick={() => discuss(scene)}
											>
												{t('讨论这一场')}
											</Button>
										</header>
										{!preview && (
											<SceneSource {...aside} scene={scene} compact />
										)}
										<Rows
											compact={Boolean(session)}
											proposing={proposing}
											// 同章新提案会替换旧提案，先在待选结果中处理已有标记。
											proposeMark={
												markSuggestions.length ? undefined : proposeMark
											}
											editor={editor}
											scene={scene}
											scenes={scenes}
											direction={
												preview && active === scene
													? activeSelection
													: undefined
											}
											playing={
												playingScene === scene.sceneId ? playingLine : undefined
											}
											direct={
												preview
													? (from, to, anchor) => {
															if (from)
																locate(
																	scene.sceneId,
																	from,
																	to,
																	undefined,
																	anchor,
																)
															else {
																select(undefined)
																setReplay(undefined)
															}
														}
													: undefined
											}
											replay={
												preview
													? (id) => {
															locate(scene.sceneId, id)
															setReplay({
																sceneId: scene.sceneId,
																lineId: id,
																scenes,
															})
														}
													: undefined
											}
											focus={(line) => {
												if (preview && line)
													return locate(scene.sceneId, line.id)
												current(scene.sceneId)
												focus(line?.id)
											}}
											change={(lines) => {
												current(scene.sceneId)
												update(
													scenes.map((item) =>
														item === scene ? { ...item, lines } : item,
													),
												)
											}}
											moveTo={(picked, target) =>
												update(
													scenes.map((item) =>
														item === scene
															? {
																	...item,
																	lines: item.lines.filter(
																		(l) => !picked.includes(l),
																	),
																}
															: item === target
																? {
																		...item,
																		lines: joinLines(item.lines, picked),
																	}
																: item,
													),
												)
											}
											talk={(rows, action, range) =>
												ask(scene, rows, action, range)
											}
										/>
									</section>
								))}
							</div>
						</ReadingColumn>
					</ScrollArea>
				</div>
			</Pane>
			{preview && active ? (
				<Direction
					editor={editor}
					workId={workId}
					scenes={scenes}
					scene={active}
					lineId={activeSelection?.fromLineId}
					compareHost={compareHost}
					onComparing={onComparing}
					adoptArt={adoptArt}
					flush={flush}
					selection={activeSelection}
					undoStack={stack}
					chapterScope={Boolean(locationState?.screening)}
					onProposing={setProposing}
					stageHost={stageHost}
					snapshot={snapshot}
					replay={replay}
					onPlay={setReplay}
					onSelect={locate}
					baseRevision={Number(key.baseRevision)}
					stale={stale}
					busy={busy}
					update={update}
					discuss={(scene, lines, context, frame) =>
						ask(scene, lines, 'direction', undefined, context, frame)
					}
				/>
			) : rewrite ? (
				<Rewrite
					editor={editor}
					scene={rewrite}
					initialPick={initialPick}
					items={items}
					replace={setItems}
					close={() => showRewrite(undefined)}
					adopt={adopt}
				/>
			) : (
				active && <SceneSource {...aside} />
			)}
		</WorkbenchPage>
	)
}
