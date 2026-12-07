import {
	type CommandInput,
	type CommandOutput,
	type ProductionSnapshot,
	productionSnapshotEvent,
} from '@novelive/creator/contract'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Outlet, useOutletContext, useParams } from 'react-router-dom'
import { ErrorNotice } from '../../components/Feedback'
import { Page } from '../../components/Page'
import { formatChapterLabel } from '../../format/chapter'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import type { LibraryStore } from '../../shell/library-store'
import { pendingBegin, pendingEnd } from '../production/actions'
import { ProductionSkeleton } from '../production/ProductionSkeleton'

const t = scoped('work')

/**
 * 快照结构相等合并（sweep-line 思想的深度版）：制作快照事件每秒多次，
 * 后端每次重建整棵对象树，但绝大多数章节行逐字段相同。递归对照前后
 * 两份快照，叶子相等就保留旧引用——`chapters` 数组与未变的章节行
 * 引用不变，挂在 React.memo 上的 ChapterRow 整行跳过重渲染；快照本身
 * 完全没变时根引用也保留，Outlet context 不换，整页一拍都不动。
 * 递归只进普通对象（Object.prototype / null 原型）与数组：Date、
 * class 实例等非普通对象按叶子处理（Object.is 不等就取新值）——
 * 否则零自有键的实例之间会被误判成「完全相等」的旧引用直通。
 * 对象按键序无关、数组按下标逐一比较；类型不同的值直接判异。
 */
export function reconcileDeep<T>(previous: T, next: T): T {
	if (Object.is(previous, next)) return previous
	if (
		typeof previous !== 'object' ||
		typeof next !== 'object' ||
		previous === null ||
		next === null
	)
		return next
	const prototype = Object.getPrototypeOf(previous)
	if (
		prototype !== Object.prototype &&
		prototype !== null &&
		!Array.isArray(previous)
	)
		return next
	if (Array.isArray(previous) || Array.isArray(next)) {
		if (!Array.isArray(previous) || !Array.isArray(next)) return next
		if (previous.length !== next.length) return next
		let changed = false
		const merged = next.map((item, index) => {
			const mergedItem = reconcileDeep(previous[index], item)
			if (!Object.is(mergedItem, previous[index])) changed = true
			return mergedItem
		})
		return (changed ? merged : previous) as T
	}
	const nextPrototype = Object.getPrototypeOf(next)
	if (nextPrototype !== Object.prototype && nextPrototype !== null) return next
	const beforeKeys = Object.keys(previous as Record<string, unknown>)
	const afterKeys = Object.keys(next as Record<string, unknown>)
	if (beforeKeys.length !== afterKeys.length) return next
	let changed = false
	const merged: Record<string, unknown> = {}
	for (const key of afterKeys) {
		if (!Object.hasOwn(previous as Record<string, unknown>, key)) return next
		const value = reconcileDeep(
			(previous as Record<string, unknown>)[key],
			(next as Record<string, unknown>)[key],
		)
		if (!Object.is(value, (previous as Record<string, unknown>)[key]))
			changed = true
		merged[key] = value
	}
	return (changed ? merged : previous) as T
}

export type ProductionAction =
	| 'production.start'
	| 'production.continue'
	| 'production.stop'
	| 'production.prioritizeChapter'
	| 'production.unprioritizeChapter'
	| 'production.redoChapter'
	| 'production.pickAssetCandidate'
	| 'production.finalizeCard'
	| 'production.reopenCard'
	| 'production.redrawCandidates'
	| 'production.restoreVersion'
	| 'production.drawStyleSamples'
	| 'production.listCharacterCrops'
	| 'production.setCharacterReference'
	| 'production.removeCharacterReference'
	| 'production.uploadCharacterReference'
	| 'production.retryChapter'

/** `production.get` 调用句柄：页面只需要 promise 与取消能力。 */
type ProductionGetHandle = {
	promise: Promise<ProductionSnapshot>
	cancel(): void
}

type WorkProductionContext = {
	snapshot: ProductionSnapshot
	/** 某个操作命令进行中时置位（逐操作，不再全局互斥）。 */
	pending: (action: ProductionAction) => boolean
	/** `library.list` 中这部作品的系列／卷；已安装作品包没有。 */
	project?: CommandOutput<'library.list'>['works'][number]['project']
	/**
	 * 执行一个操作命令：成功返回命令输出（快照或停止计数等），失败返回
	 * false 并把错误交给 `actionError`（toast/行内提示），绝不替换整页。
	 */
	run<K extends ProductionAction>(
		command: K,
		input: CommandInput<K>,
	): Promise<CommandOutput<K> | false>
	/** 最近一次操作失败（命令 + 错误），由各页面就近渲染。 */
	actionError?: { command: ProductionAction; error: unknown }
	clearActionError(): void
	/** 作品主视觉（`library.list` 与实时 `snapshot.visual.mainVisual` 合并后的最新值）。 */
	mainVisual?: LibraryStore['works'][number]['mainVisual']
	/** 导入向导未完成核对且制作未开始（IMP-1）；书库与作品页都给回到核对的路。 */
	reviewPending?: boolean
	// —— 壳层 Agent 面板语境透传：useOutletContext 只拿得到最近一层
	// Outlet（本布局），工作台/制作页的「带进 Agent」与面板让位都依赖
	// 壳层这三件套——不经这里转发，子路由拿到的永远是本布局的 context。
	agentOpen?: boolean
	openAgent?(sessionId?: string): void
	setAgentPosition?(position: CommandInput<'chat.send'>['position']): void
}

export function useWorkProduction() {
	return useOutletContext<WorkProductionContext>()
}

/** 章节标题：优先后端提供的标题，缺失时退回「第 N 章」序数，绝不显示章节 id。 */
export const chapterTitle = (snapshot: ProductionSnapshot, chapterId: string) =>
	snapshot.chapterTitles?.[chapterId] ??
	formatChapterLabel({
		index:
			snapshot.chapters.findIndex(
				(chapter) => chapter.chapterId === chapterId,
			) + 1,
	})

function humanize(failure: unknown) {
	const error = humanizeError(failure)
	// 未识别的输入会退回通用句；在制作状态页换成带着页面语境的文案，detail 保留。
	if (error.message === humanizeError(undefined).message)
		return { ...error, message: t('无法读取制作状态，请重试。') }
	return error
}

export function WorkProduction() {
	const { id } = useParams()
	const [attempt, setAttempt] = useState(0)
	if (!id) return null
	return (
		<Projection
			key={`${id}/${attempt}`}
			workId={id}
			retry={() => setAttempt((n) => n + 1)}
		/>
	)
}

function Projection({ workId, retry }: { workId: string; retry(): void }) {
	const [snapshot, setSnapshotState] = useState<ProductionSnapshot>()
	const [project, setProject] = useState<WorkProductionContext['project']>()
	const [reviewPending, setReviewPending] = useState(false)
	const [libraryMainVisual, setLibraryMainVisual] =
		useState<WorkProductionContext['mainVisual']>()
	const [failure, setFailure] = useState<unknown>()
	const [offline, setOffline] = useState<string>()
	// 逐操作进行中集合：同一操作重入才忽略，互不阻塞（IPC-08）。
	const [pendingSet, setPendingSet] = useState<ReadonlySet<ProductionAction>>(
		new Set(),
	)
	const [actionError, setActionError] =
		useState<WorkProductionContext['actionError']>()
	const pendingRef = useRef<ReadonlySet<ProductionAction>>(new Set())
	const eventVersion = useRef(0)
	// 所有写入快照的入口都经这里：合并保留未变子树的引用后再 set，
	// 完全没变时连根引用都不换，下游 memo 的整棵子树跳过重渲染。
	const applySnapshot = useCallback((next: ProductionSnapshot) => {
		setSnapshotState((previous) =>
			previous === undefined ? next : reconcileDeep(previous, next),
		)
	}, [])

	useEffect(() => {
		let active = true
		let loadVersion = 0
		let pending: ProductionGetHandle | undefined
		function load() {
			const current = ++loadVersion
			const before = eventVersion.current
			pending?.cancel()
			pending = window.novelive.call('production.get', { workId })
			void pending.promise.then(
				(next) => {
					if (
						active &&
						current === loadVersion &&
						before === eventVersion.current
					) {
						applySnapshot(next)
						setFailure(undefined)
						setOffline(undefined)
					}
				},
				(error) => {
					if (
						active &&
						current === loadVersion &&
						before === eventVersion.current
					) {
						setFailure(error)
						setOffline(undefined)
					}
				},
			)
		}
		const offEvent = window.novelive.on(
			'event',
			({ scope, scopeId, event }) => {
				if (
					scope !== 'work' ||
					scopeId !== workId ||
					!productionSnapshotEvent.check(event) ||
					event.payload.workId !== workId
				)
					return
				eventVersion.current++
				applySnapshot(event.payload)
				setFailure(undefined)
				setOffline(undefined)
			},
		)
		const offReady = window.novelive.on('creator.ready', load)
		const offDown = window.novelive.on('creator.down', () => {
			loadVersion++
			eventVersion.current++
			setSnapshotState(undefined)
			setFailure(undefined)
			setOffline(t('创作端已断开，等待重新连接。'))
		})
		void window.novelive.host.appState().then(
			(state) => {
				if (!active || loadVersion !== 0) return
				if (state.creator === 'ready') load()
				else if (state.creator !== 'starting') setOffline(t('创作端未连接。'))
			},
			(error) => {
				if (active) {
					setFailure(error)
					setOffline(undefined)
				}
			},
		)
		return () => {
			active = false
			pending?.cancel()
			offReady()
			offDown()
			offEvent()
		}
	}, [workId, applySnapshot])

	// 系列／卷归属来自共享书库（CON-1）：不再单独拉 library.list，
	// 卷合并等变更经事件订阅自动反映到页头。Agent 三件套（openAgent/
	// setAgentPosition/agentOpen）同样从壳层 context 读出、经本布局的
	// context 透传给子路由——useOutletContext 在子路由里只看得见本层。
	const outlet = useOutletContext<
		| {
				library?: LibraryStore
				agentOpen?: boolean
				openAgent?(sessionId?: string): void
				setAgentPosition?(position: CommandInput<'chat.send'>['position']): void
		  }
		| undefined
	>()
	const libraryWorks = outlet?.library?.works
	const libraryStatus = outlet?.library?.status
	useEffect(() => {
		if (libraryStatus !== 'ready') return
		const row = libraryWorks?.find((work) => work.workId === workId)
		setProject(
			(previous) => reconcileDeep(previous, row?.project) as typeof previous,
		)
		setReviewPending(row?.reviewPending ?? false)
		setLibraryMainVisual((previous) =>
			previous?.src === row?.mainVisual?.src &&
			previous?.version === row?.mainVisual?.version
				? previous
				: row?.mainVisual,
		)
	}, [workId, libraryWorks, libraryStatus])

	const run = useCallback(
		async <K extends ProductionAction>(
			command: K,
			input: CommandInput<K>,
		): Promise<CommandOutput<K> | false> => {
			// 同一个操作已在进行时忽略重入；不同操作并行不互相禁用（IPC-08）。
			const begun = pendingBegin(pendingRef.current, command)
			if (!begun.started) return false
			pendingRef.current = begun.set
			setPendingSet(begun.set)
			setActionError(undefined)
			const before = eventVersion.current
			try {
				const result: unknown = await window.novelive.call<K>(command, input)
					.promise
				const next: ProductionSnapshot | undefined =
					typeof result === 'object' && result !== null && 'phase' in result
						? (result as ProductionSnapshot)
						: before === eventVersion.current
							? await window.novelive.call('production.get', { workId }).promise
							: undefined
				if (next && eventVersion.current === before) applySnapshot(next)
				return result as CommandOutput<K>
			} catch (error) {
				// 操作失败只记录为操作级错误：页面渲染层就近 toast/行内呈现，
				// 绝不顶替整个页面快照（IPC-17）。
				setActionError({ command, error })
				return false
			} finally {
				const ended = pendingEnd(pendingRef.current, command)
				pendingRef.current = ended
				setPendingSet(ended)
			}
		},
		[workId, applySnapshot],
	)

	const clearActionError = useCallback(() => setActionError(undefined), [])
	// pending 的判定闭包挂在 pendingSet 上：只有操作进出进行中集合时
	// 才换引用，快照流本身不再连带整个 Outlet context 翻新。
	const pending = useCallback(
		(action: ProductionAction) => pendingSet.has(action),
		[pendingSet],
	)

	const snapshotSrc = snapshot?.visual?.mainVisual?.cachePath
	const snapshotVersion = snapshot?.visual?.mainVisual?.createdAt
	const mainVisual = useMemo(() => {
		const snapshotMainVisual =
			snapshotSrc !== undefined && snapshotVersion !== undefined
				? { src: snapshotSrc, version: snapshotVersion }
				: undefined
		return snapshotMainVisual &&
			(!libraryMainVisual ||
				snapshotMainVisual.version >= libraryMainVisual.version)
			? snapshotMainVisual
			: libraryMainVisual
	}, [snapshotSrc, snapshotVersion, libraryMainVisual])

	const context = useMemo(
		(): WorkProductionContext => ({
			snapshot: snapshot as ProductionSnapshot,
			project,
			run,
			actionError,
			clearActionError,
			pending,
			mainVisual,
			reviewPending,
			agentOpen: outlet?.agentOpen,
			openAgent: outlet?.openAgent,
			setAgentPosition: outlet?.setAgentPosition,
		}),
		[
			snapshot,
			project,
			run,
			actionError,
			clearActionError,
			pending,
			reviewPending,
			mainVisual,
			outlet?.agentOpen,
			outlet?.openAgent,
			outlet?.setAgentPosition,
		],
	)
	// 只有读取快照本身失败才顶替页面；操作失败一律不下沉到这里。
	const error = offline
		? { message: offline }
		: failure !== undefined && snapshot === undefined
			? humanize(failure)
			: undefined

	return (
		<>
			{error && (
				<Page title={t('制作提示')}>
					<ErrorNotice
						error={error}
						onRetry={snapshot ? undefined : retry}
						retryLabel={snapshot ? undefined : t('重新读取')}
					/>
				</Page>
			)}
			{snapshot ? (
				<Outlet context={context} />
			) : (
				!error && (
					<Page title={t('作品')}>
						{/* 冷启动不闪菊花：骨架摆出页头与章节列表的真实版面，
						    快照到达时不发生布局跳动。 */}
						<ProductionSkeleton />
					</Page>
				)
			)}
		</>
	)
}
