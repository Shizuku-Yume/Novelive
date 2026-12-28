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
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
	type MessageFocus,
	validateDomainDocument,
} from '../project'
import { bindBibleCitations } from '../source'
import {
	type BibleCollectionName,
	type GlossaryEntry,
	scopeLevels,
} from './resolve'
import { prepareVisualStaleness, type VisualBibleSnapshot } from './staleness'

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
	expectedWorkRevision?: number
	/** 只换了称呼，长相没变：已有的图照用。 */
	keepArt?: boolean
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

type BibleEntry = BibleEntryByCollection[BibleCollectionName]
type BibleDocument = ProjectDocument<{
	formatVersion: typeof formatVersion
	entries: BibleEntry[]
}>

function bibleDocument(
	input: ManualBibleEditInput,
	scope: ProjectScope,
): BibleDocument {
	switch (input.collection) {
		case 'character':
			return projectFiles.character(scope, input.entry.id)
		case 'location':
			return projectFiles.location(scope, input.entry.id)
		case 'relation':
			return projectFiles.relations(scope)
		case 'timeline':
			return projectFiles.timeline(scope)
		case 'foreshadowing':
			return projectFiles.foreshadowing(scope)
		case 'style':
			return projectFiles.style(scope)
		case 'glossary':
			return projectFiles.glossary(scope)
	}
}

export function bibleEditLockKeys(input: ManualBibleEditInput) {
	const { target, collection, entry } = input
	const scope = defaultWriteScope(target, input.targetScope)
	const keys = [`bible:${target.workId}:${collection}:${entry.id}`]
	if (collection !== 'character' && collection !== 'location')
		keys.push(`bible-file:${target.workId}:${scopeKey(scope)}:${collection}`)
	return keys
}

function visual(
	collection: BibleCollectionName,
	entry?: BibleEntry,
): VisualBibleSnapshot {
	return {
		character: collection === 'character' && entry ? [entry as Character] : [],
		location: collection === 'location' && entry ? [entry as Location] : [],
	}
}

/** 在同一把文件锁内准备、提交。共享文档按路径合并，后一个条目不能覆盖前一个。 */
export async function prepareManualBibleEdits(
	project: DomainProject,
	inputs: readonly ManualBibleEditInput[],
) {
	const revisions = new Map<string, number>()
	const documents = new Map<
		string,
		{ file: BibleDocument; entries: Map<string, BibleEntry>; dirty: boolean }
	>()
	async function load(file: BibleDocument) {
		let doc = documents.get(file.path)
		if (!doc) {
			const entries = (await project.readOptional(file))?.entries ?? []
			doc = {
				file,
				entries: new Map(entries.map((entry) => [entry.id, entry])),
				dirty: false,
			}
			documents.set(file.path, doc)
		}
		return doc
	}
	const records: (() => ManualBibleEditResult)[] = []
	for (const input of inputs) {
		input.signal?.throwIfAborted()
		const { target, collection } = input
		const { workId } = target
		if (!revisions.has(workId)) {
			const work = project.store.getWork(workId)
			if (!work)
				throw new DomainProjectError('not_found', '找不到作品。', workId)
			revisions.set(workId, work.revision)
		}
		if (
			input.expectedWorkRevision !== undefined &&
			revisions.get(workId) !== input.expectedWorkRevision
		)
			throw new DomainProjectError('conflict', '作品已变更，请刷新后重试。')
		const scope = defaultWriteScope(target, input.targetScope)
		const entry = bindBibleCitations(
			project.database,
			workId,
			collection,
			validateEntry(collection, input.entry),
		)
		const local = await load(bibleDocument(input, scope))
		let previousEntry = local.entries.get(entry.id)
		const changed =
			!input.skipUnchanged || !isDeepStrictEqual(previousEntry, entry)
		if (!previousEntry) {
			for (const level of scopeLevels(scope).slice(0, -1).reverse()) {
				previousEntry = (await load(bibleDocument(input, level))).entries.get(
					entry.id,
				)
				if (previousEntry) break
			}
		}
		if (changed) {
			local.entries.set(entry.id, entry)
			local.dirty = true
		}
		const stale =
			changed &&
			!input.keepArt &&
			(collection === 'character' || collection === 'location')
				? await prepareVisualStaleness(project, {
						...target,
						before: visual(collection, previousEntry),
						after: visual(collection, entry),
						signal: input.signal,
					})
				: undefined
		records.push(() => {
			const staleAssetIds = stale?.() ?? []
			const workRevision = changed
				? project.store.bumpWorkRevision(workId)
				: project.store.getWork(workId)?.revision
			if (workRevision === undefined)
				throw new DomainProjectError('not_found', '找不到作品。', workId)
			const syncEntries =
				!changed || input.emitSync === false
					? []
					: project.store.emitSyncEntry({
							workId,
							sessionId: input.sessionId,
							targetRole: 'archivist',
							actor: input.actor ?? 'user',
							summary: {
								kind: 'bible_edit',
								collection,
								entryId: entry.id,
								scope: scope.level,
								workRevision,
								staleAssetIds,
							},
							focus: input.focus,
						})
			return {
				changed,
				scope,
				entry,
				previousEntry,
				workRevision,
				staleAssetIds,
				syncEntryIds: syncEntries.map((entry) => entry.entryId),
			}
		})
	}
	const files = new Map<string, string>()
	for (const { file, entries, dirty } of documents.values()) {
		if (!dirty) continue
		const json = JSON.stringify(
			{ formatVersion, entries: [...entries.values()] },
			null,
			'\t',
		)
		validateDomainDocument(file, JSON.parse(json))
		files.set(file.path, `${json}\n`)
	}
	return {
		files,
		precondition() {
			for (const [id, revision] of revisions)
				if (project.store.getWork(id)?.revision !== revision)
					throw new DomainProjectError('conflict', '作品已变更，请刷新后重试。')
		},
		record: () => records.map((record) => record()),
	}
}

export async function applyManualBibleEdit<C extends BibleCollectionName>(
	project: DomainProject,
	input: ManualBibleEditInput<C>,
): Promise<ManualBibleEditResult<C>> {
	return project.locks.withLocks(bibleEditLockKeys(input), async () => {
		const plan = await prepareManualBibleEdits(project, [input])
		const [result] = await commitDomainWrite(project, {
			...plan,
			signal: input.signal,
		})
		return result as ManualBibleEditResult<C>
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
