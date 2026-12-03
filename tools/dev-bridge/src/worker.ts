import { parentPort, workerData } from 'node:worker_threads'
import { tsImport } from 'tsx/esm/api'

if (!parentPort) throw new Error('Creator must run in a worker')

const parent = parentPort

// DEVELOPMENT ONLY: the browser dev harness has no OS keychain, so the
// creator runs on an explicit development cipher (random key stored in
// plaintext inside the dev data directory — see dev-only-cipher.ts). We boot
// the creator in-process through its `startCreator` seam instead of the
// desktop `nl:secrets-init` utility-process handshake.
process.env.NL_CREATOR_ENTRY_NO_BOOT = '1'
process.env.NL_CREATOR_GENERATION = String(workerData)

const dataDir = process.env.NL_CREATOR_DATA_DIR
if (!dataDir) throw new Error('NL_CREATOR_DATA_DIR is required')

const { createDevOnlyCipher } = await tsImport(
	'./dev-only-cipher.ts',
	import.meta.url,
)
const { startCreator } = await tsImport(
	'../../../packages/creator/src/entry.ts',
	import.meta.url,
)

const { cipher } = await createDevOnlyCipher(dataDir)

function isTrashResult(data: unknown) {
	return (
		typeof data === 'object' &&
		data !== null &&
		'type' in data &&
		data.type === 'trashItemsResult'
	)
}

startCreator({
	generation: Number(process.env.NL_CREATOR_GENERATION),
	dataDir,
	cipher,
	// The dev data-dir key file is plaintext: secrets are obfuscated, not
	// protected by a keychain, so the settings page shows its warning.
	keychainAvailable: false,
	parentPort: {
		// The worker_threads parent channel is one flat message stream, so the
		// shim demultiplexes by payload shape — the exact distinction the
		// explicit seam methods exist for: a transferred MessagePort arrives
		// as the message payload itself and starts the creator, while the
		// `{type: 'shutdown'}` envelope is a plain data message asking for a
		// drained exit. Before the seam was explicit both registrations were
		// `once('message')` handlers forwarded as port transfers, so the
		// shutdown request was misrouted into the dead transfer closure and
		// the creator never exited.
		onPortTransfer: (
			listener: (message: {
				data: unknown
				ports: {
					on(
						event: 'message',
						listener: (message: { data: unknown }) => void,
					): void
					once(event: 'close', listener: () => void): void
					start(): void
					postMessage(frame: unknown): void
				}[]
			}) => void,
		) => {
			parent.once('message', (port) =>
				listener({
					data: null,
					ports: [
						{
							on: (
								_event: 'message',
								listener: (message: { data: unknown }) => void,
							) => port.on('message', (data: unknown) => listener({ data })),
							once: (event: 'close', listener: () => void) =>
								port.once(event, listener),
							start: () => port.start(),
							postMessage: (frame: unknown) => port.postMessage(frame),
						},
					],
				}),
			)
		},
		onShutdownRequest: (listener: (message: { data: unknown }) => void) => {
			parent.on('message', (data: unknown) => {
				// trashItemsResult 与 shutdown 共用同一条扁平消息流，按信封
				// 类型分流（与桌面端 electronParentPort 的同一约定）：回收站
				// 结果走 onTrashResult，其余进 shutdown 监听。
				if (isTrashResult(data)) return
				listener({ data })
			})
		},
		// 回收站结果由 dev 宿主即时作答（没有系统回收站，报错结果）——
		// 这条监听必须真的把消息交给 runtime，否则请求永远挂到 30 秒超时。
		onTrashResult: (listener: (data: unknown) => void) => {
			parent.on('message', (data: unknown) => {
				if (isTrashResult(data)) listener(data)
			})
		},
		postMessage: (message: unknown) => parent.postMessage(message),
	},
})
