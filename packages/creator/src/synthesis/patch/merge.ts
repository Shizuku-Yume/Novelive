import { isDeepStrictEqual } from 'node:util'
import type { BiblePatch, Character, Location } from '@novelive/format/model'
import type { Bible } from './read'

/**
 * Deterministic entry merge machinery: temporal-field history tracking
 * (identity/description values observed at specific chapters), conflict
 * detection against confirmed entries, and the additive candidate merge.
 * Nothing here touches the filesystem or the database.
 */

export type Patch = BiblePatch[number]
export type Entry = Bible[keyof Bible][number]
type Change = NonNullable<Character['changes']>[number]
const difference = 'Proposed fields differ from the confirmed entry'

export function unique<T>(values: T[]) {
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

export type Point = Omit<Change, 'chapterId'> & {
	chapterId?: string
	baseEcho?: boolean
}
export type History = Map<string, Point>

export function temporalField(kind: keyof Bible) {
	if (kind === 'character') return 'identity'
	if (kind === 'relation' || kind === 'location') return 'description'
}

export function changesOf(entry: Entry | undefined): Change[] {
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

export function existingHistory(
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

export function normalizeHistory<T extends Entry>(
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

export function merge<T extends Entry>(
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
