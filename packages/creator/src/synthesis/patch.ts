import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
	type BiblePatch,
	type Character,
	type ForeshadowingEntry,
	formatVersion,
	type GlossaryPatch,
	type Location,
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
	type Relation,
	type Style,
	type TimelineEntry,
} from '@novelive/format/model'
import {
	reconcileAuditedWrites,
	withResourceLock,
	writeAuditedFiles,
} from '../editor/history/storage'
import { encodeProjectDocument, type Project } from '../project'
import { resolveBible } from '../project/series/resolve'

export type Bible = {
	character: Character[]
	relation: Relation[]
	location: Location[]
	timeline: TimelineEntry[]
	foreshadowing: ForeshadowingEntry[]
	style: Style[]
	glossary: GlossaryPatch
}
type Patch = BiblePatch[number]
type Entry = Bible[keyof Bible][number]

export function bibleEntryBases(bible: Bible) {
	return (Object.keys(bible) as (keyof Bible)[]).flatMap((kind) =>
		[...new Set(bible[kind].map(({ id }) => id))].map((id) => ({
			kind,
			id,
			revision: createHash('sha256')
				.update(JSON.stringify(bible[kind].filter((entry) => entry.id === id)))
				.digest('hex'),
		})),
	)
}
type Collection<T> = { formatVersion: typeof formatVersion; entries: T[] }
type Change = NonNullable<Character['changes']>[number]
const scope = { level: 'series' } as const
const deletion = 'Proposed deletion of a confirmed entry'
const difference = 'Proposed fields differ from the confirmed entry'

export async function existing<T>(
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await read()
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
			return undefined
		throw error
	}
}

export async function readBible(
	project: Project,
	targetScope?: ProjectScope,
): Promise<Bible> {
	if (targetScope) return resolveBible(project, targetScope)
	return readSeriesBible(project)
}

async function readSeriesBible(
	project: Project,
	staged?: ReadonlyMap<string, string>,
): Promise<Bible> {
	const collection = async <T>(file: ProjectDocument<Collection<T>>) => {
		const content = staged?.get(file.path)
		return content === undefined
			? ((await existing(() => project.read(file)))?.entries ?? [])
			: (JSON.parse(content) as Collection<T>).entries
	}
	async function directory<T>(
		name: string,
		file: (id: string) => ProjectDocument<Collection<T>>,
	) {
		const names = await existing(() =>
			readdir(join(project.root, 'bible', name), { withFileTypes: true }),
		)
		const prefix = `bible/${name}/`
		const ids = new Set(
			[
				...(names ?? [])
					.filter((entry) => entry.isFile())
					.map(({ name }) => name),
				...[...(staged?.keys() ?? [])]
					.filter((path) => path.startsWith(prefix))
					.map((path) => path.slice(prefix.length)),
			].flatMap((fileName) =>
				/^[a-z0-9][a-z0-9_-]*\.json$/.test(fileName)
					? [fileName.slice(0, -5)]
					: [],
			),
		)
		return (
			await Promise.all([...ids].sort().map((id) => collection(file(id))))
		).flat()
	}
	const [
		character,
		relation,
		location,
		timeline,
		foreshadowing,
		style,
		glossary,
	] = await Promise.all([
		directory('characters', (id) => projectFiles.character(scope, id)),
		collection(projectFiles.relations(scope)),
		directory('locations', (id) => projectFiles.location(scope, id)),
		collection(projectFiles.timeline(scope)),
		collection(projectFiles.foreshadowing(scope)),
		collection(projectFiles.style(scope)),
		collection(projectFiles.glossary(scope)),
	])
	return {
		character,
		relation,
		location,
		timeline,
		foreshadowing,
		style,
		glossary,
	}
}

export function validatePatch(
	bible: Bible,
	patch: BiblePatch,
	glossary: GlossaryPatch,
	chapters: ReadonlySet<string>,
	seriesChapters: ReadonlySet<string>,
	incremental: boolean,
) {
	const ids = Object.fromEntries(
		Object.entries(bible).map(([kind, entries]) => [
			kind,
			new Set((entries as Entry[]).map(({ id }) => id)),
		]),
	) as Record<keyof Bible, Set<string>>
	for (const item of patch)
		if (item.op === 'add') ids[item.kind].add(item.entry.id)
	const requireChapter = (id?: string, keep = false) => {
		if (id !== undefined && !(keep ? seriesChapters : chapters).has(id))
			throw new Error(`Unknown chapter reference: ${id}`)
	}
	const requireCharacter = (id: string) => {
		if (!ids.character.has(id))
			throw new Error(`Unknown character reference: ${id}`)
	}
	for (const item of patch) {
		const { kind, op, entry } = item
		if (!ids[kind].has(entry.id))
			throw new Error(`Unknown ${kind} reference: ${entry.id}`)
		if (op === 'delete' && incremental)
			throw new Error('Incremental synthesis cannot delete entries')
		const current =
			op === 'add' ? undefined : bible[kind].find(({ id }) => id === entry.id)
		requireChapter(
			entry.firstSeenChapter,
			entry.firstSeenChapter === current?.firstSeenChapter,
		)
		requireChapter(
			entry.revealedChapter,
			entry.revealedChapter === current?.revealedChapter,
		)
		if (op === 'delete' || op === 'none') continue
		switch (kind) {
			case 'character':
				{
					const character =
						op === 'add'
							? undefined
							: bible.character.find(({ id }) => id === entry.id)
					for (const address of item.entry.addresses ?? [])
						requireCharacter(address.speakerId)
					for (const fact of item.entry.knows ?? [])
						requireChapter(
							fact.chapterId,
							character?.knows?.some((prior) => isDeepStrictEqual(prior, fact)),
						)
					for (const costume of item.entry.costumes ?? [])
						requireChapter(
							costume.fromChapter,
							character?.costumes?.some(
								(prior) =>
									prior.id === costume.id &&
									prior.fromChapter === costume.fromChapter,
							),
						)
				}
				break
			case 'relation':
				requireCharacter(item.entry.from)
				requireCharacter(item.entry.to)
				break
			case 'timeline':
				requireChapter(
					item.entry.chapterId,
					op !== 'add' &&
						bible.timeline.some(
							(prior) =>
								prior.id === entry.id &&
								prior.chapterId === item.entry.chapterId &&
								prior.event === item.entry.event &&
								prior.storyTime === item.entry.storyTime,
						),
				)
				break
			case 'foreshadowing':
				{
					const hint =
						op === 'add'
							? undefined
							: bible.foreshadowing.find(({ id }) => id === entry.id)
					requireChapter(
						item.entry.plantedChapter,
						item.entry.plantedChapter === hint?.plantedChapter,
					)
					requireChapter(
						item.entry.resolvedChapter,
						item.entry.resolvedChapter === hint?.resolvedChapter,
					)
				}
				break
		}
		if (kind === 'character' || kind === 'relation' || kind === 'location')
			for (const change of item.entry.changes ?? [])
				requireChapter(
					change.chapterId,
					'changes' in (current ?? {}) &&
						(current as Character | Relation | Location).changes?.some(
							(prior) => isDeepStrictEqual(prior, change),
						),
				)
	}
	for (const term of glossary) {
		const current = bible.glossary.find(({ id }) => id === term.id)
		requireChapter(
			term.firstSeenChapter,
			term.firstSeenChapter === current?.firstSeenChapter,
		)
		requireChapter(
			term.revealedChapter,
			term.revealedChapter === current?.revealedChapter,
		)
	}
}

function unique<T>(values: T[]) {
	const result: T[] = []
	for (const value of values)
		if (!result.some((other) => isDeepStrictEqual(value, other)))
			result.push(value)
	return result
}

function mergeById<T extends { id: string }>(
	existingItems: readonly T[],
	incomingItems: readonly T[],
	combine?: (prior: T, next: T) => T,
): T[] {
	const byId = new Map<string, T>()
	for (const item of existingItems) byId.set(item.id, item)
	for (const item of incomingItems) {
		const prior = byId.get(item.id)
		byId.set(item.id, prior && combine ? combine(prior, item) : item)
	}
	return [...byId.values()]
}

type Point = Omit<Change, 'chapterId'> & {
	chapterId?: string
	baseEcho?: boolean
}
type History = Map<string, Point>

function temporalField(kind: keyof Bible) {
	if (kind === 'character') return 'identity'
	if (kind === 'relation' || kind === 'location') return 'description'
}

function changesOf(entry: Entry | undefined): Change[] {
	const changes = (entry as { changes?: unknown } | undefined)?.changes
	return Array.isArray(changes) ? changes : []
}

function temporalPoint(
	kind: keyof Bible,
	entry: Entry | Patch['entry'],
	chapterId?: string,
): Point | undefined {
	const field = temporalField(kind)
	const value = field && (entry as Entry & Record<string, unknown>)[field]
	if (field && typeof value === 'string' && value)
		return { field, value, chapterId }
}

const pointKey = ({ field, value, chapterId }: Point) =>
	JSON.stringify([field, value, chapterId])

function existingHistory(
	current: Entry | undefined,
	kind: keyof Bible,
): History {
	const byChapter = new Map<string | undefined, Point>()
	const base =
		current?.status === 'confirmed' && current.firstSeenChapter
			? temporalPoint(kind, current, current.firstSeenChapter)
			: undefined
	if (base) byChapter.set(base.chapterId, base)
	for (const change of changesOf(current))
		if (change.field === temporalField(kind))
			byChapter.set(change.chapterId, change)
	return new Map(
		Array.from(byChapter.values(), (point) => [pointKey(point), point]),
	)
}

function addPoints(history: History, points: Point[]) {
	const next = new Map(history)
	for (const point of points) {
		const key = pointKey(point)
		const existing = [...next].filter(
			([, prior]) =>
				prior.field === point.field && prior.chapterId === point.chapterId,
		)
		if (point.baseEcho && existing.some(([, prior]) => !prior.baseEcho))
			continue
		for (const [priorKey, prior] of existing) {
			if (prior.baseEcho && !point.baseEcho) next.delete(priorKey)
			else if (prior.value !== point.value) return false
		}
		next.set(key, point)
	}
	history.clear()
	for (const [key, point] of next) history.set(key, point)
	return true
}

function normalizeHistory<T extends Entry>(
	entry: T,
	history: History,
	order: ReadonlyMap<string, number>,
): T {
	const rank = (chapter?: string) =>
		chapter === undefined ? -1 : (order.get(chapter) ?? -1)
	const points = [...history.values()].sort(
		(a, b) => rank(a.chapterId) - rank(b.chapterId),
	)
	const field = points[0]?.field
	if (!field) return entry
	let previous = (entry as Entry & Record<string, unknown>)[field] || undefined
	const changes = changesOf(entry).filter((change) => change.field !== field)
	for (const { chapterId, value } of points) {
		if (!chapterId || value === previous) continue
		changes.push({ chapterId, field, value })
		previous = value
	}
	return {
		...entry,
		...(changes.length || 'changes' in entry ? { changes } : {}),
	}
}

function merge<T extends Entry>(
	current: T | undefined,
	raw: T,
	kind: keyof Bible,
	observedChapter?: string,
	history?: History,
	order?: ReadonlyMap<string, number>,
) {
	const { conflict: _conflict, ...fields } = raw
	const candidate = { ...fields, status: 'candidate' } as T
	const temporal = temporalField(kind)
	const incoming = { ...candidate } as Entry & Record<string, unknown>
	const before = current as (Entry & Record<string, unknown>) | undefined
	const after = { ...(current ?? candidate) } as T & Record<string, unknown>
	const proposedChanges = changesOf(candidate)
	const knows = Array.isArray(incoming.knows) ? incoming.knows : undefined
	const known = Array.isArray(before?.knows) ? before.knows : []
	if (temporal) delete incoming[temporal]
	const metadata = new Set([
		'status',
		'conflict',
		'firstSeenChapter',
		'revealedChapter',
		'changes',
		'knows',
	])
	const fixedConflict =
		current?.status === 'confirmed' &&
		(proposedChanges.some(({ field }) => field !== temporal) ||
			knows?.some(
				(fact) => !known.some((prior) => isDeepStrictEqual(prior, fact)),
			) ||
			Object.entries(incoming).some(
				([key, value]) =>
					!metadata.has(key) && !isDeepStrictEqual(before?.[key], value),
			))
	const points: Point[] = proposedChanges.filter(
		({ field }) => field === temporal,
	)
	const observation = temporalPoint(kind, candidate, observedChapter)
	const base = current && temporalPoint(kind, current)
	const rank = (chapter?: string) =>
		chapter === undefined ? -1 : (order?.get(chapter) ?? -1)
	const firstDated = points.reduce<Point | undefined>(
		(first, point) =>
			!first || rank(point.chapterId) < rank(first.chapterId) ? point : first,
		undefined,
	)
	const startingPoint =
		!current &&
		!observedChapter &&
		candidate.firstSeenChapter &&
		!(
			firstDated?.value === observation?.value &&
			rank(firstDated?.chapterId) > rank(candidate.firstSeenChapter)
		)
			? temporalPoint(kind, candidate, candidate.firstSeenChapter)
			: undefined
	if (startingPoint) points.unshift(startingPoint)
	if (observation?.chapterId)
		points.push({ ...observation, baseEcho: observation.value === base?.value })
	const unscoped =
		current?.status === 'confirmed' &&
		observation &&
		!observation.chapterId &&
		observation.value !== base?.value &&
		!points.some(({ value }) => value === observation.value)
	const firstSeen = current?.firstSeenChapter
		? order?.get(current.firstSeenChapter)
		: undefined
	const proposedFirstSeen = candidate.firstSeenChapter
		? order?.get(candidate.firstSeenChapter)
		: undefined
	const predates =
		current?.status === 'confirmed' &&
		firstSeen !== undefined &&
		((proposedFirstSeen !== undefined && proposedFirstSeen < firstSeen) ||
			points.some((point) => {
				const chapter = point.chapterId
					? order?.get(point.chapterId)
					: undefined
				return (
					chapter !== undefined &&
					chapter < firstSeen &&
					!history?.has(pointKey(point))
				)
			}))
	const conflict = fixedConflict
		? difference
		: unscoped
			? 'Proposed temporal value has no observed chapter'
			: predates
				? 'Proposed temporal value predates the confirmed entry'
				: history && !addPoints(history, points)
					? 'Different temporal values claimed for the same chapter'
					: undefined
	if (conflict)
		return {
			entry: current,
			conflict: {
				...candidate,
				conflict,
			} as T,
		}
	if (
		!current &&
		!startingPoint &&
		temporal &&
		observation &&
		points.some(({ value }) => value === observation.value)
	) {
		if (temporal === 'identity') delete after[temporal]
		else Object.assign(after, { [temporal]: '' })
	}
	if (current?.status === 'confirmed') return { entry: current }
	Object.assign(after, incoming)
	for (const field of ['firstSeenChapter', 'revealedChapter'] as const)
		if (current?.[field] !== undefined) after[field] = current[field]
	if (current) {
		if (kind === 'character') {
			const priorAliases = Array.isArray(before?.aliases) ? before.aliases : []
			const nextAliases = Array.isArray(incoming.aliases)
				? incoming.aliases
				: []
			if (priorAliases.length || nextAliases.length || 'aliases' in incoming)
				after.aliases = unique([...priorAliases, ...nextAliases])
			const priorCostumes = Array.isArray(before?.costumes)
				? (before.costumes as NonNullable<Character['costumes']>)
				: []
			const nextCostumes = Array.isArray(incoming.costumes)
				? (incoming.costumes as NonNullable<Character['costumes']>)
				: []
			if (priorCostumes.length || nextCostumes.length)
				after.costumes = mergeById(
					priorCostumes,
					nextCostumes,
					(prior, next) => ({
						...prior,
						...next,
						...(prior.fromChapter !== undefined
							? { fromChapter: prior.fromChapter }
							: {}),
					}),
				)
		}
		if (kind === 'location') {
			const priorVariants = Array.isArray(before?.variants)
				? (before.variants as NonNullable<Location['variants']>)
				: []
			const nextVariants = Array.isArray(incoming.variants)
				? (incoming.variants as NonNullable<Location['variants']>)
				: []
			if (priorVariants.length || nextVariants.length)
				after.variants = mergeById(priorVariants, nextVariants)
		}
		if (kind === 'character' || kind === 'location') {
			const priorEvidence = Array.isArray(before?.evidence)
				? before.evidence
				: []
			const nextEvidence = Array.isArray(incoming.evidence)
				? incoming.evidence
				: []
			if (priorEvidence.length || nextEvidence.length)
				after.evidence = unique([...priorEvidence, ...nextEvidence])
		}
	}
	const changes = unique([
		...changesOf(current),
		...proposedChanges.filter(({ field }) => field !== temporal),
	])
	if (changes.length || 'changes' in incoming)
		Object.assign(after, {
			changes,
		})
	if (knows)
		Object.assign(after, {
			knows: unique([...known, ...knows]),
		})
	return { entry: after }
}

export async function readCommittedBible(project: Project) {
	await reconcileAuditedWrites(project, (path) => path.startsWith('bible/'))
	return readBible(project)
}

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
