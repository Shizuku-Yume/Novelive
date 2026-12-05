import type {
	CommandOutput,
	ProductionSnapshot,
} from '@novelive/creator/contract'
import { useCallback, useEffect, useRef, useState } from 'react'
import { type HumanizedError, humanizeError } from '../../format/errors'

export type WorkflowSummary =
	CommandOutput<'agentTrace.workflows'>['workflows'][number]
export type WorkflowDetail = Extract<
	CommandOutput<'agentTrace.workflow'>,
	{ found: true }
>
export type ItemDetail = Extract<
	CommandOutput<'agentTrace.item'>,
	{ found: true }
>
export type WorkflowStep = WorkflowDetail['steps'][number]
export type ItemSummary = WorkflowStep['items'][number]
export type TraceImage = ItemDetail['images'][number]
export type RunDetail = ItemDetail['runs'][number]

/**
 * 运行记录页的数据流：agentTrace.workflows 列表 + 选中执行的
 * agentTrace.workflow 详情 + 检查器的 agentTrace.item。
 * 事件驱动刷新：preparation/chapter 制作流水线的快照与步骤终态走
 * production.snapshot / production.chapterRecord（后者在 chapterRecord 之外
 * 另发快照），agent 工作流走 chat.job，redraw/rewrite 动作走 action.progress
 * 与 production.snapshot；全部按 300ms 尾沿合并。进行中时保留一条 4 秒兜底
 * 轮询（事件丢失或上游实现变动的最后防线），空闲（无 running）立即停。
 * 过期请求一律取消，重取期间保留旧数据在屏（无加载闪烁）。
 */

const REFRESH_EVENTS: Record<string, true> = {
	'production.snapshot': true,
	'production.chapterRecord': true,
	'bible.changed': true,
	'chat.job': true,
	'action.progress': true,
}

function subscribeWorkEvents(workId: string, handler: () => void): () => void {
	let timer: number | undefined
	return window.novelive.on('event', (envelope) => {
		if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
		if (!REFRESH_EVENTS[envelope.event.type]) return
		if (timer !== undefined) return
		timer = window.setTimeout(() => {
			timer = undefined
			handler()
		}, 300)
	})
}

/**
 * 唯一的兜底轮询：任一订阅查询仍标记 running 时每 4 秒重取一遍三者，
 * 事件通道已覆盖所有 settle/进度路径，这只是事件丢失时的最后防线；
 * 没有进行中的执行（idle）时立即停，不在后台空转。
 */
export function useRunsFallbackPoll(
	running: boolean,
	refresh: () => void,
): void {
	useEffect(() => {
		if (!running) return
		const timer = window.setInterval(refresh, 4000)
		return () => window.clearInterval(timer)
	}, [running, refresh])
}

type CallHandle<T> = { promise: Promise<T>; cancel(): void }

/**
 * 带取消与代际守卫的查询：`fetcher` 必须由调用方用 useCallback 按查询
 * 参数键住——它的身份变化就是重取信号。过期应答被代际计数丢弃，
 * 卸载与重取前取消在途请求。
 */
function useRefreshableQuery<T>(
	fetcher: () => CallHandle<T>,
	onResult: (result: T) => void,
	onFailure?: (cause: unknown) => void,
) {
	const generation = useRef(0)
	const inFlight = useRef<CallHandle<T> | undefined>(undefined)
	const fetcherRef = useRef(fetcher)
	fetcherRef.current = fetcher
	const resultRef = useRef(onResult)
	resultRef.current = onResult
	const failureRef = useRef(onFailure)
	failureRef.current = onFailure

	const query = useCallback(() => {
		const current = ++generation.current
		inFlight.current?.cancel()
		const request = fetcherRef.current()
		inFlight.current = request
		void request.promise.then(
			(result) => {
				if (generation.current !== current) return
				resultRef.current(result)
			},
			(cause: unknown) => {
				if (generation.current !== current) return
				failureRef.current?.(cause)
			},
		)
		return request
	}, [])

	// fetcher 身份变化（= 查询参数变化）即重取；卸载时取消在途请求。
	// biome-ignore lint/correctness/useExhaustiveDependencies: fetcher 就是重取信号本身
	useEffect(() => {
		query()
		return () => {
			generation.current++
			inFlight.current?.cancel()
		}
	}, [query, fetcher])

	return query
}

/** 执行列表的数据面：分页游标、首读错误与后台刷新全部收敛在这一个形状里。 */
export interface WorkflowListState {
	workflows: WorkflowSummary[]
	cursor: string | undefined
	loaded: boolean
	failure: HumanizedError | undefined
	loadingMore: boolean
	/** 列表里有 running 执行：驱动 RunsPage 的统一兜底轮询。 */
	hasRunning: boolean
	loadMore(): void
	refresh(): void
}

export function useWorkflowList({
	workId,
	kind,
	status,
}: {
	workId: string
	kind?: WorkflowSummary['kind']
	status?: WorkflowSummary['status']
}): WorkflowListState {
	const [workflows, setWorkflows] = useState<WorkflowSummary[]>([])
	const [cursor, setCursor] = useState<string | undefined>()
	const [loaded, setLoaded] = useState(false)
	const [failure, setFailure] = useState<HumanizedError>()
	const pages = useRef(0)

	const fetcher = useCallback(
		() =>
			window.novelive.call('agentTrace.workflows', {
				workId,
				...(kind ? { kind } : {}),
				...(status ? { status } : {}),
				limit: 50,
			}),
		[workId, kind, status],
	)

	const query = useRefreshableQuery(
		fetcher,
		(result) => {
			pages.current = 1
			setWorkflows(result.workflows)
			setCursor(result.cursor)
			setLoaded(true)
			setFailure(undefined)
		},
		(cause) => {
			// 后台刷新失败不顶替已有列表；首次读取失败才进入错误态。
			setLoaded((loadedNow) => {
				if (!loadedNow) setFailure(humanizeError(cause))
				return loadedNow
			})
		},
	)

	// 事件尾沿合并刷新（覆盖 preparation/chapter/agent/redraw 全部事件源）；
	// 进行中兜底轮询收敛在 RunsPage 的 useRunsFallbackPoll（三者共用一条）。
	useEffect(() => subscribeWorkEvents(workId, query), [workId, query])
	const hasRunning = workflows.some((workflow) => workflow.status === 'running')

	const [loadingMore, setLoadingMore] = useState(false)
	const loadMore = useCallback(() => {
		if (!cursor || loadingMore) return
		setLoadingMore(true)
		const page = ++pages.current
		const request = window.novelive.call('agentTrace.workflows', {
			workId,
			...(kind ? { kind } : {}),
			...(status ? { status } : {}),
			cursor,
			limit: 50,
		})
		void request.promise.then(
			(result) => {
				// 只拼接仍然是当前页的应答：期间发生了刷新（pages 归零）就丢弃。
				if (pages.current !== page) return
				setWorkflows((current) => {
					const seen = new Set(current.map((item) => item.workflowKey))
					return [
						...current,
						...result.workflows.filter((item) => !seen.has(item.workflowKey)),
					]
				})
				setCursor(result.cursor)
				setLoadingMore(false)
			},
			() => setLoadingMore(false),
		)
	}, [cursor, loadingMore, workId, kind, status])

	return {
		workflows,
		cursor,
		loaded,
		failure,
		loadingMore,
		hasRunning,
		loadMore,
		refresh: query,
	}
}

export function useWorkflowDetail(workId: string, workflowKey: string | null) {
	const [detail, setDetail] = useState<WorkflowDetail | undefined>()
	const [missing, setMissing] = useState(false)
	const [failure, setFailure] = useState<HumanizedError>()
	const [loaded, setLoaded] = useState(false)

	const fetcher = useCallback(
		() =>
			workflowKey
				? window.novelive.call('agentTrace.workflow', {
						workId,
						workflowKey,
					})
				: { promise: new Promise<never>(() => {}), cancel: () => {} },
		[workId, workflowKey],
	)

	const query = useRefreshableQuery(
		fetcher,
		(result) => {
			if (result.found) {
				setDetail(result)
				setMissing(false)
			} else {
				setDetail(undefined)
				setMissing(true)
			}
			setLoaded(true)
			setFailure(undefined)
		},
		(cause) => {
			setLoaded((loadedNow) => {
				if (!loadedNow) setFailure(humanizeError(cause))
				return loadedNow
			})
		},
	)

	useEffect(() => {
		if (!workflowKey) return
		return subscribeWorkEvents(workId, query)
	}, [workId, workflowKey, query])

	// 事件已驱动刷新；running 只上报给 RunsPage 的统一兜底轮询，
	// 本 hook 不再自挂 interval。
	const running = detail?.summary.status === 'running'

	// 切换执行时保留旧详情在屏直到新数据到达（无闪烁），
	// 但 missing/failure 属于上一次的身份，切换时立即失效。
	// biome-ignore lint/correctness/useExhaustiveDependencies: 只在身份切换时复位
	useEffect(() => {
		setMissing(false)
		setFailure(undefined)
		setLoaded(false)
	}, [workflowKey])

	return { detail, missing, failure, loaded, running, refresh: query }
}

export function useItemDetail(
	workId: string,
	workflowKey: string | null,
	itemKey: string | null,
) {
	const [detail, setDetail] = useState<ItemDetail | undefined>()
	const [missing, setMissing] = useState(false)
	const [failure, setFailure] = useState<HumanizedError>()
	const [loaded, setLoaded] = useState(false)

	const fetcher = useCallback(
		() =>
			workflowKey && itemKey
				? window.novelive.call('agentTrace.item', {
						workId,
						workflowKey,
						itemKey,
					})
				: { promise: new Promise<never>(() => {}), cancel: () => {} },
		[workId, workflowKey, itemKey],
	)

	const query = useRefreshableQuery(
		fetcher,
		(result) => {
			if (result.found) {
				setDetail(result)
				setMissing(false)
			} else {
				setDetail(undefined)
				setMissing(true)
			}
			setLoaded(true)
			setFailure(undefined)
		},
		(cause) => {
			setLoaded((loadedNow) => {
				if (!loadedNow) setFailure(humanizeError(cause))
				return loadedNow
			})
		},
	)

	useEffect(() => {
		if (!workflowKey || !itemKey) return
		return subscribeWorkEvents(workId, query)
	}, [workId, workflowKey, itemKey, query])

	// 事件已驱动刷新；running 只上报给 RunsPage 的统一兜底轮询，
	// 本 hook 不再自挂 interval。
	const running = detail?.item.status === 'running'

	// biome-ignore lint/correctness/useExhaustiveDependencies: 只在身份切换时复位
	useEffect(() => {
		setDetail(undefined)
		setMissing(false)
		setFailure(undefined)
		setLoaded(false)
	}, [workflowKey, itemKey])

	return { detail, missing, failure, loaded, running, refresh: query }
}

export type { ProductionSnapshot }
