import type { SourceIndex } from '../source-index'
import { excerpt } from './fingerprint'
import type { SynthesisFailure } from './patch-filter'

/**
 * Source-paragraph evidence access for volume synthesis: excerpt reads and
 * deterministic dialogue attribution. A failed read never aborts the volume —
 * it is recorded once per entity/chapter/paragraph as a typed `source-read`
 * failure on the synthesis result, and the unit continues without the text.
 */

export type SourceEvidence = {
	read: (entityId: string, chapterId: string, paragraphId: string) => string
	readRaw: (entityId: string, chapterId: string, paragraphId: string) => string
	failures: SynthesisFailure[]
}

export function createSourceEvidence(
	index: SourceIndex,
	workId: string,
): SourceEvidence {
	const failures: SynthesisFailure[] = []
	const recorded = new Set<string>()
	const record = (
		entityId: string,
		chapterId: string,
		paragraphId: string,
		error: unknown,
	) => {
		const key = `${entityId}\0${chapterId}\0${paragraphId}`
		if (recorded.has(key)) return
		recorded.add(key)
		failures.push({
			entityId,
			kind: 'source-read',
			status: 'failed',
			reason: `${chapterId} ${paragraphId}: ${error instanceof Error ? error.message : String(error)}`,
		})
	}
	const rows = (chapterId: string, paragraphId: string) =>
		index.read(workId, chapterId, paragraphId, paragraphId)
	return {
		failures,
		read: (entityId, chapterId, paragraphId) => {
			try {
				const result = rows(chapterId, paragraphId)
				return result[0] ? excerpt(result[0].text) : ''
			} catch (error) {
				record(entityId, chapterId, paragraphId, error)
				return ''
			}
		},
		readRaw: (entityId, chapterId, paragraphId) => {
			try {
				return rows(chapterId, paragraphId)[0]?.text ?? ''
			} catch (error) {
				record(entityId, chapterId, paragraphId, error)
				return ''
			}
		},
	}
}

type DialogueSeed = {
	id: string
	kind: string
	name: string
	aliases: string[]
	evidence: readonly { chapterId: string; paragraphId: string }[]
}

/**
 * Dialogue attribution, deterministic: a paragraph is attributed to a
 * character when one of the entity's labels opens it (the ubiquitous
 * 名字：「…」 / Name: "…" fiction layout). Counting labelled lines per
 * seed is the 台词量 signal of step 3 — crude but deterministic, and only
 * ever a tiebreaker inside the score.
 */
export function countDialogueLines(
	seeds: readonly DialogueSeed[],
	existingEntityKeys: ReadonlySet<string>,
	evidence: SourceEvidence,
): Map<string, number> {
	const dialogueLinesBySeed = new Map<string, number>()
	const counted = new Set<string>()
	for (const seed of seeds) {
		if (
			seed.kind !== 'character' ||
			existingEntityKeys.has(`${seed.kind}:${seed.id}`)
		)
			continue
		const labels = [seed.name, ...seed.aliases]
			.map((label) => label.trim())
			.filter(Boolean)
		if (!labels.length) continue
		let lines = 0
		for (const ref of seed.evidence) {
			const key = `${seed.id}\0${ref.chapterId}\0${ref.paragraphId}`
			if (counted.has(key)) continue
			counted.add(key)
			const text = evidence.readRaw(seed.id, ref.chapterId, ref.paragraphId)
			const opener = text.replace(/^[\s\u3000]+/u, '').slice(0, 48)
			if (
				labels.some(
					(label) =>
						opener.startsWith(`${label}：`) ||
						opener.startsWith(`${label}:`) ||
						opener.startsWith(`${label}「`) ||
						opener.startsWith(`${label}"`) ||
						opener.startsWith(`${label} "`),
				)
			)
				lines++
		}
		dialogueLinesBySeed.set(seed.id, lines)
	}
	return dialogueLinesBySeed
}
