import type { StageSnapshot, WorkProgress } from '@novelive/format/playback'

export type {
	LegacySaveGroup,
	ProgressMigrationInput,
	ProgressMigrationResult,
	SaveEntry,
	SaveSlot,
	WorkProgress,
} from '@novelive/format/playback'

export const corruptProgressMarker = 'NOVELIVE_CORRUPT_PROGRESS'

export const historyLimit = 200
export const saveThumbnail = {
	width: 480,
	height: 270,
	mime: 'image/webp',
} as const

export interface PlaybackHistory {
	entries: readonly StageSnapshot[]
	cursor: number | null
}

export type PlaybackMode = 'main' | 'reread'

export interface ProgressStore {
	load(workId: string): Promise<WorkProgress | null>
	save(workId: string, progress: WorkProgress): Promise<void>
}
