import { isIP } from 'node:net'

/** 连不上或服务短暂不可用、还没产出内容时，逐次多等一会儿再连，不把抖动推给创作者。 */
export const reconnectDelays = (
	process.env.NL_RECONNECT_MS ?? '500,2000,5000,12000,30000'
)
	.split(',')
	.map(Number)

/** 后台制作没人盯着：服务断几分钟也等它回来，不为此停下整本书。 */
export const patientDelays = process.env.NL_RECONNECT_MS
	? reconnectDelays
	: [...reconnectDelays, 60_000, 120_000, 300_000]

let reconnect: ReturnType<typeof Promise.withResolvers<void>> | undefined

export function setNetworkOnline(online: boolean): void {
	if (online) {
		const pending = reconnect
		reconnect = undefined
		pending?.resolve()
	} else {
		reconnect ??= Promise.withResolvers<void>()
	}
}

export async function waitForNetwork(baseUrl: string, signal?: AbortSignal) {
	if (!reconnect) return
	const host = new URL(baseUrl).hostname
	if (
		host === 'localhost' ||
		host.endsWith('.localhost') ||
		(isIP(host) === 4 && host.startsWith('127.')) ||
		host === '[::1]'
	)
		return
	while (reconnect) await waitUntil(reconnect.promise, signal)
}

export async function waitUntil(until: Promise<void>, signal?: AbortSignal) {
	if (!signal) return until
	signal.throwIfAborted()
	const { promise, reject } = Promise.withResolvers<void>()
	const cancel = () => reject(signal.reason)
	signal.addEventListener('abort', cancel, { once: true })
	try {
		await Promise.race([until, promise])
	} finally {
		signal.removeEventListener('abort', cancel)
	}
}
