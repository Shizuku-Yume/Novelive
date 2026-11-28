import { createHash } from 'node:crypto'
import {
	arr,
	bool,
	int,
	lit,
	obj,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	type BiblePatch,
	biblePatchSchema,
	type ChapterPreview,
	entityId,
	formatVersion,
	type GlossaryPatch,
	glossaryPatchSchema,
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
	type VolumeSkeleton,
	version,
} from '@novelive/format/model'
import type { AgentContext } from '../agent/index.js'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../models/text'
import type { Project } from '../project'
import { SourceIndex } from '../source-index'
import { usagePhase } from '../usage'
import { summarizeVolumeArcs } from './arcs'
import {
	clusterEntities,
	clusterSeed,
	normalizeLabel,
	previewEntities,
} from './cluster'
import { disambiguateClusters } from './disambiguate'
import { buildEntityCards, type RosterEntry } from './entity-card'
import {
	adjudicateImportance,
	type ImportanceCandidate,
	importanceDropThreshold,
	importanceKeepThreshold,
	importanceMajorThreshold,
	importanceScore,
	maxMajorCharacters,
} from './importance'
import {
	applyPatches,
	type Bible,
	bibleEntryBases,
	existing,
	readBible,
	validatePatch,
} from './patch'
import { validateStylePatch } from './style-references'

/**
 * Volume synthesis orchestrator (spec §4.2): map-reduce over the volume's
 * chapter previews. Deterministic clustering (step 1) groups entity mentions;
 * ambiguous clusters are adjudicated concurrently (step 2); deterministic
 * importance scoring and borderline adjudication filter out incidental
 * mentions before card authoring (step 3); surviving and existing entities
 * get tool-equipped card-writing runs with scoped rosters (step 4); one
 * structured pass consolidates plot arcs, timeline, foreshadowing and
 * glossary terms (step 5); the resulting patch is validated and applied
 * through the deterministic merge machinery with confirmed-entry protection
 * and conflict quarantine (step 6).
 *
 * There is no volume-level checkpoint file any more: resume is the run
 * journal. Every model unit (one entity card, one disambiguation, one
 * importance shard, the arcs pass) is an independent run keyed by scope, so
 * re-running a volume reuses every completed unit whose inputs are unchanged
 * and re-runs exactly what edited previews or a changed bible invalidated —
 * no whole-volume retry loop.
 */

const open = { open: true } as const
const resultSchema = obj(
	{
		...version,
		volumeId: entityId,
		overview: str(),
		chapters: arr(obj({ chapterId: entityId, progress: str() }, open)),
		biblePatch: biblePatchSchema,
		glossaryPatch: glossaryPatchSchema,
		conflicts: biblePatchSchema,
		glossaryConflicts: glossaryPatchSchema,
		arcs: opt(
			arr(
				obj(
					{
						id: entityId,
						title: str(),
						summary: str(),
						firstChapterId: entityId,
						lastChapterId: entityId,
					},
					open,
				),
			),
		),
		failures: opt(
			arr(
				obj(
					{ entityId: str(), kind: str(), status: str(), reason: str() },
					open,
				),
			),
		),
		bibleRevision: opt(str()),
		bibleBase: opt(arr(obj({ kind: str(), id: str(), revision: str() }, open))),
		quarantined: opt(bool()),
		skipped: opt(int()),
		inputFingerprint: opt(str()),
		baseVersion: opt(lit(1)),
	},
	open,
)
export type VolumeSynthesis = Static<typeof resultSchema>

export function synthesisFiles(volumeId: string) {
	const dir = projectFiles
		.skeleton(volumeId)
		.path.slice(0, -'skeleton.json'.length)
	return {
		result: {
			path: `${dir}synthesis.json`,
			schema: resultSchema,
		} satisfies ProjectDocument<VolumeSynthesis>,
	}
}

export interface SynthesisOptions {
	connection: TextConnection
	language: string
	requirements?: string
	incremental?: boolean
	/** Digests of earlier volumes, carried into the arcs pass as context. */
	previousDigests?: readonly { summary: string }[]
	scope?: ProjectScope
	/** Bypass journal reuse and re-run every unit (still records runs and events in the journal). */
	rerun?: boolean
	/** Text-stage parallelism; defaults to 6 like every other stage. */
	concurrency?: number
	signal?: AbortSignal
	fetch?: typeof globalThis.fetch
}

const hash = (value: unknown) =>
	createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function synthesisInputFingerprint(input: {
	previews: readonly ChapterPreview[]
	digestSummary: string
	previousDigests?: readonly { summary: string }[]
	language: string
	requirements?: string
	model: string
	incremental?: boolean
}): string {
	return hash({
		previews: input.previews,
		digestSummary: input.digestSummary,
		previousDigests: (input.previousDigests ?? []).map(
			(entry) => entry.summary,
		),
		language: input.language,
		requirements: input.requirements ?? '',
		model: input.model,
		incremental: input.incremental ?? false,
	})
}

function excerpt(text: string, limit = 280): string {
	return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/**
 * Deterministic glossary dedupe (carried over from the deleted consolidate
 * stage): terms collapse on the NFKC-normalized `[original, written,
 * pronunciation]` spelling key; entries whose id already lives in the bible
 * pass through untouched (they are updates, not candidates), exact
 * re-spellings of existing terms are dropped, and duplicates merge their
 * notes.
 */
function deduplicateNewTerms(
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

async function seriesChapterIds(
	project: Project,
	volumeId: string,
	chapterIds: readonly string[],
) {
	const series = await project.read(projectFiles.series)
	const volumes = await Promise.all(
		series.volumeIds.map((id) =>
			existing(() => project.read(projectFiles.volume(id))),
		),
	)
	const indexed = await Promise.all(
		volumes.flatMap((volume) =>
			volume
				? [
						Promise.all(
							volume.workIds.map((id) =>
								project.read(projectFiles.work(volume.volumeId, id)),
							),
						).then((works) => ({
							volumeId: volume.volumeId,
							chapters: works.flatMap((work) => work.chapterIds),
						})),
					]
				: [],
		),
	)
	const current = indexed.find((volume) => volume.volumeId === volumeId)
	const currentIds = new Set(current?.chapters)
	if (current && chapterIds.some((id) => !currentIds.has(id)))
		throw new Error('Synthesis chapter IDs must belong to this volume')
	return new Set([
		...indexed.flatMap((volume) => volume.chapters),
		...chapterIds,
	])
}

type ProgressNote = { chapterId: string; progress: string }

/**
 * Deterministic per-chapter progress: the first timeline note when present
 * (the preview contract puts the decisive plot action first), otherwise the
 * first sentence of the chapter summary.
 */
export function chapterProgress(
	previews: readonly Pick<
		ChapterPreview,
		'chapterId' | 'summary' | 'timelineNotes'
	>[],
): ProgressNote[] {
	return previews.map((preview) => {
		const note = preview.timelineNotes[0]?.trim()
		if (note)
			return { chapterId: preview.chapterId, progress: excerpt(note, 400) }
		const summary = preview.summary.trim()
		const firstSentence =
			summary.split(/(?<=[。！？.!?])/u)[0]?.trim() || summary
		return {
			chapterId: preview.chapterId,
			progress: excerpt(firstSentence, 200),
		}
	})
}

/**
 * Per-item validation fallback: when the combined patch fails validatePatch,
 * strip the offending items indicated by the error and revalidate, for a
 * bounded number of rounds. Items rejected here never enter the bible. This
 * replaces the legacy all-or-nothing throw: one bad item must not block
 * publication of everything else.
 */
type SynthesisFailure = {
	entityId: string
	kind: string
	status: string
	reason: string
}

function relationDedupeKey(
	from: string,
	to: string,
	description: string,
): string {
	const [a, b] = from <= to ? [from, to] : [to, from]
	const normalized =
		normalizeLabel(description) || description.normalize('NFKC').trim()
	return `${a}\0${b}\0${normalized}`
}

function uniqueVolumeId(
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
			const message = error instanceof Error ? error.message : String(error)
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
		failures.push({
			entityId: volumeId,
			kind: 'volume-patch',
			status: 'failed',
			reason: error instanceof Error ? error.message : String(error),
		})
		return { patch: [], failures }
	}
}

export async function synthesizeVolume(
	project: Project,
	volumeId: string,
	chapterIds: readonly string[],
	options: SynthesisOptions,
): Promise<VolumeSynthesis> {
	if (!chapterIds.length || new Set(chapterIds).size !== chapterIds.length)
		throw new Error('Synthesis requires distinct ordered chapter IDs')
	const model = buildTextModel(options.connection)
	const stream = createTextStream({ fetch: options.fetch })
	const ctx = {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('synthesize', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: options.connection.apiKey,
					signal: options.signal,
				} as Parameters<typeof stream>[2]),
			),
		apiKey: options.connection.apiKey,
		db: project.database,
		reuse: !options.rerun,
		signal: options.signal,
	} satisfies AgentContext
	const concurrency = Math.max(1, Math.floor(options.concurrency ?? 6))
	const incremental = options.incremental ?? false
	const files = synthesisFiles(volumeId)
	const provenance = await seriesChapterIds(project, volumeId, chapterIds)
	const chapterSet = new Set(chapterIds)
	const previews = await Promise.all(
		chapterIds.map((id) => project.read(projectFiles.preview(id))),
	)
	if (previews.some((preview, i) => preview.chapterId !== chapterIds[i]))
		throw new Error('Stored preview chapter ID does not match its file')
	const digest = await existing(() =>
		project.read(projectFiles.digest(volumeId)),
	)
	const bible = await readBible(project)
	const contextBible = options.scope
		? await readBible(project, options.scope)
		: bible
	const progress = chapterProgress(previews)
	const overview = digest?.summary.trim()
		? digest.summary.trim()
		: progress.map(({ progress: text }) => text).join('；')
	const skeleton: VolumeSkeleton = {
		formatVersion,
		volumeId,
		overview,
		chapters: progress,
	}
	const volume = await project.read(projectFiles.volume(volumeId))
	const workId = volume.workIds[0]
	if (!workId)
		throw new Error(
			`Volume ${volumeId} has no work; synthesis needs indexed source paragraphs`,
		)
	// chapter.json paragraphIds feed both the card tools' exact ranges and the
	// deterministic voice/dialogue signals of step 4.
	const chapterParagraphIds = await Promise.all(
		chapterIds.map(async (chapterId) => ({
			chapterId,
			paragraphIds: (
				await project.read(
					projectFiles.chapter({ volumeId, workId, chapterId }),
				)
			).paragraphIds,
		})),
	)

	// --- Steps 1+2: deterministic clustering, concurrent disambiguation ---
	const observations = previewEntities(previews)
	const index = new SourceIndex(project.database)
	const clustered = clusterEntities(observations, {
		existing: [
			...contextBible.character.map((entry) => ({
				kind: 'character' as const,
				id: entry.id,
				name: entry.name,
				aliases: entry.aliases,
			})),
			...contextBible.location.map((entry) => ({
				kind: 'location' as const,
				id: entry.id,
				name: entry.name,
				aliases: entry.variants?.map((variant) => variant.description) ?? [],
			})),
		],
		chapterOrder: chapterIds,
	})
	const sourceReadFailures: SynthesisFailure[] = []
	const recordedSourceReads = new Set<string>()
	const recordSourceReadFailure = (
		entityId: string,
		chapterId: string,
		paragraphId: string,
		error: unknown,
	) => {
		const key = `${entityId}\0${chapterId}\0${paragraphId}`
		if (recordedSourceReads.has(key)) return
		recordedSourceReads.add(key)
		sourceReadFailures.push({
			entityId,
			kind: 'source-read',
			status: 'failed',
			reason: `${chapterId} ${paragraphId}: ${error instanceof Error ? error.message : String(error)}`,
		})
	}
	const readEvidence = (
		entityId: string,
		chapterId: string,
		paragraphId: string,
	): string => {
		try {
			const rows = index.read(workId, chapterId, paragraphId, paragraphId)
			return rows[0] ? excerpt(rows[0].text) : ''
		} catch (error) {
			recordSourceReadFailure(entityId, chapterId, paragraphId, error)
			return ''
		}
	}
	const volumeStats = { attempted: 0, succeeded: 0, errors: [] as unknown[] }
	const recordVolumeUnit = (
		outcome: 'ok' | 'degraded' | 'error',
		error?: unknown,
	) => {
		volumeStats.attempted++
		if (outcome === 'ok') volumeStats.succeeded++
		else if (outcome === 'error') volumeStats.errors.push(error)
	}
	const { clusters, verdicts: disambiguationVerdicts } =
		await disambiguateClusters(
			clustered,
			{
				language: options.language,
				...(workId !== undefined ? { workId } : {}),
				volumeId,
				chapterOrder: chapterIds,
				excerpts: (member) =>
					member.paragraphIds
						.slice(0, 3)
						.map((paragraphId) => ({
							paragraphId,
							text: readEvidence(
								`${member.chapterId}:${member.name}`,
								member.chapterId,
								paragraphId,
							),
						}))
						.filter((entry) => entry.text),
			},
			ctx,
			{ concurrency, onUnitOutcome: recordVolumeUnit },
		)
	const seeds = clusters.map(clusterSeed)

	const existingEntities = [
		...contextBible.character.map((entry) => ({
			id: entry.id,
			kind: 'character' as const,
			name: entry.name,
			aliases: entry.aliases,
			...(entry.identity ? { description: entry.identity } : {}),
			...(entry.major !== undefined ? { major: entry.major } : {}),
			status: entry.status,
			...(entry.firstSeenChapter
				? { firstSeenChapter: entry.firstSeenChapter }
				: {}),
		})),
		...contextBible.location.map((entry) => ({
			id: entry.id,
			kind: 'location' as const,
			name: entry.name,
			...(entry.variants?.length
				? { aliases: entry.variants.map((variant) => variant.description) }
				: {}),
			...(entry.description ? { description: entry.description } : {}),
			status: entry.status,
			...(entry.firstSeenChapter
				? { firstSeenChapter: entry.firstSeenChapter }
				: {}),
		})),
	]
	const existingEntityKeys = new Set(
		existingEntities.map((entry) => `${entry.kind}:${entry.id}`),
	)

	// Dialogue attribution, deterministic: a paragraph is attributed to a
	// character when one of the entity's labels opens it (the ubiquitous
	// 名字：「…」 / Name: "…" fiction layout). Counting labelled lines per
	// seed is the 台词量 signal of step 3 — crude but deterministic, and only
	// ever a tiebreaker inside the score.
	const dialogueLinesBySeed = new Map<string, number>()
	{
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
				let text = ''
				try {
					text =
						index.read(
							workId,
							ref.chapterId,
							ref.paragraphId,
							ref.paragraphId,
						)[0]?.text ?? ''
				} catch (error) {
					recordSourceReadFailure(
						seed.id,
						ref.chapterId,
						ref.paragraphId,
						error,
					)
					continue
				}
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
	}

	// --- Step 3: deterministic importance + concurrent adjudication (before cards) ---
	const decisions = new Map<string, { keep: boolean; reason?: string }>()
	const scoresById = new Map<string, number>()
	const borderline: ImportanceCandidate[] = []
	for (const seed of seeds) {
		if (existingEntityKeys.has(`${seed.kind}:${seed.id}`)) continue
		const signals = {
			chapters: seed.chapters.length,
			paragraphs: seed.evidence.length,
			dialogueLines: dialogueLinesBySeed.get(seed.id) ?? 0,
		}
		const facts = seed.descriptions.map(({ text }) => text).slice(0, 4)
		const candidate: ImportanceCandidate = {
			id: seed.id,
			kind: seed.kind,
			name: seed.name,
			signals,
			facts,
		}
		const score = importanceScore(signals, chapterIds.length)
		scoresById.set(seed.id, score)
		if (score >= importanceKeepThreshold) {
			decisions.set(candidate.id, { keep: true })
		} else if (score < importanceDropThreshold) {
			decisions.set(candidate.id, { keep: false })
		} else {
			borderline.push(candidate)
		}
	}
	const adjudicated = await adjudicateImportance(
		borderline,
		progress,
		{
			language: options.language,
			requirements: options.requirements ?? '',
			volumeId,
			...(workId !== undefined ? { workId } : {}),
		},
		ctx,
		{ concurrency, onUnitOutcome: recordVolumeUnit },
	)
	for (const [id, verdict] of adjudicated) decisions.set(id, verdict)
	const unavailableImportanceCount = [...adjudicated.values()].filter(
		(verdict) => verdict.reason?.includes('adjudication unavailable'),
	).length
	const keptSeeds = seeds.filter((seed) => {
		const isExisting = existingEntityKeys.has(`${seed.kind}:${seed.id}`)
		return isExisting || (decisions.get(seed.id)?.keep ?? true)
	})
	const skipped = seeds.length - keptSeeds.length

	// --- Step 4: per-entity card authoring (kept + existing entities only) ---
	const existingNameByKey = new Map(
		existingEntities.map((entry) => [`${entry.kind}:${entry.id}`, entry.name]),
	)
	const roster: RosterEntry[] = [
		...new Map<string, RosterEntry>(
			[
				...contextBible.character.map((entry) => ({
					id: entry.id,
					kind: 'character' as const,
					name: entry.name,
				})),
				...contextBible.location.map((entry) => ({
					id: entry.id,
					kind: 'location' as const,
					name: entry.name,
				})),
				...keptSeeds.map((seed) => ({
					id: seed.id,
					kind: seed.kind,
					name: existingNameByKey.get(`${seed.kind}:${seed.id}`) ?? seed.name,
					chapters: seed.chapters,
				})),
			].map((entry) => [entry.id, entry]),
		).values(),
	]
	const cardStats = { attempted: 0, succeeded: 0, errors: [] as unknown[] }
	const cards = await buildEntityCards(
		{
			language: options.language,
			workId,
			volumeId,
			chapterIds,
			paragraphIds: chapterParagraphIds,
			entities: keptSeeds,
			previews,
			roster,
			existingEntities,
		},
		{ sourceIndex: index },
		ctx,
		{
			concurrency,
			onUnitOutcome: (outcome, error) => {
				cardStats.attempted++
				if (outcome === 'ok') cardStats.succeeded++
				else if (outcome === 'error') cardStats.errors.push(error)
				recordVolumeUnit(outcome, error)
			},
		},
	)
	if (
		keptSeeds.length > 0 &&
		cards.entries.length === 0 &&
		cardStats.errors.length === keptSeeds.length
	)
		throw cardStats.errors[0]
	// --- Step 5: plot arcs + volume-level timeline/foreshadowing ---
	const arcs = await summarizeVolumeArcs(
		{
			language: options.language,
			requirements: options.requirements ?? '',
			volumeId,
			digest: digest?.summary ?? '',
			previousDigests: (options.previousDigests ?? []).map(
				(digestEntry) => digestEntry.summary,
			),
			chapters: progress,
			timelineNotes: previews.flatMap((preview) =>
				preview.timelineNotes.map((text) => ({
					chapterId: preview.chapterId,
					text,
				})),
			),
			foreshadowingHints: previews.flatMap((preview) =>
				preview.foreshadowingHints.map((text) => ({
					chapterId: preview.chapterId,
					text,
				})),
			),
			openForeshadowing: contextBible.foreshadowing
				.filter((entry) => entry.resolvedChapter === undefined)
				.map((entry) => ({
					id: entry.id,
					description: entry.description,
					plantedChapter: entry.plantedChapter ?? '',
				})),
			existingGlossary: contextBible.glossary.map((term) => ({
				id: term.id,
				original: term.original,
				written: term.written,
			})),
		},
		ctx,
		{
			...(workId !== undefined ? { workId } : {}),
			onUnitOutcome: recordVolumeUnit,
		},
	)
	if (
		volumeStats.attempted > 0 &&
		volumeStats.succeeded === 0 &&
		volumeStats.errors.length === volumeStats.attempted
	)
		throw volumeStats.errors[0]

	// --- Assembly: cards + arcs into one patch ---
	// Only top-tier new characters (score >= importanceMajorThreshold, capped
	// relative to volume length) are promoted to major: true. Existing bible
	// entries keep whatever major flag they already carry.
	const succeededCharacterIds = new Set(
		cards.entries
			.filter((entry) => entry.kind === 'character')
			.map((entry) => entry.entityId),
	)
	const majorCandidateSeeds = keptSeeds
		.map((seed, index) => ({
			seed,
			index,
			score: scoresById.get(seed.id) ?? 0,
		}))
		.filter(
			({ seed, score }) =>
				seed.kind === 'character' &&
				!existingEntityKeys.has(`character:${seed.id}`) &&
				succeededCharacterIds.has(seed.id) &&
				score >= importanceMajorThreshold,
		)
		.sort(
			(a, b) =>
				b.score - a.score ||
				b.seed.evidence.length - a.seed.evidence.length ||
				b.seed.chapters.length - a.seed.chapters.length ||
				a.index - b.index,
		)
	const fallbackMajorCandidates =
		majorCandidateSeeds.length === 0 &&
		chapterIds.length <= 2 &&
		!existingEntities.some((entry) => entry.kind === 'character' && entry.major)
			? keptSeeds
					.map((seed, index) => ({
						seed,
						index,
						score: scoresById.get(seed.id) ?? 0,
					}))
					.filter(
						({ seed }) =>
							seed.kind === 'character' &&
							!existingEntityKeys.has(`character:${seed.id}`) &&
							succeededCharacterIds.has(seed.id) &&
							seed.chapters.length === chapterIds.length,
					)
					.sort(
						(a, b) =>
							b.score - a.score ||
							b.seed.evidence.length - a.seed.evidence.length ||
							a.index - b.index,
					)
			: []
	const majorCharacterIds = new Set(
		(majorCandidateSeeds.length > 0
			? majorCandidateSeeds
			: fallbackMajorCandidates
		)
			.slice(0, maxMajorCharacters(chapterIds.length))
			.map(({ seed }) => seed.id),
	)
	const keptEntityIds = new Set<string>()
	const cardPatch: BiblePatch = []
	for (const entry of cards.entries) {
		const isExisting = existingEntityKeys.has(`${entry.kind}:${entry.entityId}`)
		keptEntityIds.add(entry.entityId)
		const isMajor = !isExisting && majorCharacterIds.has(entry.entityId)
		cardPatch.push(
			...entry.patch.map((item) =>
				isMajor &&
				item.op === 'add' &&
				item.kind === 'character' &&
				item.entry.id === entry.entityId
					? ({
							...item,
							entry: { ...item.entry, major: true },
						} as BiblePatch[number])
					: item,
			),
		)
	}
	const survivingCharacterIds = new Set([
		...bible.character.map((entry) => entry.id),
		...seeds.flatMap((seed) =>
			seed.kind === 'character' && keptEntityIds.has(seed.id) ? [seed.id] : [],
		),
	])
	const existingRelations = [
		...contextBible.relation,
		...bible.relation.filter(
			(entry) => !contextBible.relation.some((prior) => prior.id === entry.id),
		),
	]
	const existingRelationKeys = new Map(
		existingRelations.map((entry) => [
			relationDedupeKey(entry.from, entry.to, entry.description),
			entry,
		]),
	)
	const usedRelationIds = new Set(existingRelations.map((entry) => entry.id))
	const seenRelations = new Set<string>()
	const entityPatch = cardPatch.flatMap((item): BiblePatch => {
		// Relations referencing a dropped new entity are dropped with it, and
		// duplicate or reciprocal ties across cards collapse deterministically;
		// address references to dropped characters are pruned, mirroring the
		// legacy selectAdditions cleanup.
		if (item.kind === 'relation') {
			if (
				!survivingCharacterIds.has(item.entry.from) ||
				!survivingCharacterIds.has(item.entry.to)
			)
				return []
			const key = relationDedupeKey(
				item.entry.from,
				item.entry.to,
				item.entry.description,
			)
			const existingRelation = existingRelationKeys.get(key)
			if (existingRelation && existingRelation.id !== item.entry.id) return []
			if (seenRelations.has(key)) return []
			seenRelations.add(key)
			if (existingRelation && existingRelation.id === item.entry.id) {
				if (
					existingRelation.from === item.entry.from &&
					existingRelation.to === item.entry.to &&
					existingRelation.description === item.entry.description
				)
					return [item]
				return []
			}
			if (usedRelationIds.has(item.entry.id)) {
				const id = uniqueVolumeId(item.entry.id, volumeId, usedRelationIds)
				return [
					{
						...item,
						entry: { ...item.entry, id },
					} as BiblePatch[number],
				]
			}
			usedRelationIds.add(item.entry.id)
		}
		if (item.kind === 'character' && item.entry.addresses?.length) {
			const addresses = item.entry.addresses.filter((address) =>
				survivingCharacterIds.has(address.speakerId),
			)
			if (addresses.length !== item.entry.addresses.length)
				return [
					{
						...item,
						entry: { ...item.entry, addresses },
					} as BiblePatch[number],
				]
		}
		return [item]
	})
	if (arcs.status === 'ok' || arcs.status === 'partial') {
		const usedTimelineIds = new Set([
			...bible.timeline.map((entry) => entry.id),
			...contextBible.timeline.map((entry) => entry.id),
		])
		const seenTimelineChapters = new Set<string>()
		for (const entry of arcs.value.timeline) {
			if (seenTimelineChapters.has(entry.chapterId)) continue
			seenTimelineChapters.add(entry.chapterId)
			const priorEntry =
				bible.timeline.find((prior) => prior.chapterId === entry.chapterId) ??
				contextBible.timeline.find(
					(prior) => prior.chapterId === entry.chapterId,
				)
			const id = priorEntry
				? priorEntry.id
				: uniqueVolumeId(entry.id, volumeId, usedTimelineIds)
			usedTimelineIds.add(id)
			entityPatch.push({
				kind: 'timeline',
				op: priorEntry ? 'update' : 'add',
				entry: {
					id,
					status: 'candidate',
					chapterId: entry.chapterId,
					event: entry.event,
					...(entry.storyTime ? { storyTime: entry.storyTime } : {}),
					firstSeenChapter: entry.chapterId,
				},
			} as BiblePatch[number])
		}
		const allExistingForeshadowing = [
			...contextBible.foreshadowing,
			...bible.foreshadowing.filter(
				(entry) =>
					!contextBible.foreshadowing.some((prior) => prior.id === entry.id),
			),
		]
		const usedForeshadowingIds = new Set(
			allExistingForeshadowing.map((entry) => entry.id),
		)
		const seenForeshadowingIds = new Set<string>()
		for (const entry of arcs.value.foreshadowing) {
			if (seenForeshadowingIds.has(entry.id)) continue
			seenForeshadowingIds.add(entry.id)
			const exactPrior = allExistingForeshadowing.find(
				(prior) =>
					prior.id === entry.id &&
					prior.plantedChapter === entry.plantedChapter,
			)
			const namespacedPrefix = `${entry.id}-${volumeId}`
			const namespacedPrior =
				!exactPrior && usedForeshadowingIds.has(entry.id)
					? allExistingForeshadowing.find(
							(prior) =>
								(prior.id === namespacedPrefix ||
									(prior.id.startsWith(`${namespacedPrefix}-`) &&
										/^\d+$/.test(
											prior.id.slice(namespacedPrefix.length + 1),
										))) &&
								prior.plantedChapter === entry.plantedChapter,
						)
					: undefined
			const priorEntry = exactPrior ?? namespacedPrior
			const id = priorEntry
				? priorEntry.id
				: uniqueVolumeId(entry.id, volumeId, usedForeshadowingIds)
			usedForeshadowingIds.add(id)
			// An update carries the prior entry's chapter metadata forward:
			// fabricating firstSeenChapter from the planted chapter would invent
			// a fact validatePatch must reject when the planting chapter is not
			// part of this volume (a cross-volume resolution), and the merge
			// never lets a candidate rewrite firstSeenChapter anyway.
			const firstSeenChapter = priorEntry
				? priorEntry.firstSeenChapter
				: entry.plantedChapter
			const revealedChapter = priorEntry
				? (entry.resolvedChapter ?? priorEntry.revealedChapter)
				: entry.resolvedChapter
			entityPatch.push({
				kind: 'foreshadowing',
				op: priorEntry ? 'update' : 'add',
				entry: {
					id,
					status: 'candidate',
					description: entry.description,
					plantedChapter: entry.plantedChapter,
					...(entry.resolvedChapter
						? { resolvedChapter: entry.resolvedChapter }
						: {}),
					...(firstSeenChapter ? { firstSeenChapter } : {}),
					...(revealedChapter ? { revealedChapter } : {}),
				},
			} as BiblePatch[number])
		}
	}

	// --- Step 6: validate, apply, quarantine conflicts ---
	// Glossary terms come out of the volume-level consolidation pass (step 5);
	// terms already in the bible were excluded during verification, so what
	// remains are fresh candidates. Deterministic dedupe collapses spelling
	// variants across the volume.
	const glossaryPatch: GlossaryPatch = deduplicateNewTerms(
		arcs.status === 'ok' || arcs.status === 'partial'
			? arcs.value.glossary.map((term) => ({
					id: term.id,
					status: 'candidate' as const,
					original: term.original,
					written: term.written,
					...(term.pronunciation ? { pronunciation: term.pronunciation } : {}),
					category: term.category,
					...(term.note ? { note: term.note } : {}),
					firstSeenChapter: term.firstSeenChapter,
				}))
			: [],
		bible.glossary,
	)
	const validationFailures: SynthesisFailure[] = []
	let patch = await validateStylePatch(project, entityPatch)
	try {
		validatePatch(
			bible,
			patch,
			glossaryPatch,
			chapterSet,
			provenance,
			incremental,
		)
	} catch {
		const filtered = filterValidPatchItems(
			volumeId,
			bible,
			patch,
			glossaryPatch,
			chapterSet,
			provenance,
			incremental,
		)
		patch = filtered.patch
		validationFailures.push(...filtered.failures)
	}
	const latest = await readBible(project)
	let publicationBase:
		| { kind: string; id: string; revision: string }[]
		| undefined
	const { conflicts, glossaryConflicts, consolidated } = await applyPatches(
		project,
		latest,
		patch,
		glossaryPatch,
		chapterSet,
		provenance,
		(merged) => {
			publicationBase = bibleEntryBases(merged)
		},
	)
	const publishedBible = await readBible(project)
	const failures: SynthesisFailure[] = [
		...disambiguationVerdicts
			.filter((verdict) => verdict.outcome === 'kept-on-failure')
			.map((verdict) => ({
				entityId: verdict.clusterId,
				kind: 'disambiguation',
				status: 'kept-on-failure',
				reason: verdict.reason ?? 'disambiguation failed',
			})),
		...(unavailableImportanceCount > 0
			? [
					{
						entityId: volumeId,
						kind: 'volume-importance',
						status: 'failed',
						reason: `adjudication unavailable; kept ${unavailableImportanceCount} borderline candidate(s) by default`,
					},
				]
			: []),
		...cards.failures.map((failure) => ({
			entityId: failure.entityId,
			kind: failure.kind,
			status: failure.status,
			reason: failure.reason,
		})),
		...validationFailures,
		...sourceReadFailures,
	]
	if (arcs.status === 'failed')
		failures.push({
			entityId: volumeId,
			kind: 'volume-arcs',
			status: 'failed',
			reason: arcs.reason,
		})
	const result: VolumeSynthesis = {
		...skeleton,
		biblePatch: patch.flatMap((item) => {
			const merged = consolidated?.get(item)
			return merged === null ? [] : [merged ?? item]
		}),
		glossaryPatch,
		conflicts,
		glossaryConflicts,
		...(arcs.status === 'ok' || arcs.status === 'partial'
			? { arcs: arcs.value.arcs }
			: {}),
		...(failures.length ? { failures } : {}),
		...(skipped > 0 ? { skipped } : {}),
		bibleRevision: hash(publishedBible),
		bibleBase: publicationBase,
		baseVersion: 1,
		inputFingerprint: synthesisInputFingerprint({
			previews,
			digestSummary: digest?.summary.trim() ?? '',
			previousDigests: options.previousDigests,
			language: options.language,
			requirements: options.requirements,
			model: options.connection.model,
			incremental,
		}),
	}
	await project.write(projectFiles.skeleton(volumeId), skeleton)
	await project.write(files.result, result)
	return result
}
