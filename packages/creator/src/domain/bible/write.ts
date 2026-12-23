import { isDeepStrictEqual } from 'node:util'
import { compile } from '@earendil-works/pi-schema'
import {
	type Character,
	characterSchema,
	type ForeshadowingEntry,
	foreshadowingEntrySchema,
	formatVersion,
	glossaryEntrySchema,
	type Location,
	locationSchema,
	overlayEntries,
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
	type Relation,
	relationSchema,
	type Style,
	styleSchema,
	type TimelineEntry,
	timelineEntrySchema,
} from '@novelive/format/model'
import {
	type DomainProject,
	DomainProjectError,
	type MessageFocus,
} from '../project'
import { bindBibleCitations } from '../source'
import {
	type BibleCollectionName,
	type GlossaryEntry,
	scopeLevels,
} from './resolve'
import { propagateVisualStaleness, type VisualBibleSnapshot } from './staleness'

export interface WorkTarget {
	volumeId: string
	workId: string
}

export interface BibleWriteOptions {
	targetScope?: ProjectScope
	actor?: string
	sessionId?: string
	focus?: MessageFocus
	emitSync?: boolean
	signal?: AbortSignal
	skipUnchanged?: boolean
	/** 只换了称呼，长相没变：已有的图照用。 */
	keepArt?: boolean
	fileWriter?: Pick<DomainProject, 'write'>
}

export type BibleEntryByCollection = {
	character: Character
	location: Location
	relation: Relation
	timeline: TimelineEntry
	foreshadowing: ForeshadowingEntry
	style: Style
	glossary: GlossaryEntry
}

export type ManualBibleEditInput<
	C extends BibleCollectionName = BibleCollectionName,
> = {
	[K in BibleCollectionName]: {
		collection: K
		target: WorkTarget
		entry: BibleEntryByCollection[K]
	} & BibleWriteOptions
}[C]

export interface ManualBibleEditResult<
	C extends BibleCollectionName = BibleCollectionName,
> {
	changed: boolean
	scope: ProjectScope
	entry: BibleEntryByCollection[C]
	previousEntry: BibleEntryByCollection[C] | undefined
	workRevision: number
	staleAssetIds: string[]
	syncEntryIds: string[]
}

interface CompiledEntryValidator {
	check(value: unknown): boolean
	errors(value: unknown): Iterable<BibleEntryIssue>
}

interface BibleEntryIssue {
	path: string
	keyword: string
	message: string
}

export class BibleEntryValidationError extends DomainProjectError {
	constructor(
		readonly issues: readonly BibleEntryIssue[],
		entryId: string,
	) {
		super('invalid_document', '设定条目校验未通过。', entryId)
	}
}

const entryValidators: Record<BibleCollectionName, CompiledEntryValidator> = {
	character: compile(characterSchema),
	location: compile(locationSchema),
	relation: compile(relationSchema),
	timeline: compile(timelineEntrySchema),
	foreshadowing: compile(foreshadowingEntrySchema),
	style: compile(styleSchema),
	glossary: compile(glossaryEntrySchema),
}

function validateEntry<C extends BibleCollectionName>(
	collection: C,
	entry: BibleEntryByCollection[C],
): BibleEntryByCollection[C] {
	const validator = entryValidators[collection]
	if (!validator.check(entry)) {
		throw new BibleEntryValidationError([...validator.errors(entry)], entry.id)
	}
	return entry
}

function defaultWriteScope(
	target: WorkTarget,
	targetScope?: ProjectScope,
): ProjectScope {
	return (
		targetScope ?? {
			level: 'work',
			volumeId: target.volumeId,
			workId: target.workId,
		}
	)
}

function scopeKey(scope: ProjectScope): string {
	if (scope.level === 'series') return 'series'
	if (scope.level === 'volume') return `volume:${scope.volumeId}`
	return `work:${scope.volumeId}:${scope.workId}`
}

async function persistScopedOverride<T extends { id: string }>(
	project: DomainProject,
	writeScope: ProjectScope,
	docForScope: (
		scope: ProjectScope,
	) => ProjectDocument<{ formatVersion: typeof formatVersion; entries: T[] }>,
	entry: T,
	options: BibleWriteOptions,
): Promise<{ previousEntry?: T; changed: boolean }> {
	const levels = await Promise.all(
		scopeLevels(writeScope).map(
			async (levelScope) =>
				(await project.readOptional(docForScope(levelScope)))?.entries ?? [],
		),
	)
	const existingLocal = levels.at(-1) ?? []
	const localEntry = existingLocal.find((item) => item.id === entry.id)
	if (options.skipUnchanged && isDeepStrictEqual(localEntry, entry)) {
		return { previousEntry: localEntry, changed: false }
	}
	const previousEntry = overlayEntries(...levels).find(
		(item) => item.id === entry.id,
	)
	await (options.fileWriter ?? project).write(
		docForScope(writeScope),
		{ formatVersion, entries: upsertEntry(existingLocal, entry) },
		options.signal,
	)
	return { previousEntry, changed: true }
}

function upsertEntry<T extends { id: string }>(
	entries: readonly T[],
	next: T,
): T[] {
	const index = entries.findIndex((item) => item.id === next.id)
	if (index === -1) return [...entries, next]
	const updated = [...entries]
	updated[index] = next
	return updated
}

export async function applyManualBibleEdit<C extends BibleCollectionName>(
	project: DomainProject,
	input: ManualBibleEditInput<C>,
): Promise<ManualBibleEditResult<C>> {
	const writeScope = defaultWriteScope(input.target, input.targetScope)
	const entryLockKey = `bible:${input.target.workId}:${input.collection}:${input.entry.id}`

	return project.withFileRollback(input.signal, async (files) => {
		input = { ...input, fileWriter: files }
		return project.locks.withLock(entryLockKey, async () => {
			const isSharedCollectionFile =
				input.collection !== 'character' && input.collection !== 'location'
			const runEdit = async (): Promise<ManualBibleEditResult<C>> => {
				const validatedEntry = bindBibleCitations(
					project.database,
					input.target.workId,
					input.collection,
					validateEntry(input.collection, input.entry),
				)
				let persisted: {
					previousEntry?: BibleEntryByCollection[C]
					changed: boolean
				}
				const narrowed = input as ManualBibleEditInput
				switch (narrowed.collection) {
					case 'character':
						persisted = (await persistScopedOverride(
							project,
							writeScope,
							(scope) => projectFiles.character(scope, narrowed.entry.id),
							validatedEntry as Character,
							input,
						)) as typeof persisted
						break
					case 'location':
						persisted = (await persistScopedOverride(
							project,
							writeScope,
							(scope) => projectFiles.location(scope, narrowed.entry.id),
							validatedEntry as Location,
							input,
						)) as typeof persisted
						break
					case 'relation':
						persisted = (await persistScopedOverride(
							project,
							writeScope,
							(scope) => projectFiles.relations(scope),
							validatedEntry as Relation,
							input,
						)) as typeof persisted
						break
					case 'timeline':
						persisted = (await persistScopedOverride(
							project,
							writeScope,
							(scope) => projectFiles.timeline(scope),
							validatedEntry as TimelineEntry,
							input,
						)) as typeof persisted
						break
					case 'foreshadowing':
						persisted = (await persistScopedOverride(
							project,
							writeScope,
							(scope) => projectFiles.foreshadowing(scope),
							validatedEntry as ForeshadowingEntry,
							input,
						)) as typeof persisted
						break
					case 'style':
						persisted = (await persistScopedOverride(
							project,
							writeScope,
							(scope) => projectFiles.style(scope),
							validatedEntry as Style,
							input,
						)) as typeof persisted
						break
					case 'glossary':
						persisted = (await persistScopedOverride(
							project,
							writeScope,
							(scope) => projectFiles.glossary(scope),
							validatedEntry as GlossaryEntry,
							input,
						)) as typeof persisted
						break
				}
				input.signal?.throwIfAborted()
				const { changed, previousEntry } = persisted
				if (!changed) {
					const work = project.store.getWork(input.target.workId)
					if (!work) {
						throw new DomainProjectError(
							'not_found',
							`Work not found: ${input.target.workId}`,
							input.target.workId,
						)
					}
					return {
						changed,
						scope: writeScope,
						entry: validatedEntry,
						previousEntry,
						workRevision: work.revision,
						staleAssetIds: [],
						syncEntryIds: [],
					}
				}
				let staleAssetIds: string[] = []
				if (input.keepArt) {
					// 图照用，不标过期。
				} else if (input.collection === 'character') {
					const beforeSnapshot: VisualBibleSnapshot = {
						character: previousEntry ? [previousEntry as Character] : [],
						location: [],
					}
					const afterSnapshot: VisualBibleSnapshot = {
						character: [validatedEntry as Character],
						location: [],
					}
					staleAssetIds = await propagateVisualStaleness(project, {
						workId: input.target.workId,
						volumeId: input.target.volumeId,
						before: beforeSnapshot,
						after: afterSnapshot,
						signal: input.signal,
					})
				} else if (input.collection === 'location') {
					const beforeSnapshot: VisualBibleSnapshot = {
						character: [],
						location: previousEntry ? [previousEntry as Location] : [],
					}
					const afterSnapshot: VisualBibleSnapshot = {
						character: [],
						location: [validatedEntry as Location],
					}
					staleAssetIds = await propagateVisualStaleness(project, {
						workId: input.target.workId,
						volumeId: input.target.volumeId,
						before: beforeSnapshot,
						after: afterSnapshot,
						signal: input.signal,
					})
				}

				input.signal?.throwIfAborted()
				const workRevision = project.store.bumpWorkRevision(input.target.workId)

				const syncEntries =
					input.emitSync === false
						? []
						: project.store.emitSyncEntry({
								workId: input.target.workId,
								sessionId: input.sessionId,
								targetRole: 'archivist',
								actor: input.actor ?? 'user',
								summary: {
									kind: 'bible_edit',
									collection: input.collection,
									entryId: validatedEntry.id,
									scope: writeScope.level,
									workRevision,
									staleAssetIds,
								},
								focus: input.focus,
							})

				return {
					changed,
					scope: writeScope,
					entry: validatedEntry,
					previousEntry,
					workRevision,
					staleAssetIds,
					syncEntryIds: syncEntries.map((entry) => entry.entryId),
				}
			}

			if (isSharedCollectionFile) {
				const fileLockKey = `bible-file:${input.target.workId}:${scopeKey(writeScope)}:${input.collection}`
				return project.locks.withLock(fileLockKey, runEdit)
			}
			return runEdit()
		})
	})
}

export function saveCharacterOverride(
	project: DomainProject,
	target: WorkTarget,
	entry: Character,
	options?: BibleWriteOptions,
): Promise<ManualBibleEditResult<'character'>> {
	return applyManualBibleEdit(project, {
		collection: 'character',
		target,
		entry,
		...options,
	})
}

export function saveLocationOverride(
	project: DomainProject,
	target: WorkTarget,
	entry: Location,
	options?: BibleWriteOptions,
): Promise<ManualBibleEditResult<'location'>> {
	return applyManualBibleEdit(project, {
		collection: 'location',
		target,
		entry,
		...options,
	})
}

export function saveRelationOverride(
	project: DomainProject,
	target: WorkTarget,
	entry: Relation,
	options?: BibleWriteOptions,
): Promise<ManualBibleEditResult<'relation'>> {
	return applyManualBibleEdit(project, {
		collection: 'relation',
		target,
		entry,
		...options,
	})
}

export function saveTimelineOverride(
	project: DomainProject,
	target: WorkTarget,
	entry: TimelineEntry,
	options?: BibleWriteOptions,
): Promise<ManualBibleEditResult<'timeline'>> {
	return applyManualBibleEdit(project, {
		collection: 'timeline',
		target,
		entry,
		...options,
	})
}

export function saveForeshadowingOverride(
	project: DomainProject,
	target: WorkTarget,
	entry: ForeshadowingEntry,
	options?: BibleWriteOptions,
): Promise<ManualBibleEditResult<'foreshadowing'>> {
	return applyManualBibleEdit(project, {
		collection: 'foreshadowing',
		target,
		entry,
		...options,
	})
}

export function saveStyleOverride(
	project: DomainProject,
	target: WorkTarget,
	entry: Style,
	options?: BibleWriteOptions,
): Promise<ManualBibleEditResult<'style'>> {
	return applyManualBibleEdit(project, {
		collection: 'style',
		target,
		entry,
		...options,
	})
}

export function saveGlossaryOverride(
	project: DomainProject,
	target: WorkTarget,
	entry: GlossaryEntry,
	options?: BibleWriteOptions,
): Promise<ManualBibleEditResult<'glossary'>> {
	return applyManualBibleEdit(project, {
		collection: 'glossary',
		target,
		entry,
		...options,
	})
}
