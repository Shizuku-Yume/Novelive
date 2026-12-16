import type { SpendGuard } from '../infra/usage'

export type ReplayMode = 'record' | 'replay' | 'strict'
export type ReplayFault =
	| 'midcut'
	| 'disconnect'
	| 'cancel'
	| 'http500'
	| 'bad-image'
export interface ReplayOptions {
	mode?: ReplayMode
	directory?: string
	fetch?: typeof globalThis.fetch
	case?: string
	tags?: readonly string[]
	fault?: ReplayFault
	delayMs?: number
	normalizeIds?: boolean
	rebindIds?: boolean
	reuseRecorded?: boolean
	reportMissing?: boolean
	ignoreRecordedFailures?: boolean
	spend?: SpendGuard
	/**
	 * Recording-harness CSV log path. When set, cassette recording appends
	 * one row per POST with the reserved/quoted token and image counts so
	 * the harness can account spend outside the app.
	 */
	usageCsv?: string
	onReplay?: (request: Request, response: Response) => Promise<void>
}
