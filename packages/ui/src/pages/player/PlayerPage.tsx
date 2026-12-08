import {
	commandError,
	installedProgressKey,
	playerUnboundMessage,
} from '@novelive/creator/contract'
import type { WorkSettings } from '@novelive/format/model'
import { type CompiledScene, compileScript } from '@novelive/format/script'
import { mountPlayerStage } from '@novelive/player'
import {
	ArrowLeft,
	BookOpen,
	ChevronDown,
	CircleAlert,
	Clapperboard,
	FolderOpen,
	FolderSearch,
	Hourglass,
} from 'lucide-react'
import {
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type {
	SentenceRef,
	StageSnapshot,
} from '../../../../player/src/contract'
import type {
	PlaybackMode,
	SaveSlot,
} from '../../../../player/src/contract/progress'
import { PlaybackProgress, slotKey } from '../../../../player/src/progress'
import type { PlayerStage } from '../../../../player/src/stage'
import { playerEditorRoute } from '../../routes/player'
import { workRoute } from '../../routes/production'
import type { PlayerControlsController } from './controls/controller'
import type { LegacySaveActions } from './controls/legacy-saves/LegacySavePanel'
import {
	minimalControlsController,
	sentenceKey,
} from './controls/minimal-controller'
import { type ControlChapter, PlayerControls } from './controls/PlayerControls'
import { containsSentence, restoredChapterMode } from './controls/position'
import { useChapterWait } from './controls/useChapterWait'
import { LoadSerializer } from './load-serializer'
import './player.css'
import { Button } from '../../components/Button'
import { ButtonLink, ErrorNotice } from '../../components/Feedback'
import { EmptyState } from '../../components/Page'
import { useToast } from '../../components/Toast'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../format/errors'
import { scoped } from '../../i18n'
import { stageCaptureRect } from './stage-capture'

const t = scoped('player')

function NextGlyph({ host }: { host: RefObject<HTMLDivElement | null> }) {
	const glyph = useRef<HTMLSpanElement>(null)
	useLayoutEffect(() => {
		const span = glyph.current
		const main = span?.closest('.nl-player')
		const surface = host.current
		if (!span || !main || !surface) return
		const place = () => {
			const viewport = surface.querySelector<HTMLElement>('.nl-player-text')
			if (!viewport) return
			const display = viewport.querySelector<HTMLElement>('.nl-text-display')
			const revealed = Number(viewport.dataset.revealed ?? 0)
			const last = display?.querySelector<HTMLElement>(
				`[data-glyph="${revealed - 1}"]`,
			)
			if (!last) return
			const bounds = main.getBoundingClientRect()
			const rect = last.getBoundingClientRect()
			const size = span.offsetHeight || 13
			span.style.left = `${rect.right - bounds.left + 10}px`
			span.style.top = `${rect.top - bounds.top + (rect.height - size) / 2}px`
			span.style.visibility = 'visible'
		}
		span.style.visibility = 'hidden'
		place()
		const frame = requestAnimationFrame(place)
		const observer = new MutationObserver(place)
		observer.observe(surface, {
			subtree: true,
			childList: true,
			attributes: true,
		})
		window.addEventListener('resize', place)
		return () => {
			cancelAnimationFrame(frame)
			observer.disconnect()
			window.removeEventListener('resize', place)
		}
	}, [host])
	return (
		<span ref={glyph} className="nl-next-glyph" aria-hidden="true">
			<ChevronDown size={14} strokeWidth={1.8} />
		</span>
	)
}

export function PlayerPage({
	legacySaves,
}: {
	legacySaves?: LegacySaveActions
}) {
	const { id, version } = useParams()
	const [searchParams] = useSearchParams()
	const requestedChapter = searchParams.get('chapter') ?? undefined
	const progressId =
		id && version ? installedProgressKey(id, Number(version)) : id
	const progressApi = window.novelive.host.progress
	const navigate = useNavigate()
	const host = useRef<HTMLDivElement>(null)
	const directoryRef = useRef<string>(undefined)
	const compiledChapters = useRef(new Map<string, CompiledScene[]>())
	const chapterOrder = useRef<string[]>([])
	const sentenceOrder = useRef(new Map<string, number>())
	const assetPaths = useRef(new Map<string, string>())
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
		linked: boolean
		restore?: StageSnapshot
		start?: SentenceRef
		chapterId: string
		mode: PlaybackMode
		scenes: CompiledScene[]
		paths: Map<string, string>
		speakerNames: Record<string, string>
		customMarks: WorkSettings['customMarks']
	}>()
	const [workTitle, setWorkTitle] = useState<string>()
	const [overlayActive, setOverlayActive] = useState(false)
	const [veiled, setVeiled] = useState(true)
	const [textFinished, setTextFinished] = useState(false)
	const wheelAt = useRef(0)
	const [loadError, setLoadError] = useState<{
		error: HumanizedError
		retry?: () => void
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
	const veilRearm = useRef<(() => void) | undefined>(undefined)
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
		setLoaded(undefined)
		setUnplayable(false)
		setNotFound(undefined)
		manualDirectory.current = undefined
		return () => {
			// progressId 切换或离开播放器页面时销毁渲染舞台（WebGL 与纹理缓存）。
			const stale = playerStage.current
			playerStage.current = undefined
			if (stale) void stale.stage.then((stage) => stage.destroy())
		}
	}, [progressId, compare])
	// biome-ignore lint/correctness/useExhaustiveDependencies: 进入播放器（progressId 变化）时重新播放进场黑幕
	useEffect(() => {
		setVeiled(true)
		// 黑幕只覆盖装载与舞台亮相过程：首个文本内容一旦出现就立刻撤下。
		// PLY-5：兜底计时器在每次装载结束时重新起算——大章首次编译与素材
		// 拷贝可能远超 1250ms，固定到点撤幕只会露出黑舞台。
		let timer: number | undefined
		const arm = () => {
			if (timer !== undefined) window.clearTimeout(timer)
			timer = window.setTimeout(() => setVeiled(false), 1250)
		}
		veilRearm.current = arm
		if (!loadingRef.current) arm()
		const surface = host.current
		if (!surface)
			return () => {
				if (timer !== undefined) window.clearTimeout(timer)
			}
		const unveil = () => {
			if (
				surface.querySelector(
					'.nl-player-text .nl-text-display, .nl-player-caption .nl-text-display',
				)
			) {
				setVeiled(false)
				observer.disconnect()
				if (timer !== undefined) window.clearTimeout(timer)
			}
		}
		const observer = new MutationObserver(unveil)
		observer.observe(surface, { childList: true, subtree: true })
		unveil()
		return () => {
			observer.disconnect()
			if (timer !== undefined) window.clearTimeout(timer)
		}
	}, [progressId])
	useEffect(() => {
		let active = true
		setWorkTitle(undefined)
		// 作品标题只是菜单里的修饰：读取失败不阻断播放，但原因必须可见。
		// 取消与创作端断开不算失败——断开已有醒目的 shell 中断横幅。
		const titleFailure = (error: unknown) => {
			if (!active) return
			if (
				commandError.check(error) &&
				(error.code === 'cancelled' || error.code === 'creator_down')
			)
				return
			toastError(
				`${t('无法读取作品信息，请重试。')} ${formatErrorText(humanizeError(error))}`,
			)
		}
		if (version && window.novelive.host.installed)
			window.novelive.host.installed.list().then((works) => {
				if (!active) return
				setWorkTitle(
					works.find(
						(item) => item.workId === id && item.version === Number(version),
					)?.title,
				)
			}, titleFailure)
		else if (id)
			void window.novelive.call('library.list', {}).promise.then((result) => {
				if (!active) return
				setWorkTitle(result.works.find((item) => item.workId === id)?.title)
			}, titleFailure)
		return () => {
			active = false
		}
	}, [id, version, toastError])
	const loadProject = useCallback(
		async (
			directory?: string,
			chapterId?: string,
			mode: PlaybackMode | 'select-chapter' = 'main',
			waitForClick = false,
			restore?: StageSnapshot,
			onValidated?: () => PlaybackMode,
			fromStart = false,
			report: 'block' | 'none' = 'block',
		) => {
			if (!id || !progressId) return
			// 播放中途的失败（report: 'none'）不弹全屏错误层——播放器仍在运行，
			// 全屏层会永久挡住菜单与舞台；只把人话错误存进 transientFailure，
			// 由调用方以 toast 呈现。初始载入失败（report: 'block'）才用全屏层。
			const fail = (error: HumanizedError) => {
				transientFailure.current = error
				if (report === 'block')
					setLoadError({
						error,
						retry: () =>
							void loadProject(
								directory,
								chapterId,
								mode,
								waitForClick,
								restore,
								onValidated,
								fromStart,
								report,
							),
					})
			}
			setLoadError(undefined)
			setUnplayable(false)
			setNotFound(undefined)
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
				await progressReady.current
				const resume =
					!chapterId && !fromStart ? progress.current.data.mainline : null
				const useInstalled = Boolean(version && window.novelive.host.installed)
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
				const {
					linked,
					script,
					chapter,
					registry,
					speakers,
					speakerNames,
					customMarks,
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
				})
				if (!result.ok) {
					fail?.({
						message: t('这部作品的内容有问题，无法播放。'),
						detail: result.diagnostics.map((item) => item.message).join('\n'),
					})
					return false
				}
				if (!result.scenes.some((scene) => scene.beats.length)) {
					fail?.({ message: t('本章还没有可播放的剧本') })
					return false
				}
				if (restore && !containsSentence(result.scenes, restore.position)) {
					fail?.({ message: t('存档中的句子已不存在') })
					return false
				}
				const validatedMode =
					onValidated?.() ??
					(mode === 'select-chapter'
						? progress.current.data.read.some(
								(position) => position.chapterId === chapter.chapterId,
							)
							? 'reread'
							: 'main'
						: mode)
				compiledChapters.current.set(chapter.chapterId, result.scenes)
				chapterOrder.current = chapters.map((chapter) => chapter.chapterId)
				let rank = 0
				for (const { scene, beats } of result.scenes)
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
						read: progress.current.data.read.some(
							(position) => position.chapterId === chapter.chapterId,
						),
					})),
				)
				setEnded(false)
				setAwaitingClick(waitForClick)
				localStorage.setItem(
					'novelive.recentWork',
					version ? `package:${id}:${version}` : id,
				)
				setLoaded({
					workId: id,
					restore,
					start:
						resume && containsSentence(result.scenes, resume)
							? resume
							: undefined,
					linked,
					chapterId: chapter.chapterId,
					mode: validatedMode,
					scenes: result.scenes,
					paths: new Map(
						registry.entries.map((entry) => [entry.id, entry.path]),
					),
					speakerNames,
					customMarks,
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
				setLoading(false)
				loadingRef.current = false
				// 装载结束后黑幕的兜底计时才起算：文本先出就先撤，无文本章节
				// 也不会永远黑着。
				veilRearm.current?.()
			}
		},
		[id, compare, progressApi, progressId, version, loadSerializer],
	)
	useEffect(() => {
		void loadProject(
			undefined,
			requestedChapter,
			requestedChapter ? 'select-chapter' : 'main',
		)
	}, [loadProject, requestedChapter])
	async function openProject() {
		const directory = await window.novelive.pickFolder()
		if (directory)
			await loadProject(
				directory,
				requestedChapter,
				requestedChapter ? 'select-chapter' : 'main',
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
				!frame.ended &&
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
						return window.novelive.resourceUrl(path)
					},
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
			if (controller.signal.aborted) return
			const started = await stage.play({
				scenes: loaded.scenes,
				onError: stageFail,
				speakerNames: loaded.speakerNames,
				onBeat: controls.rendered,
				customMarks: loaded.customMarks,
				endText: t('本章结束'),
				chapterId: loaded.chapterId,
				restore: loaded.restore,
				start: loaded.start,
				// 缺失素材已按占位降级、播放继续（产品契约）；原因用 toast 呈现，
				// 不用全屏错误层——那会永久挡住仍在运行的舞台与菜单。
				onAssetFailure: (cause) =>
					toastError(
						`${t('无法加载舞台素材，已用占位图继续。')} ${formatErrorText(humanizeError(cause))}`,
					),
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
					if (progressId)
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
		loadProject,
		toastError,
	])
	async function save(slot: SaveSlot) {
		const api = window.novelive.host.progress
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
		const api = window.novelive.host.progress
		if (!progressId || !api?.deleteSlot) throw new Error(t('当前无法删除存档'))
		// deleteSlot 宿主端已持久化（并清理孤儿缩略图），内存镜像同步即可，
		// 不再需要整份进度回写。
		await api.deleteSlot(progressId, slot)
		progress.current.deleteSave(slot)
		redraw((value) => value + 1)
	}
	async function renameSave(slot: SaveSlot, label: string) {
		const api = window.novelive.host.progress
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
	const nextChapter = loaded
		? chapters[
				chapters.findIndex(
					(chapter) => chapter.chapterId === loaded.chapterId,
				) + 1
			]
		: undefined
	useChapterWait({
		workId: id,
		current: loaded,
		ended,
		nextChapterId: nextChapter?.chapterId,
		nextChapterPublished: nextChapter?.published ?? false,
		nextChapterRead: nextChapter?.read ?? false,
		directory: directoryRef.current,
		loadChapter: loadProject,
		setChapters,
		onError: toastError,
		offline: Boolean(version),
	})
	const replayChapter = useCallback(() => {
		if (!loaded) return
		setEnded(false)
		void loadProject(
			undefined,
			loaded.chapterId,
			loaded.mode,
			false,
			undefined,
			undefined,
			true,
		)
	}, [loaded, loadProject])
	// biome-ignore lint/correctness/useExhaustiveDependencies: restoreHistory 只读取 ref 中的进度数据，无需随渲染重建监听
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (event.key !== 'PageUp' && event.key !== 'PageDown') return
			if (!loaded || overlayActive || awaitingClick || ended) return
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
				if (cursor > 0) restoreHistory(cursor - 1)
			} else control?.advance(false)
		}
		window.addEventListener('keydown', key)
		return () => window.removeEventListener('keydown', key)
	}, [loaded, overlayActive, awaitingClick, ended, control])
	const listLegacy = progressApi?.listLegacy
	const deleteLegacy = progressApi?.deleteLegacy
	const packageLegacySaves = useMemo(
		() =>
			version && listLegacy && deleteLegacy
				? { list: listLegacy, remove: deleteLegacy }
				: undefined,
		[version, listLegacy, deleteLegacy],
	)
	return (
		<main
			className="nl-player"
			aria-label={t('播放器')}
			data-mode={loaded?.mode}
			data-mainline={JSON.stringify(progress.current.data.mainline)}
			onWheel={(event) => {
				if (!loaded || overlayActive || awaitingClick || ended) return
				const now = Date.now()
				if (now - wheelAt.current < 140) return
				wheelAt.current = now
				if (event.deltaY < 0) {
					const cursor = progress.current.history.cursor ?? 0
					if (cursor > 0) restoreHistory(cursor - 1)
				} else if (event.deltaY > 0) control?.advance(false)
			}}
		>
			<div
				className="nl-player-surface"
				hidden={!loaded}
				ref={host}
				onClickCapture={(event) => {
					if (awaitingClick) {
						event.stopPropagation()
						setAwaitingClick(false)
					}
				}}
			/>
			{veiled && (
				<div className="nl-enter-veil" aria-hidden="true">
					{loading && !loaded && (
						<span className="nl-enter-veil-loading">{t('正在载入章节…')}</span>
					)}
				</div>
			)}
			{loaded?.mode === 'reread' && !overlayActive && (
				<div className="nl-reread-badge" aria-hidden="true">
					{t('重看')}
				</div>
			)}
			{loaded && !ended && !awaitingClick && !overlayActive && textFinished && (
				<NextGlyph host={host} />
			)}
			{loaded && (
				<PlayerControls
					controller={control}
					surface={host.current}
					chapters={chapters}
					editorLinked={loaded.linked}
					onLibrary={() => navigate('/')}
					onRelocate={
						!version && manualDirectory.current && id
							? () => void relocate()
							: undefined
					}
					relocating={relocating}
					progress={progress.current.data}
					history={progress.current.history}
					legacySaves={legacySaves ?? packageLegacySaves}
					workId={progressId ?? ''}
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
					onChapter={(chapterId) =>
						void loadProject(undefined, chapterId, 'select-chapter')
					}
					onEditor={(position) => {
						if (id) navigate(playerEditorRoute(id, position))
					}}
					waiting={
						!version && ended && !nextChapter?.published
							? nextChapter
							: undefined
					}
					awaitingClick={awaitingClick}
					onResume={() => setAwaitingClick(false)}
					workTitle={workTitle}
					onWorkPage={
						!version && id ? () => navigate(`/work/${id}`) : undefined
					}
					ended={ended}
					reread={loaded.mode === 'reread'}
					nextChapter={nextChapter}
					onReplayChapter={replayChapter}
					onOverlayChange={setOverlayActive}
				/>
			)}
			{!loaded && !version && !loadError && !unplayable && (
				<div className="nl-player-open">
					{notFound && (
						<p className="nl-player-open-reason" role="status">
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
					<ButtonLink variant="ghost" icon={ArrowLeft} to="/">
						{t('返回书库')}
					</ButtonLink>
				</div>
			)}
			{unplayable && (
				<div className="nl-player-error">
					<div className="nl-player-error-card nl-scroll-hidden">
						<EmptyState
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
											to={workRoute('production', id)}
										>
											{t('查看制作进度')}
										</ButtonLink>
									)}
									<ButtonLink variant="secondary" icon={ArrowLeft} to="/">
										{t('返回书库')}
									</ButtonLink>
								</>
							}
						/>
					</div>
				</div>
			)}
			{loadError && (
				<div className="nl-player-error">
					<div className="nl-player-error-card nl-scroll-hidden">
						<ErrorNotice error={loadError.error} onRetry={loadError.retry} />
						<div className="nl-player-error-actions">
							{!version && (
								<Button
									variant="secondary"
									icon={FolderOpen}
									loading={loading}
									onClick={() => void openProject()}
								>
									{loading ? t('正在加载') : t('打开本地工程')}
								</Button>
							)}
							<ButtonLink variant="ghost" icon={ArrowLeft} to="/">
								{t('返回书库')}
							</ButtonLink>
						</div>
					</div>
				</div>
			)}
		</main>
	)
}
