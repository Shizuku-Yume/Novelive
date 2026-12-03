import {
	type CommandInput,
	type CommandOutput,
	type ProductionSnapshot,
	productionSnapshotEvent,
} from '@novelive/creator/contract'
import { useEffect, useRef, useState } from 'react'
import { Outlet, useOutletContext, useParams } from 'react-router-dom'
import { ErrorNotice, LoadingState } from '../../components/Feedback'
import { Page } from '../../components/Page'
import { formatChapterLabel } from '../../format/chapter'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import type { LibraryStore } from '../../shell/library-store'
import { pendingBegin, pendingEnd } from '../production/actions'

const t = scoped('work')

export type ProductionAction =
	| 'production.start'
	| 'production.confirmVisual'
	| 'production.continue'
	| 'production.stop'
	| 'production.prioritizeChapter'
	| 'production.unprioritizeChapter'
	| 'production.redoChapter'
	| 'production.pickAssetCandidate'
	| 'production.regenerateCandidates'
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
	/** 导入向导未完成核对且制作未开始（IMP-1）；书库与作品页都给回到核对的路。 */
	reviewPending?: boolean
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
	const [snapshot, setSnapshot] = useState<ProductionSnapshot>()
	const [project, setProject] = useState<WorkProductionContext['project']>()
	const [reviewPending, setReviewPending] = useState(false)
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
						setSnapshot(next)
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
				setSnapshot(event.payload)
				setFailure(undefined)
				setOffline(undefined)
			},
		)
		const offReady = window.novelive.on('creator.ready', load)
		const offDown = window.novelive.on('creator.down', () => {
			loadVersion++
			eventVersion.current++
			setSnapshot(undefined)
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
	}, [workId])

	// 系列／卷归属来自共享书库（CON-1）：不再单独拉 library.list，
	// 卷合并等变更经事件订阅自动反映到页头。
	const outlet = useOutletContext<{ library?: LibraryStore } | undefined>()
	useEffect(() => {
		if (outlet?.library?.status !== 'ready') return
		const row = outlet?.library?.works.find((work) => work.workId === workId)
		setProject(row?.project)
		setReviewPending(row?.reviewPending ?? false)
	}, [workId, outlet?.library, outlet?.library?.works, outlet?.library?.status])

	async function run<K extends ProductionAction>(
		command: K,
		input: CommandInput<K>,
	) {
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
			if (next && eventVersion.current === before) setSnapshot(next)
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
	}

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
				<Outlet
					context={
						{
							snapshot,
							project,
							run,
							actionError,
							clearActionError: () => setActionError(undefined),
							pending: (action: ProductionAction) => pendingSet.has(action),
							reviewPending,
						} satisfies WorkProductionContext
					}
				/>
			) : (
				!error && (
					<Page title={t('作品')}>
						<LoadingState text={t('正在读取制作状态…')} />
					</Page>
				)
			)}
		</>
	)
}
