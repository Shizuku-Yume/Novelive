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
			parent.on('message', (data: unknown) => listener({ data }))
		},
		postMessage: (message: unknown) => parent.postMessage(message),
	},
})
