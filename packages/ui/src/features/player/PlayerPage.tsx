import {
	assetChangedEvent,
	chapterChangedEvent,
	commandError,
	installedProgressKey,
	type MessageFocusDto,
	playerUnboundMessage,
} from '@novelive/creator/contract'
import type { WorkSettings } from '@novelive/format/model'
import { type CompiledScene, compileScript } from '@novelive/format/script'
import { mountPlayerStage } from '@novelive/player'
import {
	corruptProgressMarker,
	type PlaybackMode,
	type SaveSlot,
	type SentenceRef,
	type StageSnapshot,
} from '@novelive/player/contract'
import { PlaybackProgress, slotKey } from '@novelive/player/progress'
import type { PlayerStage } from '@novelive/player/stage'
import {
	BookOpen,
	ChevronLeft,
	CircleAlert,
	Clapperboard,
	FolderOpen,
	FolderSearch,
	Hourglass,
} from 'lucide-react'
import {
	type CSSProperties,
	useCallback,
	useEffect,
	useEffectEvent,
	useMemo,
	useRef,
	useState,
} from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { splitChapterTitle } from '../../format/chapter'
import {
	minimalControlsController,
	musicUrls,
	type PlayerControlsController,
	sentenceKey,
	stageCaptureRect,
} from '../playback'
import { readDraft } from '../script'
import { useSessions } from '../sessions'
import { StoryLink } from '../story'
import { ChapterTitle } from './ChapterTitle'
import { type ControlChapter, PlayerControls } from './controls/PlayerControls'
import {
	containsSentence,
	isWorkFinale,
	restoredChapterMode,
} from './controls/position'
import { useChapterWait } from './controls/useChapterWait'
import { LoadSerializer } from './load-serializer'
import {
	PlayActions,
	type PlaybackProject,
	usePlaytestApproval,
} from './PlayActions'
import { nearby, stageLayers } from './position'
import './player.css'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../format/errors'
import { scoped } from '../../i18n'
import {
	Button,
	ButtonLink,
	EmptyState,
	ErrorNotice,
	NextGlyph,
	Pane,
	StageShell,
	StageSurface,
	useToast,
} from '../../kit'

const t = scoped('player')

function useLibraryWork(
	id: string,
	version: number | undefined,
	active: boolean,
) {
	const [work, setWork] = useState<{ title: string }>()
	const toast = useToast()
	useEffect(() => {
		if (!active) return
		let revision = 0
		async function refresh() {
			const current = ++revision
			setWork(undefined)
			try {
				const match =
					version === undefined
						? (
								await window.novelive.call('library.list', {}).promise
							).works.find((item) => item.workId === id)
						: (await window.novelive.host.installed?.list())?.find(
								(item) => item.workId === id && item.version === version,
							)
				if (current === revision && match) setWork({ title: match.title })
			} catch (error) {
				if (current !== revision) return
				if (
					commandError.check(error) &&
					(error.code === 'cancelled' || error.code === 'creator_down')
				)
					return
				toast(
					`${t('无法读取作品信息，请重试。')} ${formatErrorText(humanizeError(error))}`,
					CircleAlert,
				)
			}
		}
		const off = window.novelive.on('event', ({ event }) => {
			if (
				event.type === 'library.changed' &&
				(!event.payload.workId || event.payload.workId === id)
			)
				void refresh()
		})
		void refresh()
		return () => {
			revision++
			off()
		}
	}, [active, id, version, toast])
	return work
}

// 每次结尾实际出现才核对来源。离开时撤下整个入口，不能沿用菜单或上次的结果。
function FinaleStoryLink({
	workId,
	version,
}: {
	workId: string
	version?: number
}) {
	const work = useLibraryWork(workId, version, true)
	const navigate = useNavigate()
	if (!work) return null
	return (
		<StoryLink
			workId={workId}
			version={version}
			size="md"
			onOpen={() => {
				// 返回时续读主线，不重放最初从目录点选的章节。
				navigate('/player', {
					replace: true,
					state: { player: { workId, version } },
				})
			}}
		/>
	)
}

export function PlayerPage() {
	const place = useLocation().state?.player
	return place?.workId ? (
		<StageShell testId="player">
			<Playback {...place} />
		</StageShell>
	) : (
		<Navigate to="/" replace />
	)
}
function Playback({
	workId: id,
	version,
	chapterId,
	position,
	playtest: trial = false,
	from,
}: {
	workId: string
	version?: number
	chapterId?: string
	position?: SentenceRef
	/** 普通试玩带未应用的草稿；应用后重看只读发布稿，隔离读者存档。 */
	playtest?: boolean | 'published'
	from?: 'script'
}) {
	const requestedTarget = position ?? chapterId
	const playtest = Boolean(trial)
	const publishedOnly = trial === 'published'
	const { active, open, closeWork } = useSessions()
	const producerOpen = active?.workId === id
	const progressId =
		id && version ? installedProgressKey(id, Number(version)) : id
	const progressApi = publishedOnly ? undefined : window.novelive.host.progress
	const navigate = useNavigate()
	const host = useRef<HTMLDivElement>(null)
	const directoryRef = useRef<string>(undefined)
	const compiledChapters = useRef(new Map<string, CompiledScene[]>())
	const chapterOrder = useRef<string[]>([])
	const sentenceOrder = useRef(new Map<string, number>())
	const assetPaths = useRef(new Map<string, string>())
	const assetStatures = useRef(new Map<string, number | undefined>())
	const assetRevisions = useRef(new Map<string, number>())
	const playerStage = useRef<{
		key: string
		stage: Promise<PlayerStage>
	}>(undefined)
	const compare = useCallback(
		(a: SentenceRef, b: SentenceRef) =>
			chapterOrder.current.indexOf(a.chapterId) -
				chapterOrder.current.indexOf(b.chapterId) ||
			(sentenceOrder.current.get(sentenceKey(a)) ?? 0) -
				(sentenceOrder.current.get(sentenceKey(b)) ?? 0),
		[],
	)
	const progress = useRef(new PlaybackProgress(compare))
	const progressReady = useRef<Promise<void> | undefined>(undefined)
	const latest = useRef<StageSnapshot | undefined>(undefined)
	const [, redraw] = useState(0)
	const [control, setControl] = useState<PlayerControlsController>()
	const [chapters, setChapters] = useState<ControlChapter[]>([])
	const [ended, setEnded] = useState(false)
	const [awaitingClick, setAwaitingClick] = useState(false)
	const [loaded, setLoaded] = useState<{
		workId: string
		publicationId?: string | null
		draft: boolean
		restore?: StageSnapshot
		start?: SentenceRef
		chapterId: string
		mode: PlaybackMode
		scenes: CompiledScene[]
		music?: Record<string, string>
		paths: Map<string, string>
		statures: Map<string, number | undefined>
		speakerNames: Record<string, string>
		customMarks: WorkSettings['customMarks']
		accent?: string
	}>()

	const loadedRef = useRef(loaded)
	loadedRef.current = loaded
	const [overlayActive, setOverlayActive] = useState(false)
	const menuWork = useLibraryWork(id, version, overlayActive)

	const [textFinished, setTextFinished] = useState(false)
	const wheelAt = useRef(0)
	const [loadError, setLoadError] = useState<{
		error: HumanizedError
		retry?: () => void
		rebuild?: () => void
	}>()
	// 作品还没有发布任何可玩章节：这是制作进行中的正常状态，不是错误。
	const [unplayable, setUnplayable] = useState<false | 'chapter' | 'work'>(
		false,
	)
	// PLY-1：找不到作品时按真实原因区分两种情形——'unbound' 是这部作品从未
	// 绑定过工程文件夹（该挑一个文件夹打开）；'missing' 是绑定过的文件夹
	// 被移动或重命名（该重新定位）。手动选对目录后提供「记住这个位置」
	// 持久化修复绑定，而不是每次冷启动都重新挑一次文件夹。
	const [notFound, setNotFound] = useState<'unbound' | 'missing'>()
	const [relocating, setRelocating] = useState(false)
	const manualDirectory = useRef<string | undefined>(undefined)
	const transientFailure = useRef<HumanizedError | undefined>(undefined)
	const [loading, setLoading] = useState(false)
	// 章节装载串行化（IPC-12）：每次装载递增 generation 并取消上一次在途的
	// production.playerChapter 调用；快速跳章时被超越的装载在落地前丢弃，
	// 绝不出现乱序覆盖（旧代码只靠 React 状态顺序侥幸正确）。
	const [loadSerializer] = useState(() => new LoadSerializer())
	const loadingRef = useRef(false)

	const toast = useToast()
	const toastError = useCallback(
		(message: string) => toast(message, CircleAlert),
		[toast],
	)
	useEffect(() => {
		void progressId
		progressReady.current = undefined
		progress.current = new PlaybackProgress(compare)
		latest.current = undefined
		directoryRef.current = undefined
		compiledChapters.current.clear()
		chapterOrder.current = []
		sentenceOrder.current.clear()
		assetPaths.current.clear()
		assetRevisions.current.clear()

		setLoaded(undefined)
		setUnplayable(false)
		setNotFound(undefined)
		manualDirectory.current = undefined
		return () => {
			// progressId 切换或离开播放器页面时销毁渲染舞台（WebGL 与纹理缓存）。
			const stale = playerStage.current
			playerStage.current = undefined
			if (stale)
				void stale.stage.then(
					(stage) => stage.destroy(),
					(cause) => toastError(humanizeError(cause).message),
				)
		}
	}, [progressId, compare, toastError])
	const loadProject = useCallback(
		async (
			directory?: string,
			target?: string | SentenceRef,
			mode: PlaybackMode | 'select-chapter' = 'main',
			waitForClick = false,
			restore?: StageSnapshot,
			onValidated?: () => PlaybackMode,
			fromStart = false,
			report: 'block' | 'none' = 'block',
			resolveStart?: (
				scenes: readonly CompiledScene[],
				chapterId: string,
			) => SentenceRef | undefined,
		) => {
			if (!id || !progressId) return
			const chapterId = typeof target === 'string' ? target : target?.chapterId
			// 播放中途的失败（report: 'none'）不弹全屏错误层——播放器仍在运行，
			// 全屏层会永久挡住菜单与舞台；只把人话错误存进 transientFailure，
			// 由调用方以 toast 呈现。初始载入失败（report: 'block'）才用全屏层。
			const fail = (error: HumanizedError, rebuild?: () => void) => {
				transientFailure.current = error
				if (report === 'block')
					setLoadError({
						error,
						rebuild,
						retry: () =>
							void loadProject(
								directory,
								target,
								mode,
								waitForClick,
								restore,
								onValidated,
								fromStart,
								report,
								resolveStart,
							),
					})
			}
			if (report === 'block') {
				setLoadError(undefined)
				setUnplayable(false)
				setNotFound(undefined)
			}
			transientFailure.current = undefined
			setLoading(true)
			// 手动挑过的目录从装载一开始就钉进会话，而不是等成功才记住：
			// begin() 会取消在途装载，被取消的装载永远走不到成功落地的赋值——
			// 「播放已发布章节」紧随被拒绝的深链就是这种序贯，第二次装载若丢回
			// 无目录的默认路径，绑不上书库的作品就只剩 not_found，界面退回
			// 「打开本地工程」空态。
			if (directory) {
				directoryRef.current = directory
				manualDirectory.current = directory
			}
			const effectiveDirectory = directory ?? directoryRef.current
			const generation = loadSerializer.begin()
			loadingRef.current = true
			try {
				progressReady.current ??= (async () => {
					const saved = await progressApi?.load(progressId)
					if (saved) progress.current = new PlaybackProgress(compare, saved)
				})()
				try {
					await progressReady.current
				} catch (error) {
					if (!loadSerializer.isCurrent(generation)) return false
					progressReady.current = undefined
					if (
						error instanceof Error &&
						error.message.endsWith(corruptProgressMarker)
					) {
						if (progressApi?.rebuild) {
							const rebuild = progressApi.rebuild
							const repair = async () => {
								loadingRef.current = true
								setLoading(true)
								try {
									await rebuild(progressId)
								} catch {
									if (loadSerializer.isCurrent(generation))
										fail(
											{ message: t('无法备份并重建存档，原存档未被覆盖。') },
											() => void repair(),
										)
									return
								} finally {
									if (loadSerializer.isCurrent(generation)) {
										loadingRef.current = false
										setLoading(false)
									}
								}
								if (loadSerializer.isCurrent(generation))
									await loadProject(
										directory,
										target,
										mode,
										waitForClick,
										restore,
										onValidated,
										fromStart,
										report,
										resolveStart,
									)
							}
							fail(
								{
									message: t(
										'存档已损坏。重建前会备份原文件，新存档从空白开始。',
									),
								},
								() => void repair(),
							)
						} else {
							fail({
								message: t(
									'存档已损坏。重建前会备份原文件，新存档从空白开始。',
								),
							})
						}
						return false
					}
					throw error
				}
				const resume =
					!fromStart &&
					!restore &&
					(!chapterId ||
						(mode === 'select-chapter' &&
							chapterId === progress.current.data.mainline?.chapterId))
						? progress.current.data.mainline
						: null
				const useInstalled = version !== undefined
				const chapterCall = useInstalled
					? undefined
					: window.novelive.call('production.playerChapter', {
							...(effectiveDirectory ? { directory: effectiveDirectory } : {}),
							...((chapterId ?? resume?.chapterId)
								? { chapterId: chapterId ?? resume?.chapterId }
								: {}),
							workId: id,
						})
				if (chapterCall) loadSerializer.track(chapterCall)
				const installed = window.novelive.host.installed
				type LoadedChapter = NonNullable<
					Awaited<ReturnType<NonNullable<typeof installed>['chapter']>>
				>
				let loadedChapter: LoadedChapter
				if (useInstalled && installed)
					loadedChapter = await installed.chapter(
						id,
						Number(version),
						chapterId ?? resume?.chapterId,
					)
				else if (chapterCall) loadedChapter = await chapterCall.promise
				else throw new Error(t('没有可用的章节来源'))
				if (chapterCall) loadSerializer.finish(chapterCall)
				if (loadedChapter.publication && !loadedChapter.publication.playable)
					throw new Error(t('本章尚未发布'))
				const {
					publication,
					script,
					chapter,
					registry,
					speakers,
					speakerNames,
					customMarks,
					accent,
					chapters,
				} = loadedChapter
				// 被超越的装载（更新的跳章已经开始）在编译前整体丢弃：
				// 编译大章与拷贝素材的开销不为零，落进状态更是乱序。
				if (!loadSerializer.isCurrent(generation)) return false
				let nextId = 0
				const result = compileScript(script, {
					makeId: (bytes) => (++nextId).toString(16).padStart(bytes * 2, '0'),
					previous: compiledChapters.current
						.get(chapter.chapterId)
						?.map(({ scene }) => scene),
					paragraphIds: chapter.paragraphIds,
					sceneIds: chapter.sceneIds,
					assets: registry.entries,
					speakers,
					customMarks: Object.keys(customMarks),
					playback: true,
				})
				const draft =
					trial === true
						? await readDraft({ workId: id, chapterId: chapter.chapterId })
						: undefined
				if (!loadSerializer.isCurrent(generation)) return false
				if (!result.ok) {
					fail?.({
						message: t('这部作品的内容有问题，无法播放。'),
						detail: result.diagnostics
							.filter((item) => item.code.startsWith('E_'))
							.map((item) => item.message)
							.join('\n'),
					})
					return false
				}
				const scenes = draft?.scenes ?? result.scenes
				const entries = [...registry.entries, ...(draft?.entries ?? [])]
				if (!scenes.some((scene) => scene.beats.length)) {
					fail?.({ message: t('本章还没有可播放的剧本') })
					return false
				}
				if (restore && !containsSentence(scenes, restore.position)) {
					fail?.({ message: t('存档中的句子已不存在') })
					return false
				}
				const validatedMode =
					onValidated?.() ??
					(resume
						? 'main'
						: mode === 'select-chapter'
							? progress.current.data.read.some(
									(position) => position.chapterId === chapter.chapterId,
								)
								? 'reread'
								: 'main'
							: mode)
				compiledChapters.current.set(chapter.chapterId, scenes)
				chapterOrder.current = chapters.map((chapter) => chapter.chapterId)
				let rank = 0
				for (const { scene, beats } of scenes)
					for (const beat of beats) {
						if (scene.id && beat.line?.id)
							sentenceOrder.current.set(
								sentenceKey({
									chapterId: chapter.chapterId,
									sceneId: scene.id,
									sentenceId: beat.line.id,
								}),
								rank++,
							)
					}
				setChapters(
					chapters.map((chapter) => ({
						...chapter,
						published:
							chapter.publication?.playable ??
							chapter.playable ??
							chapter.published,
						read: progress.current.data.read.some(
							(position) => position.chapterId === chapter.chapterId,
						),
					})),
				)
				setEnded(false)
				setAwaitingClick(waitForClick)
				if (!publishedOnly)
					localStorage.setItem(
						'novelive.recentWork',
						version ? `package:${id}:${version}` : id,
					)
				const anchor =
					typeof target === 'object' && containsSentence(scenes, target)
						? target
						: resolveStart?.(scenes, chapter.chapterId)
				setLoaded({
					workId: id,
					restore,
					start:
						anchor ??
						(resume && containsSentence(scenes, resume) ? resume : undefined),
					publicationId: publication?.publicationId,
					draft: !!draft,
					music: musicUrls(draft ? draft.music : loadedChapter.music),
					chapterId: chapter.chapterId,
					mode: validatedMode,
					scenes,
					paths: new Map(entries.map((entry) => [entry.id, entry.path])),
					statures: new Map(entries.map((entry) => [entry.id, entry.stature])),
					speakerNames,
					customMarks,
					accent,
				})
				return true
			} catch (cause) {
				// 被更新的跳章超越（或因此被取消）的装载静默退场：
				// 它的错误层与 toast 都会盖住正在进行的更新装载。
				if (!loadSerializer.isCurrent(generation)) return false
				if (
					cause &&
					typeof cause === 'object' &&
					'code' in cause &&
					cause.code === 'cancelled'
				)
					return false
				if (
					report === 'block' &&
					cause &&
					typeof cause === 'object' &&
					'code' in cause &&
					cause.code === 'unpublished'
				) {
					// PLY-2：深链指定章节未发布 ≠ 作品没有可玩章节。
					// 本次装载指定了章节才叫「本章尚未发布」；无指定章节
					// （含从空态回退到首章）才是「还没有可玩章节」。
					setUnplayable(chapterId ? 'chapter' : 'work')
					return false
				}
				const silent =
					!directory &&
					!chapterId &&
					cause &&
					typeof cause === 'object' &&
					'code' in cause &&
					cause.code === 'not_found'
				if (silent) {
					// PLY-1：区分「从未绑定」与「绑定后文件夹丢失」。后端只有在
					// 没有绑定、也没有手动目录时才抛 playerUnboundMessage（跨 IPC
					// 只剩 {code, message}，文案即机器信号，与界面语言无关）；
					// 其余 not_found（目录被移动、工程里没有这部作品）都属于
					// 重新定位，创作者才知道该挑哪个文件夹。
					const detail =
						cause && typeof cause === 'object' && 'message' in cause
							? String(cause.message)
							: ''
					setNotFound(detail === playerUnboundMessage ? 'unbound' : 'missing')
				} else if (!silent)
					// 取消（显式 cancelled 码）上面已经静默退场；走到这里的
					// undefined/未知原因不是取消——按共享 humanize helper 给诚实的
					// 通用文案，原始细节进详情披露（IPC-29）。
					fail?.(humanizeError(cause))
				return false
			} finally {
				if (loadSerializer.isCurrent(generation)) {
					setLoading(false)
					loadingRef.current = false
				}
			}
		},
		[
			id,
			compare,
			progressApi,
			progressId,
			version,
			loadSerializer,
			trial,
			publishedOnly,
		],
	)
	useEffect(() => {
		void loadProject(
			undefined,
			requestedTarget,
			requestedTarget ? 'select-chapter' : 'main',
		)
	}, [loadProject, requestedTarget])
	async function openProject() {
		const directory = await window.novelive.pickFolder()
		if (directory)
			await loadProject(
				directory,
				requestedTarget,
				requestedTarget ? 'select-chapter' : 'main',
			)
	}
	// PLY-1：手动挑对目录后「记住这个位置」——写回书库绑定（library.relocate，
	// 与书库的重新定位同一条命令），下次冷启动直接找到，不再每次重挑。
	// 失败（目录里其实没有这部作品）按类型错误诚实呈现。
	async function relocate() {
		if (!id || !manualDirectory.current || relocating) return
		setRelocating(true)
		try {
			await window.novelive.call('library.relocate', {
				workId: id,
				directory: manualDirectory.current,
			}).promise
			manualDirectory.current = undefined
			toast(t('已记住工程位置，下次直接打开。'), FolderSearch)
			// 播放器路由在 AppShell outlet 之外（main.tsx 直挂 Routes），拿不到
			// 共享书库 store；书库页的失效条目由 store 自己的事件/进入时
			// refetch 覆盖，不需要跨路由手动刷新。
		} catch (error) {
			toastError(
				`${t('无法记住这个位置，请重试。')} ${formatErrorText(humanizeError(error))}`,
			)
		} finally {
			setRelocating(false)
		}
	}
	// 读到章末时目录可能已经更新；不因发布状态变化重启本章。
	const endText = useEffectEvent(() =>
		loaded && isWorkFinale(chapters, loaded, playtest) ? null : '',
	)
	useEffect(() => {
		if (!loaded || loaded.workId !== id || awaitingClick || !host.current)
			return
		const controller = new AbortController()
		progress.current.mode = loaded.mode
		const controls = minimalControlsController(
			host.current,
			loaded.chapterId,
			loaded.scenes,
			loaded.mode,
			progress.current,
			controller.signal,
		)
		setTextFinished(false)
		setControl(controls)
		const unsubscribe = controls.subscribe(() => {
			const frame = controls.frame()
			setEnded(frame.ended)
			setTextFinished(
				frame.ready &&
					host.current?.querySelector<HTMLElement>('.nl-player-text')?.dataset
						.textFinished === 'true',
			)
		})
		const stageFail = (cause: unknown) =>
			setLoadError({
				error: {
					message: t('无法加载舞台素材，请重试。'),
					...(cause !== undefined
						? { detail: humanizeError(cause).detail }
						: {}),
				},
				retry: () =>
					void loadProject(
						undefined,
						loaded.chapterId,
						loaded.mode,
						false,
						loaded.restore,
					),
			})
		let restoring = !!loaded.restore
		assetPaths.current = loaded.paths
		assetStatures.current = loaded.statures
		const surface = host.current
		const key = progressId ?? ''
		// 渲染舞台（DOM＋WebGL＋纹理缓存）每个 progressId 只创建一次；
		// 之后的读档、换章与重看都在同一舞台上重启播放循环。销毁由
		// progressId effect 的 cleanup 统一负责（切换或离开页面时）。
		if (playerStage.current?.key !== key)
			playerStage.current = {
				key,
				stage: mountPlayerStage(surface, {
					resolveAsset: (asset) => {
						const path = assetPaths.current.get(asset)
						if (!path) throw new Error(t('找不到素材'))
						const base = window.novelive.resourceUrl(path)
						const revision = assetRevisions.current.get(asset)
						if (revision === undefined) return base
						return `${base}${base.includes('?') ? '&' : '?'}v=${revision}`
					},
					stature: (asset) => assetStatures.current.get(asset),
				}),
			}
		const entry = playerStage.current
		if (!entry || entry.key !== key) return
		let playback: { stop(): void } | undefined
		void (async () => {
			let stage: PlayerStage
			try {
				stage = await entry.stage
			} catch (error) {
				// 挂载失败（如 WebGL 不可用）清空引用，让重试重新创建。
				if (playerStage.current === entry) playerStage.current = undefined
				throw error
			}
			// 舞台与菜单照常挂载，首帧须在本轮偏好已写入舞台后再显示。
			await controls.settingsApplied
			if (controller.signal.aborted) return
			const started = await stage.play({
				scenes: loaded.scenes,
				music: loaded.music,
				signal: controller.signal,
				onAudioFailure: () => {
					if (!controller.signal.aborted) toastError(t('部分声音无法播放。'))
				},
				onError: stageFail,
				speakerNames: loaded.speakerNames,
				onBeat: controls.rendered,
				customMarks: loaded.customMarks,
				get endText() {
					return endText()
				},
				chapterId: loaded.chapterId,
				restore: loaded.restore,
				start: loaded.start,
				// 仅从改动处进入时重演句前停顿及其动作；跳章、读档和热更新仍按原位置恢复。
				includeLeadingWaits:
					publishedOnly && !!position && loaded.start === position,
				// 缺失素材已按占位降级、播放继续（产品契约）；原因用 toast 呈现，
				// 不用全屏错误层——那会永久挡住仍在运行的舞台与菜单。
				onAssetFailure: (_cause, assetId) =>
					toast(t('无法加载舞台素材，已用占位图继续。'), CircleAlert, {
						label: t('重试此素材'),
						run() {
							if (controller.signal.aborted) return
							void stage.reloadAssets([assetId]).catch(() => {
								if (!controller.signal.aborted)
									toastError(t('无法加载舞台素材，已用占位图继续。'))
							})
						},
					}),
				onSnapshot(snapshot) {
					latest.current = snapshot
					if (restoring) restoring = false
					else progress.current.record(snapshot)
					setChapters((chapters) =>
						chapters.map((chapter) => ({
							...chapter,
							read: progress.current.data.read.some(
								(position) => position.chapterId === chapter.chapterId,
							),
						})),
					)
					redraw((value) => value + 1)
					if (progressId && !playtest)
						void progressApi
							?.save(progressId, progress.current.data)
							.catch((error: unknown) =>
								toastError(formatErrorText(humanizeError(error))),
							)
				},
			})
			if (controller.signal.aborted) started.stop()
			else playback = started
		})().catch(stageFail)
		return () => {
			unsubscribe()
			controller.abort()
			playback?.stop()
		}
	}, [
		loaded,
		awaitingClick,
		id,
		progressApi,
		progressId,
		playtest,
		publishedOnly,
		position,
		loadProject,
		toastError,
		toast,
	])
	async function save(slot: SaveSlot) {
		const api = progressApi
		const stage = host.current?.querySelector('.nl-player-stage')
		if (!progressId || !api || !latest.current || !stage)
			throw new Error(t('当前无法存档'))
		const rect = stageCaptureRect(stage.getBoundingClientRect(), {
			width: window.innerWidth,
			height: window.innerHeight,
		})
		if (!rect.width || !rect.height) throw new Error(t('当前无法存档'))
		// 存档失败的错误一路传到 slotAction 的 catch——人话原因以 toast
		// 呈现（截图范围越界、宿主拒绝、磁盘写失败各有各的说法），绝不
		// 无声吞掉：创作者以为存上了其实没有，是最重的进度事故。
		const entry = await api.saveSlot(progressId, slot, latest.current, rect)
		progress.current.putSave(entry)
		await api.save(progressId, progress.current.data)
		redraw((value) => value + 1)
	}
	// PLY-3：删除与重命名存档——同步内存进度后一次性写回，与存档同一条
	// 持久化路径；界面更新经 redraw 与存档一致。
	async function deleteSave(slot: SaveSlot) {
		const api = progressApi
		if (!progressId || !api?.deleteSlot) throw new Error(t('当前无法删除存档'))
		// deleteSlot 宿主端已持久化（并清理孤儿缩略图），内存镜像同步即可，
		// 不再需要整份进度回写。
		await api.deleteSlot(progressId, slot)
		progress.current.deleteSave(slot)
		redraw((value) => value + 1)
	}
	async function renameSave(slot: SaveSlot, label: string) {
		const api = progressApi
		if (!progressId || !api?.renameSlot)
			throw new Error(t('当前无法重命名存档'))
		const trimmed = label.trim()
		await api.renameSlot(progressId, slot, trimmed)
		progress.current.renameSave(slot, trimmed)
		redraw((value) => value + 1)
	}
	async function restore(
		snapshot: StageSnapshot | null,
		onValidated: () => PlaybackMode,
	) {
		if (snapshot) {
			// 读档／回退发生在播放中途：播放器仍在运行，全屏错误层会永久挡住
			// 菜单与舞台，因此一律用 'none' 上报，由 slotAction 的 catch 以 toast 呈现。
			const loaded = await loadProject(
				undefined,
				snapshot.position.chapterId,
				progress.current.mode,
				false,
				snapshot,
				onValidated,
				false,
				'none',
			)
			if (!loaded)
				throw new Error(
					transientFailure.current
						? formatErrorText(transientFailure.current)
						: t('无法读取存档，请重试。'),
				)
		}
	}
	function restoreHistory(index: number) {
		const snapshot = progress.current.history.entries[index]
		if (snapshot)
			void restore(snapshot, () => {
				progress.current.jump(index)
				return restoredChapterMode(
					progress.current.data,
					snapshot.position.chapterId,
				)
			}).catch((error: unknown) =>
				toastError(formatErrorText(humanizeError(error))),
			)
	}
	const remaining = loaded
		? chapters.slice(
				chapters.findIndex((c) => c.chapterId === loaded.chapterId) + 1,
			)
		: []
	// Installed catalog-only chapters never become ready; skip them when advancing.
	const nextChapter = version
		? remaining.find((chapter) => chapter.published)
		: remaining[0]
	const approval = usePlaytestApproval(
		id,
		playtest && !loaded?.draft ? loaded?.chapterId : undefined,
		loaded?.publicationId,
	)
	useChapterWait({
		workId: id,
		current: loaded,
		ended: ended && !approval && !loaded?.draft,
		nextChapterId: nextChapter?.chapterId,
		nextChapterPublished: nextChapter?.published ?? false,
		nextChapterRead: nextChapter?.read ?? false,
		directory: directoryRef.current,
		loadChapter: loadProject,
		setChapters,
		onError: toastError,
		offline: Boolean(version),
	})
	useEffect(() => {
		if (version || !id) return
		const updated = () => toast(t('已更新'))
		let live = true
		const off = window.novelive.on('event', ({ scope, scopeId, event }) => {
			if (scope !== 'work' || scopeId !== id) return
			const current = loadedRef.current
			if (!current) return
			const position = latest.current?.position
			const refresh = async () => {
				if (chapterChangedEvent.check(event)) {
					if (event.payload.chapterId !== current.chapterId) {
						const status = await window.novelive.call(
							'production.playerStatus',
							{ workId: id },
						).promise
						if (live && loadedRef.current === current)
							setChapters(
								status.chapters.map((c) => ({
									...c,
									published:
										c.publication?.playable ?? c.playable ?? c.published,
									read: progress.current.data.read.some(
										(p) => p.chapterId === c.chapterId,
									),
								})),
							)
						return
					}
					const { workId, chapterId, publicationId } = event.payload
					if (
						workId !== id ||
						chapterId !== current.chapterId ||
						publicationId === current.publicationId
					)
						return
					const now = await window.novelive.call('workflow.publication', {
						workId,
						chapterId,
					}).promise
					if (
						!live ||
						loadedRef.current !== current ||
						loadingRef.current ||
						!now.playable ||
						!now.publicationId ||
						now.publicationId === current.publicationId
					)
						return
					const ok = await loadProject(
						undefined,
						chapterId,
						current.mode,
						false,
						undefined,
						undefined,
						false,
						'none',
						(scenes) => nearby(current.scenes, scenes, position),
					)
					if (ok) updated()
					else if (transientFailure.current)
						toastError(transientFailure.current.message)
				} else if (assetChangedEvent.check(event)) {
					const { workId, assetId, revision, chapterIds, reason } =
						event.payload
					if (
						workId !== id ||
						reason === 'stale' ||
						(chapterIds?.length && !chapterIds.includes(current.chapterId)) ||
						!current.paths.has(assetId) ||
						(assetRevisions.current.get(assetId) ?? -1) >= revision
					)
						return
					// 只用当前发布的资源登记，不能把候选路径直接注入舞台缓存。
					const data = await window.novelive.call('production.playerChapter', {
						workId,
						chapterId: current.chapterId,
					}).promise
					const active = data.registry.entries.find(
						(entry) => entry.id === assetId,
					)
					const entry = playerStage.current
					if (
						!live ||
						!entry ||
						!active ||
						loadedRef.current !== current ||
						data.publication?.publicationId !== current.publicationId ||
						(assetRevisions.current.get(assetId) ?? -1) >= revision
					)
						return
					assetPaths.current.set(assetId, active.path)
					assetRevisions.current.set(assetId, revision)
					await (await entry.stage).reloadAssets([assetId])
					if (live && loadedRef.current === current) {
						redraw((n) => n + 1)
						updated()
					}
				}
			}
			void refresh().catch((cause) => {
				if (live) toastError(humanizeError(cause).message)
			})
		})
		return () => {
			live = false
			off()
		}
	}, [id, version, loadProject, toastError, toast])
	const complete = ended && !!loaded && isWorkFinale(chapters, loaded, playtest)
	function replay() {
		if (!loaded) return
		void loadProject(
			undefined,
			complete ? chapters[0].chapterId : loaded.chapterId,
			complete ? 'reread' : loaded.mode,
			false,
			undefined,
			undefined,
			true,
		)
	}
	const historyStep = useEffectEvent(restoreHistory)
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (event.key !== 'PageUp' && event.key !== 'PageDown') return
			if (!loaded || overlayActive || producerOpen || awaitingClick || ended)
				return
			const target = event.target
			if (
				target instanceof HTMLElement &&
				(target.tagName === 'INPUT' ||
					target.tagName === 'TEXTAREA' ||
					target.tagName === 'SELECT' ||
					target.isContentEditable)
			)
				return
			event.preventDefault()
			if (event.key === 'PageUp') {
				const cursor = progress.current.history.cursor ?? 0
				if (cursor > 0) historyStep(cursor - 1)
			} else control?.advance(false)
		}
		window.addEventListener('keydown', key)
		return () => window.removeEventListener('keydown', key)
	}, [loaded, overlayActive, producerOpen, awaitingClick, ended, control])
	const listLegacy = progressApi?.listLegacy
	const deleteLegacy = progressApi?.deleteLegacy
	const packageLegacySaves = useMemo(
		() =>
			version && listLegacy && deleteLegacy
				? { list: listLegacy, remove: deleteLegacy }
				: undefined,
		[version, listLegacy, deleteLegacy],
	)
	const currentSnapshot =
		latest.current?.position.chapterId === loaded?.chapterId
			? latest.current
			: undefined
	const currentPosition = currentSnapshot?.position
	const currentChapterTitle = loaded
		? chapters.find((chapter) => chapter.chapterId === loaded.chapterId)?.title
		: undefined
	const rawSentenceText = currentSnapshot?.stage.text?.content
		.map((part) => (part.type === 'text' ? part.text : ''))
		.join('')
		.trim()
	const sentenceSnippet = rawSentenceText
		? rawSentenceText.length > 24
			? `${rawSentenceText.slice(0, 24)}…`
			: rawSentenceText
		: undefined
	const producerContextFocus: MessageFocusDto | undefined = currentPosition
		? {
				kind: 'sentence',
				id: currentPosition.sentenceId,
				chapterId: currentPosition.chapterId,
				sceneId: currentPosition.sceneId,
				sentenceId: currentPosition.sentenceId,
				...(sentenceSnippet ? { label: sentenceSnippet } : {}),
			}
		: loaded
			? {
					kind: 'chapter',
					id: loaded.chapterId,
					chapterId: loaded.chapterId,
					...(currentChapterTitle ? { label: currentChapterTitle } : {}),
				}
			: undefined
	const backdrop =
		currentSnapshot?.stage.cg ?? currentSnapshot?.stage.background?.assetId
	const scenePath = backdrop && assetPaths.current.get(backdrop)
	const ask = (
		focus = producerContextFocus,
		role:
			| 'producer'
			| 'writer'
			| 'director'
			| 'painter'
			| 'art_supervisor' = 'producer',
	) =>
		open({
			workId: id,
			role,
			page: { workId: id, view: 'player', chapterId: loaded?.chapterId },
			focus,
			playback: currentSnapshot && {
				image: scenePath ? window.novelive.resourceUrl(scenePath) : undefined,
				speaker: currentSnapshot.stage.text?.displayName,
				line: rawSentenceText,
			},
		})
	const project: PlaybackProject | undefined =
		playtest && loaded
			? {
					workId: id,
					chapterId: loaded.chapterId,
					publicationId: loaded.publicationId,
					approval,
					ask,
					layers: stageLayers(currentSnapshot),
					image: (assetId) => {
						const path = assetPaths.current.get(assetId)
						return path && window.novelive.resourceUrl(path)
					},
				}
			: undefined
	const edit = (position?: SentenceRef) => {
		// 剧本的返回按钮和 Esc 都回到这条历史记录；重读位置可能与主线进度不同。
		if (from === 'script') {
			navigate('/script', {
				replace: true,
				state: { position, preview: true },
			})
			return
		}
		navigate('/player', {
			replace: true,
			state: {
				player: {
					workId: id,
					chapterId: loaded?.chapterId,
					position,
					playtest,
				},
			},
		})
		navigate('/script', { state: { position, fromPlayer: true } })
	}
	const exit = version
		? undefined
		: !playtest
			? { label: t('返回作品页'), run: () => navigate('/work') }
			: from === 'script'
				? { label: t('返回剧本'), run: () => navigate(-1) }
				: { label: t('返回制作台'), run: () => navigate('/studio') }
	return (
		<main
			className="nl-player play-root"
			aria-label={t('播放器')}
			style={
				loaded?.accent
					? ({ '--work-accent': loaded.accent } as CSSProperties)
					: undefined
			}
			data-producer-open={producerOpen || undefined}
			data-mode={loaded?.mode}
			data-mainline={JSON.stringify(progress.current.data.mainline)}
			data-chapter-id={loaded?.chapterId}
			data-scene-id={currentPosition?.sceneId}
			data-sentence-id={currentPosition?.sentenceId}
			data-asset-revisions={
				assetRevisions.current.size
					? JSON.stringify(Object.fromEntries(assetRevisions.current))
					: undefined
			}
			onWheel={(event) => {
				if (!loaded || overlayActive || producerOpen || awaitingClick || ended)
					return
				const now = Date.now()
				if (now - wheelAt.current < 140) return
				wheelAt.current = now
				if (event.deltaY < 0) {
					const cursor = progress.current.history.cursor ?? 0
					if (cursor > 0) restoreHistory(cursor - 1)
				} else if (event.deltaY > 0) control?.advance(false)
			}}
		>
			<StageSurface
				className="play-player-surface"
				data-finale={complete || undefined}
				data-chat-open={producerOpen || undefined}
				hidden={!loaded}
				ref={host}
				onClickCapture={(event) => {
					if (producerOpen) {
						event.stopPropagation()
						return
					}
					if (awaitingClick) {
						event.stopPropagation()
						setAwaitingClick(false)
					}
				}}
			/>
			{loading && !loaded && (
				<span className="play-enter-veil-loading">{t('正在载入章节…')}</span>
			)}
			{!complete &&
				loaded &&
				currentChapterTitle &&
				!loaded.restore &&
				!loaded.start && (
					<ChapterTitle
						key={`title:${loaded.chapterId}`}
						{...splitChapterTitle(currentChapterTitle)}
					/>
				)}
			{loaded?.mode === 'reread' && !overlayActive && (
				<div className="play-reread-badge" aria-hidden="true">
					{t('重看')}
				</div>
			)}
			{loaded && !ended && !awaitingClick && !overlayActive && textFinished && (
				<NextGlyph host={host} />
			)}
			{loaded && (
				<PlayerControls
					key={progressId}
					controller={control}
					surface={host.current}
					chapters={chapters}
					currentChapter={loaded}
					currentSceneId={currentPosition?.sceneId}
					project={project}
					onLibrary={() => navigate('/')}
					onRelocate={
						!version && manualDirectory.current && id
							? () => void relocate()
							: undefined
					}
					relocating={relocating}
					progress={progress.current.data}
					history={progress.current.history}
					legacySaves={packageLegacySaves}
					workId={progressId ?? ''}
					readOnly={publishedOnly}
					onSave={save}
					onDelete={deleteSave}
					onRename={renameSave}
					onLoad={(slot) =>
						restore(
							progress.current.data.saves.find(
								(entry) => slotKey(entry.slot) === slotKey(slot),
							)?.snapshot ?? null,
							() => {
								progress.current.loadSave(slot)
								return progress.current.mode
							},
						)
					}
					onHistory={restoreHistory}
					onHistoryStep={(direction) =>
						restoreHistory(
							(progress.current.history.cursor ?? -1) +
								(direction === 'back' ? -1 : 1),
						)
					}
					onChapter={(target) =>
						void loadProject(
							undefined,
							target,
							typeof target === 'string' ? 'select-chapter' : loaded.mode,
						)
					}
					onEditor={edit}
					onDraftEnd={loaded.draft ? () => edit(currentPosition) : undefined}
					waiting={
						!version && ended && !nextChapter?.published
							? nextChapter
							: undefined
					}
					awaitingClick={awaitingClick}
					onResume={() => setAwaitingClick(false)}
					workTitle={menuWork?.title}
					exit={exit}
					ended={ended}
					reread={loaded.mode === 'reread'}
					nextChapter={
						awaitingClick
							? chapters.find((c) => c.chapterId === loaded.chapterId)
							: nextChapter
					}
					complete={complete}
					storyLink={
						complete && <FinaleStoryLink workId={id} version={version} />
					}
					onReplay={replay}
					onOverlayChange={setOverlayActive}
					onCloseProducer={
						playtest && producerOpen ? () => closeWork(id) : undefined
					}
				/>
			)}
			{!loading && !loaded && !version && !loadError && !unplayable && (
				<div className="play-player-open">
					{notFound && (
						<p className="play-player-open-reason" role="status">
							{notFound === 'unbound'
								? t('请选择本地工程')
								: t('这部作品绑定的工程文件夹找不到了，可能已被移动或重命名。')}
						</p>
					)}
					<Button
						variant="primary"
						icon={FolderOpen}
						loading={loading}
						onClick={() => void openProject()}
					>
						{loading
							? t('正在加载')
							: notFound === 'missing'
								? t('重新定位工程文件夹')
								: t('打开本地工程')}
					</Button>
					<ButtonLink variant="ghost" icon={ChevronLeft} to="/">
						{t('返回书库')}
					</ButtonLink>
				</div>
			)}
			{unplayable && (
				<div className="play-player-empty">
					<Pane>
						<EmptyState
							placement="page"
							icon={Hourglass}
							title={
								unplayable === 'chapter'
									? t('本章尚未发布')
									: t('本作品还没有可供游玩的章节')
							}
							text={
								unplayable === 'chapter'
									? t('这一章还没有制作完成，可以先玩已发布的章节。')
									: t('等待第一章发布。')
							}
							actions={
								<>
									{unplayable === 'chapter' && (
										<Button
											variant="primary"
											icon={BookOpen}
											loading={loading}
											onClick={() =>
												void loadProject(undefined, undefined, 'main')
											}
										>
											{t('播放已发布章节')}
										</Button>
									)}
									{!version && id && (
										<ButtonLink
											variant={
												unplayable === 'chapter' ? 'secondary' : 'primary'
											}
											icon={Clapperboard}
											to="/studio"
										>
											{t('查看制作进度')}
										</ButtonLink>
									)}
									<ButtonLink variant="secondary" icon={ChevronLeft} to="/">
										{t('返回书库')}
									</ButtonLink>
								</>
							}
						/>
					</Pane>
				</div>
			)}
			{loadError && (
				<div className="play-player-error">
					<div className="play-player-error-card nl-scroll-hidden">
						<ErrorNotice
							error={loadError.error}
							onRetry={loadError.rebuild ? undefined : loadError.retry}
						/>
						<div className="play-player-error-actions">
							{loadError.rebuild && (
								<Button
									variant="danger"
									loading={loading}
									onClick={loadError.rebuild}
								>
									{t('备份并重建存档')}
								</Button>
							)}
							{!version && !loadError.rebuild && (
								<Button
									variant="secondary"
									icon={FolderOpen}
									loading={loading}
									onClick={() => void openProject()}
								>
									{loading ? t('正在加载') : t('打开本地工程')}
								</Button>
							)}
							<ButtonLink variant="ghost" icon={ChevronLeft} to="/">
								{t('返回书库')}
							</ButtonLink>
						</div>
					</div>
				</div>
			)}
			{project && !overlayActive && (
				<PlayActions
					key={project.chapterId}
					project={project}
					ended={ended}
					open={producerOpen}
					close={() => closeWork(id)}
					edit={() => edit(currentPosition)}
				/>
			)}
		</main>
	)
}
