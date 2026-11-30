import {
	type ClientFrame,
	type CreatorFrame,
	clientFrame,
	type HostState,
} from '@novelive/creator/contract'

export function decodeClientFrame(json: string): ClientFrame | undefined {
	let input: unknown
	try {
		input = JSON.parse(json)
	} catch (error) {
		// Malformed JSON from the websocket peer is expected input noise and
		// decodes to no frame; anything else propagates.
		if (error instanceof SyntaxError) return undefined
		throw error
	}
	return clientFrame.check(input) ? input : undefined
}

export function encodeCreatorFrame(frame: CreatorFrame): string {
	return JSON.stringify(frame)
}

export type HostFrame = {
	type: 'host'
	op: 'openLogDir' | 'restartCreator'
	requestId: number
}

export type HostMessage =
	| { type: 'state'; state: HostState }
	| { type: 'hostResult'; requestId: number }
	| { type: 'hostError'; requestId: number; message: string }
