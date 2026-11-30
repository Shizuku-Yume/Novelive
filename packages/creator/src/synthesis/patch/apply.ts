import { isDeepStrictEqual } from 'node:util'
import {
	type BiblePatch,
	type Character,
	formatVersion,
	type GlossaryPatch,
	type ProjectDocument,
	projectFiles,
	type Relation,
} from '@novelive/format/model'
import {
	withResourceLock,
	writeAuditedFiles,
} from '../../editor/history/storage'
import { encodeProjectDocument, type Project } from '../../project'
import {
	changesOf,
	type Entry,
	existingHistory,
	type History,
	merge,
	normalizeHistory,
	type Patch,
	unique,
} from './merge'
import {
	type Bible,
	existing,
	readCommittedBible,
	readSeriesBible,
} from './read'

/**
 * Patch application: under the bible resource lock, merge the validated
 * candidate patch into the committed bible, consolidate repeated-item groups,
 * reject reference-dangling proposals into conflict review, and persist the
 * per-entry collection files as one audited write batch.
 */

type Collection<T> = { formatVersion: typeof formatVersion; entries: T[] }
const scope = { level: 'series' } as const
const deletion = 'Proposed deletion of a confirmed entry'
const difference = 'Proposed fields differ from the confirmed entry'

type PatchResult = {
	conflicts: BiblePatch
	glossaryConflicts: GlossaryPatch
	consolidated: Map<Patch, Patch | null>
}

export function applyPatches(
	project: Project,
	patch: BiblePatch,
	glossary: GlossaryPatch,
	chapters: ReadonlySet<string>,
	seriesChapters = chapters,
	stage?: (
		bible: Bible,
		result: PatchResult,
		files: Map<string, string>,
		persistedBible: Bible,
	) => (() => void) | undefined,
) {
	return withResourceLock(project, 'bible', async () => {
		const { published, files, ...result } = await applyCurrentPatches(
			project,
			await readCommittedBible(project),
			patch,
			glossary,
			chapters,
			seriesChapters,
		)
		const record = stage?.(
			published,
			result,
			files,
			await readSeriesBible(project, files),
		)
		if (files.size || record)
			await writeAuditedFiles(project, files, record ?? (() => {}))
		return result
	})
}

async function applyCurrentPatches(
	project: Project,
	bible: Bible,
	patch: BiblePatch,
	glossary: GlossaryPatch,
	chapters: ReadonlySet<string>,
	seriesChapters = chapters,
): Promise<PatchResult & { published: Bible; files: Map<string, string> }> {
	const chapterOrder = new Map(
		Array.from(seriesChapters, (id, index) => [id, index]),
	)
	const conflicts: BiblePatch = []
	const glossaryConflicts: GlossaryPatch = []
	const pending: (() => Promise<void>)[] = []
	const files = new Map<string, string>()
	const characterDeletions: (() => Promise<void>)[] = []
	const removedCharacters = new Set<string>()
	const accepted = new Set<Patch>()
	const consolidated = new Map<Patch, Patch | null>()
	const published = structuredClone(bible)
	let survivingCharacters = bible.character
	let survivingRelations = bible.relation
	const write = async <T>(
		file: ProjectDocument<Collection<T>>,
		entries: T[],
	) => {
		const original = await existing(() => project.read(file))
		files.set(
			file.path,
			encodeProjectDocument(file, { ...original, formatVersion, entries }),
		)
	}
	async function apply<E extends Entry>(
		kind: Patch['kind'],
		original: E[],
		persist: (entries: NoInfer<E>[], ids: Set<string>) => Promise<void>,
	) {
		const entries = new Map(original.map((entry) => [entry.id, entry]))
		const histories = new Map<string, History>()
		const changed = new Set<string>()
		const deferred = new Map<string, Patch[]>()
		const deleted = new Map<string, Patch>()
		const rejectDeferred = (id: string, reason: string) => {
			for (const item of deferred.get(id) ?? []) {
				conflicts.push({
					...item,
					entry: { ...item.entry, status: 'candidate', conflict: reason },
				} as Patch)
			}
			deferred.delete(id)
		}
		const applyItem = (item: Patch) => {
			const id = item.entry.id
			const current = entries.get(id)
			if (item.op === 'delete') {
				rejectDeferred(
					id,
					'Entry was deleted before its update could be applied',
				)
				if (current?.status === 'confirmed')
					conflicts.push({
						...item,
						entry: { ...item.entry, status: 'candidate', conflict: deletion },
					} as Patch)
				else if (
					current?.firstSeenChapter &&
					chapters.has(current.firstSeenChapter)
				) {
					entries.delete(current.id)
					deleted.set(id, item)
					histories.delete(current.id)
					changed.add(current.id)
					if (kind === 'character') removedCharacters.add(current.id)
				}
				return
			}
			if (item.op === 'update' && !current) {
				const updates = deferred.get(id) ?? []
				updates.push(item)
				deferred.set(id, updates)
				return
			}
			const history = histories.get(id) ?? existingHistory(current, kind)
			const { entry, conflict } = merge<E>(
				current,
				item.entry as E,
				kind,
				item.observedChapter,
				history,
				chapterOrder,
			)
			if (conflict) conflicts.push({ ...item, entry: conflict } as Patch)
			else if (entry) {
				accepted.add(item)
				if (history.size) histories.set(entry.id, history)
			}
			if (entry && !isDeepStrictEqual(current, entry)) {
				entries.set(entry.id, entry)
				changed.add(entry.id)
			}
			if (item.op === 'add' && entry && !conflict) {
				const updates = deferred.get(id)
				if (updates) {
					deferred.delete(id)
					for (const update of updates) applyItem(update)
				}
			}
		}
		for (const item of patch) {
			if (item.kind === kind && item.op !== 'none') applyItem(item)
		}
		for (const id of deferred.keys())
			rejectDeferred(id, 'Entry to update is not published')
		for (const [id, history] of histories) {
			const entry = entries.get(id)
			if (!entry) continue
			const normalized = normalizeHistory(entry, history, chapterOrder)
			if (!isDeepStrictEqual(entry, normalized)) {
				entries.set(id, normalized)
				changed.add(id)
			}
		}
		const byId = new Map<string, Patch[]>()
		for (const item of patch) {
			if (item.kind !== kind) continue
			const group = byId.get(item.entry.id) ?? []
			group.push(item)
			byId.set(item.entry.id, group)
		}
		const originalIds = new Set(original.map(({ id }) => id))
		for (const [id, group] of byId) {
			if (group.length < 2) continue
			const entry = entries.get(id)
			const removal = deleted.get(id)
			const merged = group
				.slice(removal ? group.indexOf(removal) + 1 : 0)
				.filter((item) => accepted.has(item))
			for (const item of group) consolidated.set(item, null)
			if (!entry || !merged.length) {
				if (removal && originalIds.has(id)) consolidated.set(group[0], removal)
				continue
			}
			const fields =
				merged.length < 2 ||
				merged[0].op !== 'add' ||
				(originalIds.has(id) && !removal)
					? []
					: kind === 'character'
						? ['aliases', 'addresses', 'costumes', 'expressions', 'references']
						: kind === 'location'
							? ['variants', 'references']
							: kind === 'style'
								? ['references']
								: []
			for (const field of fields) {
				const arrays = merged.flatMap(({ entry }) => {
					const value = (entry as Record<string, unknown>)[field]
					return Array.isArray(value) ? [value as unknown[]] : []
				})
				if (!arrays.length) continue
				const keyed = new Map<unknown, unknown>()
				for (const value of arrays.flat()) {
					const object = value && typeof value === 'object' ? value : undefined
					const key =
						kind === 'style' && object && 'path' in object
							? object.path
							: object && 'id' in object
								? object.id
								: value
					if (kind === 'style') keyed.delete(key)
					keyed.set(key, value)
				}
				const values = unique([...keyed.values()])
				Object.assign(entry, {
					[field]: kind === 'style' ? values.slice(-3) : values,
				})
			}
			const op = originalIds.has(id) ? 'update' : 'add'
			const source = merged.find((item) => item.op === op) ?? merged[0]
			const consolidatedEntry =
				(kind === 'location' || kind === 'relation') &&
				!('description' in entry && entry.description)
					? {
							...entry,
							description:
								('description' in source.entry && source.entry.description) ||
								changesOf(entry).find(({ field }) => field === 'description')
									?.value ||
								'',
						}
					: entry
			consolidated.set(group[0], {
				...source,
				op,
				entry: consolidatedEntry,
			} as Patch)
		}
		const survivors = [...entries.values()]
		Object.assign(published, { [kind]: survivors })
		if (kind === 'character') {
			survivingCharacters = survivors as Character[]
			for (const id of removedCharacters) {
				if (entries.has(id)) removedCharacters.delete(id)
				else {
					changed.delete(id)
					characterDeletions.push(() => persist(survivors, new Set([id])))
				}
			}
		}
		if (kind === 'relation') survivingRelations = survivors as Relation[]
		if (changed.size) pending.push(() => persist(survivors, changed))
	}
	const perId =
		<T extends Entry>(file: (id: string) => ProjectDocument<Collection<T>>) =>
		async (entries: T[], ids: Set<string>) => {
			for (const id of ids)
				await write(
					file(id),
					entries.filter((entry) => entry.id === id),
				)
		}
	await apply(
		'character',
		bible.character,
		perId((id) => projectFiles.character(scope, id)),
	)
	await apply(
		'location',
		bible.location,
		perId((id) => projectFiles.location(scope, id)),
	)
	await apply('relation', bible.relation, (entries) =>
		write(projectFiles.relations(scope), entries),
	)
	await apply('timeline', bible.timeline, (entries) =>
		write(projectFiles.timeline(scope), entries),
	)
	await apply('foreshadowing', bible.foreshadowing, (entries) =>
		write(projectFiles.foreshadowing(scope), entries),
	)
	await apply('style', bible.style, (entries) =>
		write(projectFiles.style(scope), entries),
	)

	const publishedIds = new Set(survivingCharacters.map(({ id }) => id))
	const references = (entry: Pick<Character, 'addresses'> | Relation) =>
		'from' in entry
			? [entry.from, entry.to]
			: (entry.addresses?.map(({ speakerId }) => speakerId) ?? [])
	const blocked = new Set<string>()
	const invalid = new Map<Patch, string>()
	for (const [kind, survivors, original] of [
		['relation', survivingRelations, bible.relation],
		['character', survivingCharacters, bible.character],
	] as const) {
		for (const entry of survivors) {
			const originalEntry = original.find(({ id }) => id === entry.id)
			const originalRefs = originalEntry
				? new Set(references(originalEntry))
				: new Set<string>()
			for (const id of references(entry)) {
				if (publishedIds.has(id)) continue
				if (originalRefs.has(id) && removedCharacters.has(id)) blocked.add(id)
				else
					for (const proposal of accepted)
						if (
							(proposal.kind === 'character' || proposal.kind === 'relation') &&
							proposal.kind === kind &&
							proposal.entry.id === entry.id &&
							references(proposal.entry).includes(id)
						)
							invalid.set(proposal, id)
			}
		}
	}
	if (blocked.size || invalid.size) {
		const allowed: BiblePatch = []
		const rejected: BiblePatch = []
		const excluded = new Set<Patch>()
		for (const item of patch) {
			const missing = invalid.get(item)
			const referenced =
				item.kind === 'character' &&
				item.op === 'delete' &&
				blocked.has(item.entry.id)
			if (referenced || missing) {
				excluded.add(item)
				rejected.push({
					...item,
					entry: {
						...item.entry,
						status: 'candidate',
						conflict: referenced
							? `Cannot delete character ${item.entry.id}: still referenced in the Bible`
							: `Referenced character is not published: ${missing}`,
					},
				} as Patch)
			} else allowed.push(item)
		}
		const result = await applyCurrentPatches(
			project,
			bible,
			allowed,
			glossary,
			chapters,
			seriesChapters,
		)
		for (const item of excluded) result.consolidated.set(item, null)
		return { ...result, conflicts: [...rejected, ...result.conflicts] }
	}

	const terms = new Map(bible.glossary.map((term) => [term.id, term]))
	let changed = false
	for (const incoming of glossary) {
		const current = terms.get(incoming.id)
		const { entry, conflict } = merge(current, incoming, 'glossary')
		if (conflict) glossaryConflicts.push(conflict)
		if (entry && !isDeepStrictEqual(current, entry)) {
			terms.set(entry.id, entry)
			changed = true
		}
	}
	for (const persist of pending) await persist()
	for (const persist of characterDeletions) await persist()
	if (changed) await write(projectFiles.glossary(scope), [...terms.values()])
	published.glossary = [...terms.values()]
	return { conflicts, glossaryConflicts, consolidated, published, files }
}
