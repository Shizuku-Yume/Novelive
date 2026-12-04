import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const directory = import.meta.dirname

/**
 * The journey spec replays three cassette families in one directory:
 * - this cassette (import + preparation incl. EPUB screening, writer/review,
 *   both chapters, candidate regeneration),
 * - the m1b-art catalogue (painter slots/audits, image generations/edits the
 *   art pipeline reuses byte-identically),
 * - the epub-synthetic classification rows are NOT needed: screening verdicts
 *   live in this cassette keyed to the journey book's real prompts.
 */
export async function combineJourneyCassettes(target: string) {
	const indexes = await Promise.all(
		[directory, join(directory, '../m1b-art')].map((dir) =>
			readFile(join(dir, 'cassette.jsonl'), 'utf8'),
		),
	)
	await writeFile(join(target, 'cassette.jsonl'), indexes.join('\n'))
}
