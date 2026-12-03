import type {
	BibleChangedEvent,
	ChapterChangedEvent,
	EventEnvelope,
} from '../contract'

/**
 * Publish helpers for the work-scoped invalidation events. Every write path
 * (editor edits, proposal resolution, synthesis patch apply, asset keep,
 * preparation progress) calls these with the runtime's `publish` so open
 * surfaces reload from real data instead of going stale.
 */

type Publish = (envelope: EventEnvelope) => void

function envelope(
	workId: string,
	event: ChapterChangedEvent | BibleChangedEvent,
): EventEnvelope {
	return {
		scope: 'work',
		scopeId: workId,
		seq: 0,
		at: new Date().toISOString(),
		event,
	}
}

export function publishChapterChanged(
	publish: Publish,
	payload: ChapterChangedEvent['payload'],
) {
	publish(envelope(payload.workId, { type: 'chapter.changed', payload }))
}

export function publishBibleChanged(
	publish: Publish,
	payload: BibleChangedEvent['payload'],
) {
	publish(envelope(payload.workId, { type: 'bible.changed', payload }))
}
