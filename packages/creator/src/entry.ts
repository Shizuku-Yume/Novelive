import assert from 'node:assert/strict'
import { setNetworkOnline } from './agent-runtime'
import { creatorCommandError } from './app/command-errors'
import { createCreatorRuntime } from './app/host'
import { type ConfigCipher, createAesGcmCipher } from './config'
import { type CreatorFrame, clientFrame, heartbeatIntervalMs } from './contract'

export type CreatorTransportPort = {
	on(event: 'message', listener: (message: { data: unknown }) => void): void
	once(event: 'close', listener: () => void): void
	start(): void
	postMessage(frame: unknown): void
}

/**
 * Electron parentPort-shaped channel to the host process. The two
 * registrations are distinct explicit methods — never overlapping
 * `once('message')` handlers: the port transfer carries a null payload plus
 * the transferred command port, while the shutdown request is a plain data
 * message, and hosts serving both over one channel (the dev bridge's worker
 * adapter) cannot tell them apart without inspecting the payload.
 */
export type CreatorParentPort = {
	/**
	 * Registers the one-shot listener for the command-port transfer: the
	 * host's `postMessage(null, [port])`, surfaced with the transferred
	 * ports. Electron delivers any number of data messages first; only the
	 * message carrying ports ends the wait.
	 */
	onPortTransfer(
		listener: (message: {
			data: unknown
			ports: CreatorTransportPort[]
		}) => void,
	): void
	/**
	 * Registers the listener for the host's shutdown request
	 * (`{type: 'shutdown', generation}`). Arrives after the port transfer,
	 * never before it.
	 */
	onShutdownRequest(listener: (message: { data: unknown }) => void): void
	/**
	 * Registers the listener for the host's trash replies
	 * (`{type: 'trashItemsResult', requestId, error?}`), answering the
	 * runtime's `trashItems` relay. Arrives after the port transfer.
	 */
	onTrashResult(listener: (data: unknown) => void): void
	postMessage(message: unknown): void
}

/**
 * Adapts an Electron `process.parentPort` to the creator seam: the port
 * transfer is the one message that carries ports; every other message is a
 * data message. Both registrations share one underlying message channel —
 * the adapter demultiplexes by payload shape, which is exactly what the
 * explicit seam methods spare every non-Electron host from reimplementing.
 */
export function electronParentPort(parent: {
	on(
		event: 'message',
		listener: (message: {
			data: unknown
			ports: CreatorTransportPort[]
		}) => void,
	): void
	postMessage(message: unknown): void
}): CreatorParentPort {
	let transferred = false
	const waiting: ((message: {
		data: unknown
		ports: CreatorTransportPort[]
	}) => void)[] = []
	const shutdownListeners: ((message: { data: unknown }) => void)[] = []
	const trashListeners: ((data: unknown) => void)[] = []
	parent.on('message', (message) => {
		if (!transferred) {
			if (!message.ports?.length) return
			transferred = true
			for (const listener of waiting.splice(0)) listener(message)
			return
		}
		for (const listener of shutdownListeners) listener(message)
		for (const listener of trashListeners) listener(message.data)
	})
	return {
		onPortTransfer(listener) {
			waiting.push(listener)
		},
		onShutdownRequest(listener) {
			shutdownListeners.push(listener)
		},
		onTrashResult(listener) {
			trashListeners.push(listener)
		},
		postMessage: (message) => parent.postMessage(message),
	}
}

export type StartCreatorOptions = {
	/** Creator generation stamped on every published frame. */
	generation: number
	/** Creator data directory (config store, project bindings, cache). */
	dataDir: string
	/**
	 * Cipher sealing config secrets, injected by the host. There is no
	 * default key anywhere in this package: the desktop utility process
	 * derives it from the `nl:secrets-init` handshake, non-Electron hosts
	 * (dev bridge, evaluation harness) pass an explicit development or test
	 * key.
	 */
	cipher: ConfigCipher
	/**
	 * Whether the OS keychain protects the data key. Surfaced to the UI as
	 * `secretStorage.protected`; false means secrets are only obfuscated.
	 */
	keychainAvailable: boolean
	/**
	 * Electron parentPort-shaped channel to the host process. Defaults to
	 * `process.parentPort` inside the utility process.
	 */
	parentPort?: CreatorParentPort
	/** Exits the process after a drained shutdown; defaults to process.exit. */
	exit?: (code: number) => void
}

/**
 * Wires the in-process creator runtime to the host transport. Startup order
 * is part of the contract: the parent first sends `nl:secrets-init` (the data
 * key never travels through env, argv or a plaintext file), then transfers
 * the command port. Nothing is served before the port arrives.
 */
export function startCreator(options: StartCreatorOptions) {
	const parent = options.parentPort ?? electronParentPort(process.parentPort)
	const { generation, dataDir, cipher, keychainAvailable } = options
	const exit = options.exit ?? ((code: number) => process.exit(code))
	assert(dataDir, 'Creator data directory is required')

	// 主进程的 trashItems 结果消息按 requestId 回到这里；先声明再被
	// runtime 的 trashItems 回调引用（回调在命令执行时才运行，不存在
	// 未初始化竞态）。
	let trashRequestSeq = 0
	const trashRequests = new Map<
		number,
		{ resolve(): void; reject(message: string): void }
	>()
	const runtime = createCreatorRuntime({
		dataDir,
		generation,
		cipher,
		keychainAvailable,
		onActive: (active) =>
			parent.postMessage({ type: 'production.active', generation, active }),
		trashItems: (paths) => {
			// 回收站只有主进程能进（Electron shell.trashItem）：创作端把请求
			// 转发给宿主，按 requestId 等一对一的结果消息。
			const { promise, resolve, reject } = Promise.withResolvers<void>()
			const requestId = ++trashRequestSeq
			const timer = setTimeout(() => {
				trashRequests.delete(requestId)
				reject(new Error('宿主进程没有回应回收站请求'))
			}, 30_000)
			trashRequests.set(requestId, {
				resolve: () => {
					clearTimeout(timer)
					resolve()
				},
				reject: (message) => {
					clearTimeout(timer)
					reject(new Error(message))
				},
			})
			parent.postMessage({
				type: 'trashItems',
				generation,
				requestId,
				paths,
			})
			return promise
		},
	})
	const { registry } = runtime
	parent.onTrashResult((data) => {
		const reply = data as {
			type?: unknown
			requestId?: unknown
			error?: unknown
		}
		if (
			reply?.type !== 'trashItemsResult' ||
			typeof reply.requestId !== 'number'
		)
			return
		const pending = trashRequests.get(reply.requestId)
		if (!pending) return
		trashRequests.delete(reply.requestId)
		if (typeof reply.error === 'string') pending.reject(reply.error)
		else pending.resolve()
	})

	parent.onPortTransfer(({ ports }) => {
		const [port] = ports
		runtime.attachEventSink((frame) => port.postMessage(frame))
		const pending = new Map<number, AbortController>()
		const requests = new Set<Promise<void>>()
		let draining: Promise<void> | undefined

		// 心跳：只要事件循环还在转动，每 heartbeatIntervalMs 向主进程报告
		// 一次。进程卡住（死锁、同步死循环）时心跳中断，主进程看门狗据此
		// 把「活着但没响应」映射到既有的崩溃重启路径。unref 让心跳本身
		// 不会拖住退出。注意心跳与命令处理共用这一个事件循环：任何同步
		// 区段都不得连续阻塞远超几秒（不变量见 contract/slow.ts），否则
		// 健康进程也会被看门狗误杀。
		const heartbeat = setInterval(() => {
			try {
				parent.postMessage({ type: 'heartbeat', generation })
			} catch {
				// 主进程已退出：心跳失败无需处理，进程马上会被收走。
			}
		}, heartbeatIntervalMs)
		heartbeat.unref()

		async function handle(data: unknown) {
			if (!clientFrame.check(data)) {
				console.error('Invalid creator command frame')
				return
			}
			if (data.generation !== generation) return
			if (data.type === 'network') {
				setNetworkOnline(data.online)
				return
			}
			const { requestId } = data
			if (data.type === 'cancel') {
				pending.get(requestId)?.abort()
				pending.delete(requestId)
				return
			}
			if (pending.has(requestId)) return
			const controller = new AbortController()
			pending.set(requestId, controller)
			let response: CreatorFrame
			try {
				const result = await registry.run(
					data.command,
					data.payload,
					controller.signal,
				)
				response = { type: 'result', generation, requestId, result }
			} catch (error) {
				const failure = creatorCommandError(error)
				if (
					data.command === 'production.get' &&
					failure.code === 'internal' &&
					error instanceof Error
				)
					console.error('production.get failed', {
						name: error.name,
						code: 'code' in error ? error.code : undefined,
						stack: error.stack
							?.split('\n')
							.filter((line) => line.startsWith('    at ')),
					})
				response = {
					type: 'error',
					generation,
					requestId,
					error: failure,
				}
			}
			if (!controller.signal.aborted) {
				pending.delete(requestId)
				port.postMessage(response)
			}
		}

		port.on('message', ({ data }) => {
			if (draining) return
			const request = handle(data).finally(() => requests.delete(request))
			requests.add(request)
		})
		function drain() {
			draining ??= shutdown()
			return draining
		}
		async function shutdown() {
			// 心跳在排空期间必须继续：排空是活的工作（生产会话要把付费的生成
			// 跑完才退出，可能持续几分钟），此时事件循环仍在转动——沉默反而
			// 会让任何看门狗式观察者把健康排空误读成卡死。心跳只在排空完成、
			// 进程真正收尾时停止；interval 是 unref 的，本身不会拖住退出。
			try {
				runtime.attachEventSink(undefined)
				for (const controller of pending.values()) controller.abort()
				pending.clear()
				await Promise.allSettled([...requests, runtime.shutdown()])
			} finally {
				clearInterval(heartbeat)
			}
			// 排空完成是启动 `ready` 的对称信号：进程宿主（桌面主进程）靠
			// utilityProcess 的 exit 事件观察死亡，但进程内嵌入方（单元测试、
			// 评估驱动）没有 exit 可看——它们判断「创作端已排空」只能靠帧。
			// 心跳在 finally 里已停，这是创作者生命周期里的最后一帧。
			try {
				parent.postMessage({ type: 'drained', generation })
			} catch {
				// 宿主已死：进程马上退出，最后一帧发不出去无所谓。
			}
		}
		port.once('close', () => void drain())
		parent.onShutdownRequest(({ data }) => {
			const shutdown = data as { type?: unknown; generation?: unknown }
			if (shutdown?.type !== 'shutdown' || shutdown.generation !== generation)
				return
			void drain().then(() => exit(0))
		})
		port.start()
		parent.postMessage({ type: 'ready', generation })
	})
}

function secretsInitError(detail: string): Error {
	return new Error(
		`Invalid nl:secrets-init handshake from the main process: ${detail}`,
	)
}

function validSecretsInit(data: unknown): {
	key: Uint8Array
	keychainAvailable: boolean
} {
	if (typeof data !== 'object' || data === null)
		throw secretsInitError('message is not an object')
	const { type, key, keychainAvailable } = data as {
		type?: unknown
		key?: unknown
		keychainAvailable?: unknown
	}
	if (type !== 'nl:secrets-init')
		throw secretsInitError(`unexpected type ${JSON.stringify(type)}`)
	// Structured-clone typing varies across transports (Buffer in the main
	// process arrives as Uint8Array in the utility process; foreign-realm
	// typed arrays fail `instanceof`), so validate structurally.
	if (!ArrayBuffer.isView(key) || !('length' in key) || key.length !== 32)
		throw secretsInitError('key must be a 32-byte Uint8Array')
	if (typeof keychainAvailable !== 'boolean')
		throw secretsInitError('keychainAvailable must be a boolean')
	// Copy into a fresh, independent array: the data key lives only in this
	// process's memory and must not alias a transport-owned buffer.
	return { key: new Uint8Array(key as Uint8Array), keychainAvailable }
}

// Desktop utility-process boot. The config store must not start before the
// main process hands over the data key — it is the first parentPort message,
// ahead of the command port transfer.
if (!process.env.NL_CREATOR_ENTRY_NO_BOOT) {
	const parent = process.parentPort
	const generation = Number(process.env.NL_CREATOR_GENERATION)
	const configuredDataDir = process.env.NL_CREATOR_DATA_DIR
	assert(configuredDataDir, 'Creator data directory is required')
	parent.once('message', ({ data }) => {
		const { key, keychainAvailable } = validSecretsInit(data)
		startCreator({
			generation,
			dataDir: configuredDataDir,
			cipher: createAesGcmCipher(key),
			keychainAvailable,
		})
	})
}
