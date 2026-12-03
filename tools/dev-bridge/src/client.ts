import {
	type ClientFrame,
	type CommandError,
	creatorFrame,
	type HostState,
	isSoftTimeoutCommand,
	type Novelive,
	type NoveliveEvents,
	resolveSoftTimeoutMs,
} from '@novelive/creator/contract'
import type { HostFrame, HostMessage } from './frames'

const disconnected = {
	code: 'creator_down',
	message: '创作端未连接',
} satisfies CommandError

export function connectDevBridge({
	wsUrl = 'ws://localhost:8765',
	httpUrl = 'http://localhost:8766',
	prompt = () => window.prompt('请输入文件夹的绝对路径'),
} = {}) {
	const socket = new WebSocket(wsUrl)
	const bus = new EventTarget()
	let id = 0
	let state: HostState = {
		creator: 'starting',
		generation: 0,
		breakerOpen: false,
		logDir: '',
		homeDir: '',
	}
	const initial = Promise.withResolvers<void>()
	const pending = new Map<
		number,
		{
			resolve(value: unknown): void
			reject(error: CommandError): void
			soft?: { cancel(): void; dispose(): void }
		}
	>()
	/** 本代创作端是否已经报告过「响应异常缓慢」——每代只通知一次。 */
	let slowNotified = false
	const softTimeoutMs = resolveSoftTimeoutMs(
		typeof process === 'undefined' ? {} : process.env,
	)
	function notifySlow() {
		if (slowNotified) return
		slowNotified = true
		emit('creator.slow', { generation: state.generation })
	}
	const hostPending = new Map<
		number,
		{ resolve(): void; reject(error: Error): void }
	>()
	function emit<K extends keyof NoveliveEvents>(
		type: K,
		detail: NoveliveEvents[K],
	) {
		bus.dispatchEvent(new CustomEvent(type, { detail }))
	}
	function setState(next: HostState) {
		const previous = state
		state = next
		initial.resolve()
		if (
			previous.creator === 'ready' &&
			(next.creator !== 'ready' || next.generation !== previous.generation)
		) {
			for (const call of pending.values()) {
				call.soft?.dispose()
				call.reject(disconnected)
			}
			pending.clear()
			emit('creator.down', { generation: previous.generation })
		} else if (previous.creator === 'starting' && next.creator === 'failed') {
			emit('creator.down', { generation: next.generation })
		}
		if (
			next.creator === 'ready' &&
			(previous.creator !== 'ready' || previous.generation !== next.generation)
		) {
			slowNotified = false
			emit('creator.ready', { generation: next.generation })
		}
	}
	socket.addEventListener('close', () => {
		setState({ ...state, creator: 'down' })
		for (const call of hostPending.values())
			call.reject(new Error(disconnected.message))
		hostPending.clear()
	})
	socket.addEventListener('message', ({ data }) => {
		let frame: unknown
		try {
			frame = JSON.parse(data)
		} catch (error) {
			// A malformed server frame is dropped at this socket boundary;
			// anything that is not a JSON syntax error propagates.
			if (error instanceof SyntaxError) return
			throw error
		}
		if (creatorFrame.check(frame)) {
			if (frame.generation !== state.generation || state.creator !== 'ready')
				return
			if (frame.type === 'event') {
				emit('event', frame.envelope)
				return
			}
			const call = pending.get(frame.requestId)
			if (!call) return
			pending.delete(frame.requestId)
			call.soft?.dispose()
			if (frame.type === 'result') call.resolve(frame.result)
			else call.reject(frame.error)
			return
		}
		const host = frame as HostMessage | null
		if (host?.type === 'state') setState(host.state)
		if (host?.type === 'hostResult' || host?.type === 'hostError') {
			const call = hostPending.get(host.requestId)
			hostPending.delete(host.requestId)
			if (!call) return
			if (host.type === 'hostResult') call.resolve()
			else call.reject(new Error(host.message))
		}
	})

	async function hostCall(op: HostFrame['op']) {
		await initial.promise
		if (socket.readyState !== WebSocket.OPEN)
			throw new Error(disconnected.message)
		const requestId = ++id
		const { promise, resolve, reject } = Promise.withResolvers<void>()
		hostPending.set(requestId, { resolve, reject })
		socket.send(
			JSON.stringify({ type: 'host', op, requestId } satisfies HostFrame),
		)
		return promise
	}
	const api: Novelive = {
		call(command, payload) {
			const generation = state.generation
			const requestId = ++id
			const { promise, resolve, reject } = Promise.withResolvers<never>()
			if (state.creator !== 'ready') reject(disconnected)
			else {
				const entry: {
					resolve(value: unknown): void
					reject(error: CommandError): void
					soft?: { cancel(): void; dispose(): void }
				} = {
					resolve: (value) => resolve(value as never),
					reject,
				}
				pending.set(requestId, entry)
				// 快读命令的软超时（白名单见 creator/contract/slow.ts）：超过
				// 15 秒没有响应意味着创作端事件循环卡住；生成/导入/模型命令
				// 永远不进白名单。开发桥与桌面 preload 行为保持一致。
				if (isSoftTimeoutCommand(command)) {
					const timer = setTimeout(() => {
						if (!pending.delete(requestId)) return
						reject({
							code: 'creator_slow',
							message: '创作端响应异常缓慢',
						} as never)
						notifySlow()
					}, softTimeoutMs)
					entry.soft = {
						cancel: () => clearTimeout(timer),
						dispose: () => clearTimeout(timer),
					}
				}
				socket.send(
					JSON.stringify({
						type: 'call',
						generation,
						requestId,
						command,
						payload,
					} satisfies ClientFrame),
				)
			}
			return {
				promise,
				cancel() {
					const call = pending.get(requestId)
					if (generation !== state.generation || !call) return
					pending.delete(requestId)
					call.soft?.cancel()
					socket.send(
						JSON.stringify({
							type: 'cancel',
							generation,
							requestId,
						} satisfies ClientFrame),
					)
					reject({ code: 'cancelled', message: '已取消' })
				},
			}
		},
		on(event, handler) {
			const listener: EventListener = (message) =>
				handler((message as CustomEvent).detail)
			bus.addEventListener(event, listener)
			return () => bus.removeEventListener(event, listener)
		},
		resourceUrl: (path) =>
			`${httpUrl}/cache/${path.split('/').map(encodeURIComponent).join('/')}`,
		async pickFolder() {
			const path = prompt()?.trim()
			return path && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path) ? path : null
		},
		async pickFiles() {
			return (prompt() ?? '')
				.split(/[;\n]/)
				.map((path) => path.trim())
				.filter((path) => /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path))
		},
		host: {
			async appState() {
				await initial.promise
				return state
			},
			openLogDir: () => hostCall('openLogDir'),
			restartCreator: () => hostCall('restartCreator'),
		},
	}
	return { api, close: () => socket.close() }
}
