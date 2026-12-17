import { isIP } from 'node:net'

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
