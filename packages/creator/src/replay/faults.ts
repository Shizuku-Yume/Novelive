import { setTimeout } from 'node:timers/promises'
import { isResponsesTerminal } from '../infra/usage'
import type { ReplayFault } from './types'

export function terminalSse(bytes: Buffer) {
	const lines = bytes.toString('utf8').split(/\r\n|[\r\n]/)
	let event = ''
	let data: string[] = []
	for (const line of lines.slice(0, -1)) {
		if (!line) {
			const payload = data.join('\n')
			if (
				payload === '[DONE]' ||
				(data.length > 0 &&
					(event === 'message_stop' || isResponsesTerminal(event)))
			)
				return true
			if (payload) {
				try {
					if (isResponsesTerminal(JSON.parse(payload)?.type)) return true
				} catch (error) {
					// A non-JSON payload cannot terminate a recording.
					if (!(error instanceof SyntaxError)) throw error
				}
			}
			event = ''
			data = []
		} else if (line.startsWith('event:')) {
			event = line.slice(6).replace(/^ /, '')
		} else if (line.startsWith('data:')) {
			data.push(line.slice(5).replace(/^ /, ''))
		}
	}
	return false
}

export function replayBody(
	bytes: Uint8Array,
	signal: AbortSignal,
	fault?: ReplayFault,
	delayMs = 0,
) {
	const cutoff = Math.max(1, Math.floor(bytes.length / 2))
	const end =
		fault === 'midcut' || fault === 'disconnect' ? cutoff : bytes.length
	let offset = 0
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			signal.throwIfAborted()
			if (delayMs) await setTimeout(delayMs, undefined, { signal })
			if (fault === 'cancel')
				throw new DOMException('Replay cancelled', 'AbortError')
			if (offset >= Math.min(end, bytes.length)) {
				if (fault === 'disconnect')
					throw new TypeError('Replay connection dropped')
				controller.close()
				return
			}
			const line = bytes.indexOf(10, offset)
			const next = Math.min(
				end,
				offset + 1024,
				line === -1 ? bytes.length : line + 1,
			)
			controller.enqueue(bytes.slice(offset, next))
			offset = next
		},
	})
}

export function corruptImage(bytes: Uint8Array): Uint8Array {
	const invalid = Buffer.from('invalid image data')
	let envelope: unknown
	try {
		envelope = JSON.parse(Buffer.from(bytes).toString('utf8'))
	} catch (error) {
		// A non-JSON body is replaced with opaque invalid image bytes.
		if (!(error instanceof SyntaxError)) throw error
		return invalid
	}
	if (
		!envelope ||
		typeof envelope !== 'object' ||
		!('data' in envelope) ||
		!Array.isArray(envelope.data)
	)
		return bytes
	const corrupt = invalid.toString('base64')
	let changed = false
	for (const image of envelope.data) {
		if (image && typeof image.b64_json === 'string') {
			image.b64_json = corrupt
			changed = true
		}
	}
	return changed ? Buffer.from(JSON.stringify(envelope)) : bytes
}
