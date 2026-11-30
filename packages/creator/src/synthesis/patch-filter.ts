import type { BiblePatch, GlossaryPatch } from '@novelive/format/model'
import { normalizeLabel } from './cluster'
import type { Bible } from './patch/read'
import { PatchValidationError, validatePatch } from './patch/validate'

/**
 * Per-item validation filtering (partial synthesis): when the combined patch
 * fails validatePatch, strip the offending items indicated by the error and
 * revalidate, for a bounded number of rounds. Items rejected here never enter
 * the bible. This replaces the removed all-or-nothing throw: one bad item must
 * not block publication of everything else.
 */

export type SynthesisFailure = {
	entityId: string
	kind: string
	status: string
	reason: string
}

/**
 * Deterministic glossary dedupe (carried over from the deleted consolidate
 * stage): terms collapse on the NFKC-normalized `[original, written,
 * pronunciation]` spelling key; entries whose id already lives in the bible
 * pass through untouched (they are updates, not candidates), exact
 * re-spellings of existing terms are dropped, and duplicates merge their
 * notes.
 */
export function deduplicateNewTerms(
	glossary: GlossaryPatch,
	existing: GlossaryPatch,
): GlossaryPatch {
	const key = ({ original, written, pronunciation }: GlossaryPatch[number]) =>
		JSON.stringify([
			original.normalize('NFKC').trim(),
			written.normalize('NFKC').trim(),
			pronunciation?.normalize('NFKC').trim() ?? '',
		])
	const existingIds = new Set(existing.map(({ id }) => id))
	const existingSpellings = new Set(existing.map(key))
	const result: GlossaryPatch = []
	const grouped = new Map<string, { index: number; notes: Set<string> }>()
	for (const term of glossary) {
		if (existingIds.has(term.id)) {
			result.push(term)
			continue
		}
		const name = key(term)
		if (existingSpellings.has(name)) continue
		const prior = grouped.get(name)
		if (!prior) {
			grouped.set(name, {
				index: result.length,
				notes: new Set(term.note ? [term.note] : []),
			})
			result.push(term)
		} else if (term.note && !prior.notes.has(term.note)) {
			prior.notes.add(term.note)
			result[prior.index] = {
				...result[prior.index],
				note: [...prior.notes].join('\n\n'),
			}
		}
	}
	return result
}

export function relationDedupeKey(
	from: string,
	to: string,
	description: string,
): string {
	const [a, b] = from <= to ? [from, to] : [to, from]
	const normalized =
		normalizeLabel(description) || description.normalize('NFKC').trim()
	return `${a}\0${b}\0${normalized}`
}

export function uniqueVolumeId(
	base: string,
	volumeId: string,
	used: Set<string>,
): string {
	if (!used.has(base)) {
		used.add(base)
		return base
	}
	const namespaced = `${base}-${volumeId}`
	let candidate = namespaced
	let suffix = 2
	while (used.has(candidate)) candidate = `${namespaced}-${suffix++}`
	used.add(candidate)
	return candidate
}

export function filterValidPatchItems(
	volumeId: string,
	bible: Bible,
	patch: BiblePatch,
	glossary: GlossaryPatch,
	chapters: ReadonlySet<string>,
	seriesChapters: ReadonlySet<string>,
	incremental: boolean,
): { patch: BiblePatch; failures: SynthesisFailure[] } {
	let current = patch
	const failures: SynthesisFailure[] = []
	const strip = (
		keep: (item: BiblePatch[number]) => boolean,
		reason: string,
	) => {
		const next: BiblePatch = []
		for (const item of current) {
			if (keep(item)) next.push(item)
			else
				failures.push({
					entityId: item.entry.id,
					kind: item.kind,
					status: 'filtered',
					reason,
				})
		}
		const removed = next.length !== current.length
		current = next
		return removed
	}
	for (let rounds = 0; rounds < 8; rounds++) {
		try {
			validatePatch(
				bible,
				current,
				glossary,
				chapters,
				seriesChapters,
				incremental,
			)
			return { patch: current, failures }
		} catch (error) {
			if (!(error instanceof PatchValidationError)) throw error
			const message = error.message
			const reference =
				/^Unknown (?:character|relation|location|timeline|foreshadowing|style) reference: (.+)$/.exec(
					message,
				)
			const chapterRef = /^Unknown chapter reference: (.+)$/.exec(message)
			let removed = false
			if (reference) {
				const id = reference[1]
				removed = strip((item) => {
					if (item.entry.id === id) return false
					if (
						item.kind === 'relation' &&
						(item.entry.from === id || item.entry.to === id)
					)
						return false
					if (item.kind === 'character')
						return !(item.entry.addresses ?? []).some(
							(address) => address.speakerId === id,
						)
					return true
				}, message)
			} else if (chapterRef) {
				const id = chapterRef[1]
				removed = strip((item) => {
					const entry = item.entry
					if (entry.firstSeenChapter === id || entry.revealedChapter === id)
						return false
					if (item.kind === 'timeline' && item.entry.chapterId === id)
						return false
					if (
						item.kind === 'foreshadowing' &&
						(item.entry.plantedChapter === id ||
							item.entry.resolvedChapter === id)
					)
						return false
					if (
						'changes' in entry &&
						(entry.changes ?? []).some((change) => change.chapterId === id)
					)
						return false
					if (
						item.kind === 'character' &&
						(item.entry.knows ?? []).some((fact) => fact.chapterId === id)
					)
						return false
					if (
						item.kind === 'character' &&
						(item.entry.costumes ?? []).some(
							(costume) => costume.fromChapter === id,
						)
					)
						return false
					return true
				}, message)
			} else if (message === 'Incremental synthesis cannot delete entries') {
				removed = strip((item) => item.op !== 'delete', message)
			}
			if (!removed) {
				failures.push({
					entityId: volumeId,
					kind: 'volume-patch',
					status: 'failed',
					reason: message,
				})
				return { patch: [], failures }
			}
		}
	}
	try {
		validatePatch(
			bible,
			current,
			glossary,
			chapters,
			seriesChapters,
			incremental,
		)
		return { patch: current, failures }
	} catch (error) {
		if (!(error instanceof PatchValidationError)) throw error
		failures.push({
			entityId: volumeId,
			kind: 'volume-patch',
			status: 'failed',
			reason: error.message,
		})
		return { patch: [], failures }
	}
}
