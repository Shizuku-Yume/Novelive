import assert from 'node:assert/strict'
import { type CreatorFrame, clientFrame, creatorCommandError } from './contract'
import { createCreatorRuntime } from './runtime'

const parent = process.parentPort
const generation = Number(process.env.NL_CREATOR_GENERATION)
const configuredDataDir = process.env.NL_CREATOR_DATA_DIR
assert(configuredDataDir, 'Creator data directory is required')

const runtime = createCreatorRuntime({
	dataDir: configuredDataDir,
	generation,
	onActive: (active) =>
		parent.postMessage({ type: 'production.active', generation, active }),
})
const { registry } = runtime

parent.once('message', ({ ports }) => {
	const [port] = ports
	runtime.attachEventSink((frame) => port.postMessage(frame))
	const pending = new Map<number, AbortController>()
	const requests = new Set<Promise<void>>()
	let draining: Promise<void> | undefined

	async function handle(data: unknown) {
		if (!clientFrame.check(data)) {
			console.error('Invalid creator command frame')
			return
		}
		if (data.generation !== generation) return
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
		runtime.attachEventSink(undefined)
		for (const controller of pending.values()) controller.abort()
		pending.clear()
		await Promise.allSettled([...requests, runtime.shutdown()])
	}
	port.once('close', () => void drain())
	parent.once('message', ({ data }) => {
		if (data?.type !== 'shutdown' || data.generation !== generation) return
		void drain().then(() => process.exit(0))
	})
	port.start()
	parent.postMessage({ type: 'ready', generation })
})
