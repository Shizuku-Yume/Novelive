import { createHash } from 'node:crypto'
import { compile, obj, opt, str } from '@earendil-works/pi-schema'
import {
	type ChapterPreview,
	chapterPreviewFields,
	entityId,
	formatVersion,
	projectFiles,
	type VolumeDigest,
	version,
} from '@novelive/format/model'
import {
	type AgentContext,
	type AgentSpec,
	modelIdentity,
	pool,
	runStructured,
} from '../agent/index.js'
import {
	estimatedInputTokens,
	reservedReplyTokens,
} from '../agent/input-budget.js'
import { initialAgentPayloadBudget } from '../agent/kernel.js'
import { loadPrompt } from '../agent/prompts.js'
import { isFsError } from '../fs-error'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../models/text'
import type { Project } from '../project'
import { usagePhase } from '../usage'
import { chunkDigestItems } from './digest.js'
import {
	mergeSegments,
	type SegmentOutput,
	segmentOutputSchema,
} from './merge.js'
import { type PreviewParagraph, segmentChapter } from './segments.js'

export { chunkDigestItems } from './digest.js'
export { mergeSegments, segmentOutputSchema } from './merge.js'
export type { PreviewParagraph, PreviewSegment } from './segments.js'
export { segmentChapter } from './segments.js'

export interface PreviewChapter {
	chapterId: string
	volumeId: string
	paragraphs: string[]
	/** Real work id when the caller knows it; activates journal reuse per segment. */
	workId?: string
}

const digestOutputSchema = obj({ summary: str() })

const storedDigestSchema = obj(
	{
		...version,
		volumeId: entityId,
		...chapterPreviewFields,
		inputFingerprint: opt(str()),
	},
	{ open: true },
)
const storedDigest = compile(storedDigestSchema)
type Details = Omit<ChapterPreview, 'chapterId' | 'formatVersion'>
export type PreviewDigest = VolumeDigest & Omit<Details, 'summary'>

function fingerprint(input: unknown): string {
	return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

/**
 * Measurement surrogate for token-budget arithmetic. Chapter ids of joined
 * volumes embed a random UUID (`joined-<uuid>-ch<N>`), and the BPE token
 * count of equal-length random hex strings legitimately varies per run
 * (±10 tokens). Budget arithmetic that consumes the measurement — segment
 * sizing and the reply spend derived from the remaining allowance — must be
 * a function of the stable logical input, or two runs of the same book
 * produce different wire requests. Substituting a fixed filler of identical
 * length keeps the measurement honest about the text that varies in length
 * (the actual paragraphs) while removing the noise the opaque identifier
 * contributes. The kernel's own fit guard still measures the real text, so
 * this substitution never hides a genuine overflow.
 */
function measurementChapterId(chapterId: string): string {
	return chapterId.replace(
		/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
		(match) => '0'.repeat(match.length),
	)
}

function withoutFingerprint(
	preview: ChapterPreview & { inputFingerprint?: string },
): ChapterPreview {
	const { inputFingerprint: _, ...rest } = preview
	return rest
}

function tagged(paragraph: PreviewParagraph): string {
	return `[${paragraph.id}] ${paragraph.text}`
}

type SegmentInput = {
	language: string
	preserveSourceWording: boolean
	chapterId: string
	segment: {
		index: number
		count: number
		overlap: readonly string[]
		paragraphs: readonly { id: string; text: string }[]
	}
}

const chapterPrompt = loadPrompt('preview.chapter')

const segmentSpec: Omit<AgentSpec<SegmentInput, SegmentOutput>, 'scope'> = {
	prompt: chapterPrompt.ref,
	role: 'fast',
	finishTool: {
		name: 'submit_preview',
		description:
			'Submit the structured reading notes for this text segment. Partial submissions are merged; rejected items come back with reasons.',
	},
	system: (input) => [
		{ title: 'role', body: chapterPrompt.render({ language: input.language }) },
		...(input.preserveSourceWording
			? [
					{
						title: 'strict-extraction',
						body: 'Keep characters concise: active on-stage cast, immediate family and spouses, and named recurring allies, antagonists or officials only. Omit one-line background guests and non-acting historical mentions. Quote distinctive specialized or technical terms verbatim in foreshadowingHints.',
					},
				]
			: []),
	],
	context: (input) => [
		{
			type: 'text',
			text: [
				...(input.segment.overlap.length
					? [
							`End of the previous segment (continuity only; report nothing that happens exclusively inside it):\n${input.segment.overlap.join('\n\n')}`,
						]
					: []),
				`Chapter ${input.chapterId}, segment ${input.segment.index + 1} of ${input.segment.count}:\n${input.segment.paragraphs.map(tagged).join('\n\n')}`,
			].join('\n\n'),
		},
	],
	task: () =>
		'Read the text and submit the reading notes through the submit_preview tool.',
	tools: [],
	output: segmentOutputSchema,
	verifierVersion: '1',
	verify: (output, input) => {
		const known = new Set(input.segment.paragraphs.map(({ id }) => id))
		const rejected: { item: unknown; pointer: string; reason: string }[] = []
		const clean = (
			entries: SegmentOutput['characters'],
			kind: 'characters' | 'locations',
		) => {
			const accepted: SegmentOutput['characters'] = []
			for (const [index, entry] of entries.entries()) {
				const unknown = entry.evidence.filter((id) => !known.has(id))
				if (entry.evidence.length > 0 && unknown.length === 0) {
					accepted.push(entry)
					continue
				}
				rejected.push({
					item: entry,
					pointer: `/${kind}/${index}`,
					reason:
						unknown.length > 0
							? `evidence ids not in this segment: ${unknown.join(', ')}; cite only the paragraph ids of the text above`
							: `no evidence; cite the paragraphs that show this ${kind === 'characters' ? 'character' : 'location'}`,
				})
			}
			return accepted
		}
		return {
			accepted: {
				...output,
				characters: clean(output.characters, 'characters'),
				locations: clean(output.locations, 'locations'),
			},
			rejected,
		}
	},
	budget: { turns: 2, softAt: 1 },
	onExhausted: 'escalate',
}

type DigestInput = {
	language: string
	volumeId: string
	previews: string
	/** Chunk index within the volume reduce pass, when this is a partial. */
	part?: { index: number; count: number }
}

const digestPrompt = loadPrompt('preview.digest')

const digestSpec: Omit<AgentSpec<DigestInput, { summary: string }>, 'scope'> = {
	prompt: digestPrompt.ref,
	role: 'fast',
	finishTool: {
		name: 'submit_digest',
		description: 'Submit the volume-level digest summary.',
	},
	system: (input) => [
		{ title: 'role', body: digestPrompt.render({ language: input.language }) },
	],
	context: (input) => [
		{
			type: 'text',
			text: input.part
				? `Part ${input.part.index + 1} of ${input.part.count} of the reading notes for volume ${input.volumeId}, in reading order. Compress only this part; a later pass combines the partial summaries:\n${input.previews}`
				: `Chapter reading notes for volume ${input.volumeId}, in reading order:\n${input.previews}`,
		},
	],
	task: (input) =>
		input.part
			? 'Compress this part of the notes into a partial digest that preserves every fact, and submit it through the submit_digest tool.'
			: 'Compress the chapter notes into the volume digest and submit it through the submit_digest tool.',
	tools: [],
	output: digestOutputSchema,
	verifierVersion: '1',
	budget: { turns: 2, softAt: 1 },
	onExhausted: 'escalate',
	// Digest input covers the whole volume, not one chapter: pin the cache
	// session to the logical unit key instead of sharing the chapter prefix.
	cacheScope: 'key',
}

async function existing<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read()
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}

async function settleAll<T>(promises: readonly Promise<T>[]): Promise<T[]> {
	const results = await Promise.allSettled(promises)
	const values: T[] = []
	for (const result of results) {
		if (result.status === 'rejected') throw result.reason
		values.push(result.value)
	}
	return values
}

function normalized(value: string): string {
	return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function uniqueStrings(items: readonly string[]): string[] {
	const seen = new Set<string>()
	const out: string[] = []
	for (const item of items) {
		const id = normalized(item)
		if (seen.has(id)) continue
		seen.add(id)
		out.push(item)
	}
	return out
}

type StoredEntity = {
	name: string
	description?: string
	paragraphIds?: string[]
	aliases?: string[]
}

function mergeEntityLists(entries: readonly StoredEntity[]): StoredEntity[] {
	const byName = new Map<
		string,
		{
			name: string
			description?: string
			paragraphIds: string[]
			aliases: string[]
		}
	>()
	for (const entry of entries) {
		const id = normalized(entry.name)
		const target = byName.get(id)
		if (!target) {
			byName.set(id, {
				name: entry.name,
				...(entry.description ? { description: entry.description } : {}),
				paragraphIds: [...(entry.paragraphIds ?? [])],
				aliases: [...(entry.aliases ?? [])],
			})
			continue
		}
		if (!target.description && entry.description)
			target.description = entry.description
		for (const evidence of entry.paragraphIds ?? [])
			if (!target.paragraphIds.includes(evidence))
				target.paragraphIds.push(evidence)
		for (const alias of entry.aliases ?? [])
			if (
				!target.aliases.some((kept) => normalized(kept) === normalized(alias))
			)
				target.aliases.push(alias)
	}
	return [...byName.values()].map(
		({ name, description, paragraphIds, aliases }) => {
			const kept = aliases.filter(
				(alias) => normalized(alias) !== normalized(name),
			)
			return {
				name,
				...(description ? { description } : {}),
				...(paragraphIds.length ? { paragraphIds } : {}),
				...(kept.length ? { aliases: kept } : {}),
			}
		},
	)
}

export async function previewBook(
	project: Project,
	chapters: PreviewChapter[],
	options: {
		connection: TextConnection
		language: string
		preserveSourceWording?: boolean
		signal?: AbortSignal
		fetch?: typeof globalThis.fetch
		concurrency?: number
		/** Live preparation progress: one call per settled chapter (reused or
		 * freshly previewed) and per chapter start, for the snapshot counters. */
		onChapterStart?: (chapterId: string) => void
		onChapterDone?: (chapterId: string) => void
	},
): Promise<{ previews: ChapterPreview[]; digests: PreviewDigest[] }> {
	const model = buildTextModel(options.connection)
	const identity = modelIdentity(model)
	const minimumSegmentReply = reservedReplyTokens(
		model.contextWindow,
		model.maxTokens,
	)
	// Reserve room for verifier feedback, message framing, and the previous
	// tool arguments (with extra room for their serialized form).
	const feedbackHeadroom = Math.min(minimumSegmentReply, 2048) + 128
	const repairHeadroom = Math.ceil(minimumSegmentReply * 1.5) + feedbackHeadroom
	const stream = createTextStream({ fetch: options.fetch })
	const localAbort = new AbortController()
	const signal = options.signal
		? AbortSignal.any([options.signal, localAbort.signal])
		: localAbort.signal
	let hasFailure = false
	let firstError: unknown
	const abortSiblings = (error: unknown) => {
		if (!hasFailure && !options.signal?.aborted) {
			hasFailure = true
			firstError = error
		}
		localAbort.abort()
	}
	const ctx = {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('preview', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: options.connection.apiKey,
					signal,
				} as Parameters<typeof stream>[2]),
			),
		apiKey: options.connection.apiKey,
		db: project.database,
		signal,
	} satisfies AgentContext
	const lanes = pool(Math.max(1, Math.floor(options.concurrency ?? 6)))
	// Volumes are independent units: chapters fan out across the shared lane
	// pool and each volume's digest starts as soon as its own chapters finish,
	// so volumes overlap instead of waiting for one another.
	async function previewVolume(volumeId: string) {
		const volumeChapters = chapters.filter(
			(chapter) => chapter.volumeId === volumeId,
		)
		const volume: (ChapterPreview | undefined)[] = new Array(
			volumeChapters.length,
		)
		let failed = false
		await settleAll(
			volumeChapters.map((chapter, position) =>
				lanes.run(async () => {
					if (failed) return
					signal.throwIfAborted()
					try {
						const file = projectFiles.preview(chapter.chapterId)
						const inputFingerprint = fingerprint({
							paragraphs: chapter.paragraphs,
							language: options.language,
							prompt: chapterPrompt.ref,
							model: identity,
							...(options.preserveSourceWording
								? { preserveSourceWording: true }
								: {}),
						})
						const stored = await existing(() => project.read(file))
						if (
							stored &&
							'inputFingerprint' in stored &&
							stored.inputFingerprint === inputFingerprint
						) {
							volume[position] = stored
							options.onChapterDone?.(chapter.chapterId)
							return
						}
						options.onChapterStart?.(chapter.chapterId)
						const withIds: PreviewParagraph[] = chapter.paragraphs.map(
							(text, index) => ({
								id: `p${String(index + 1).padStart(4, '0')}`,
								text,
							}),
						)
						const parts: SegmentOutput[] = []
						const measuredId = measurementChapterId(chapter.chapterId)
						const budget =
							initialAgentPayloadBudget(
								segmentSpec,
								{
									language: options.language,
									preserveSourceWording: options.preserveSourceWording ?? false,
									chapterId: measuredId,
									segment: {
										index: withIds.length - 1,
										count: withIds.length,
										overlap: [''],
										paragraphs: [],
									},
								},
								model,
							) - repairHeadroom
						if (budget < 1) throw new Error('Insufficient preview context')
						for (const segment of segmentChapter(
							withIds,
							budget,
							estimatedInputTokens,
						)) {
							signal.throwIfAborted()
							const input: SegmentInput = {
								language: options.language,
								preserveSourceWording: options.preserveSourceWording ?? false,
								chapterId: chapter.chapterId,
								segment: {
									index: segment.index,
									count: segment.count,
									overlap: segment.overlap.map(tagged),
									paragraphs: segment.paragraphs,
								},
							}
							const remaining = initialAgentPayloadBudget(
								segmentSpec,
								{
									...input,
									chapterId: measuredId,
								},
								model,
							)
							// A short segment can spend its unused source budget on more detailed notes.
							// Fit both replies: the first as serialized history (1.5×),
							// and the second as output (including the already reserved reply).
							const outputTokens = Math.min(
								model.maxTokens,
								Math.max(
									minimumSegmentReply,
									Math.floor(
										(remaining - feedbackHeadroom + minimumSegmentReply) / 2.5,
									),
								),
							)
							const result = await runStructured(
								{
									...segmentSpec,
									budget: { ...segmentSpec.budget, outputTokens },
									scope: {
										...(chapter.workId !== undefined
											? { workId: chapter.workId }
											: {}),
										stage: 'preview',
										chapterId: chapter.chapterId,
										key: `preview:${chapter.chapterId}:segment:${segment.index}`,
									},
								},
								input,
								ctx,
							)
							if (result.status === 'policy_blocked')
								throw new Error(
									`Preview blocked by content policy in chapter ${chapter.chapterId}`,
								)
							if (result.status === 'escalated')
								throw new Error(
									`Preview segment ${segment.index + 1} of chapter ${chapter.chapterId} escalated: ${result.reason}`,
								)
							parts.push(result.value)
						}
						const completed: ChapterPreview & { inputFingerprint: string } = {
							formatVersion,
							chapterId: chapter.chapterId,
							...mergeSegments(parts),
							inputFingerprint,
						}
						await project.write(file, completed)
						volume[position] = completed
						options.onChapterDone?.(chapter.chapterId)
					} catch (error) {
						failed = true
						abortSiblings(error)
						throw error
					}
				}),
			),
		)
		const finished = volume.map((preview) => {
			if (!preview) throw new Error('Internal preview ordering error')
			return preview
		})
		const file = projectFiles.digest(volumeId)
		const cachedDigest = await existing(() => project.read(file))
		let digest = storedDigest.check(cachedDigest) ? cachedDigest : undefined
		const inputFingerprint = fingerprint({
			volume: finished,
			language: options.language,
			prompt: digestPrompt.ref,
			model: identity,
		})
		const firstWorkId = volumeChapters.find(
			(chapter) => chapter.workId !== undefined,
		)?.workId
		// Map-reduce over real tokens: chapter notes are chunked at item
		// boundaries so every request fits the payload budget; each chunk yields
		// a partial summary and the partials are compressed again — recursively
		// when a single volume outgrows even the reduce pass. Every run carries a
		// distinct scope key so the journal reuses completed chunks individually.
		// The recursion is depth-capped: a model emitting partial summaries at
		// maximum length could otherwise keep items over the payload budget
		// forever (an over-budget item forms a singleton chunk, so the item
		// count never decreases) and recurse without end. Four passes compress
		// even a library-sized volume; beyond that the model output is
		// pathological and the volume escalates instead of burning budget.
		const digestDepthCap = 4
		const runDigest = async (
			items: readonly string[],
			depth: number,
		): Promise<string> => {
			const digestPayloadBudget = initialAgentPayloadBudget(
				digestSpec,
				{
					language: options.language,
					volumeId: measurementChapterId(volumeId),
					previews: '',
					part: { index: items.length - 1, count: items.length },
				},
				model,
			)
			if (digestPayloadBudget < 1)
				throw new Error('Insufficient digest context after prompt overhead')
			const chunks = chunkDigestItems(
				items,
				digestPayloadBudget,
				estimatedInputTokens,
			)
			const summarize = async (
				previews: string,
				part: { index: number; count: number } | undefined,
				key: string,
			) => {
				try {
					const result = await lanes.run(() =>
						runStructured(
							{
								...digestSpec,
								scope: {
									...(firstWorkId !== undefined ? { workId: firstWorkId } : {}),
									stage: 'preview',
									key,
								},
							},
							{
								language: options.language,
								volumeId,
								previews,
								...(part !== undefined ? { part } : {}),
							},
							ctx,
						),
					)
					if (result.status === 'escalated')
						throw new Error(
							`Digest for volume ${volumeId} escalated: ${result.reason}`,
						)
					if (result.status === 'policy_blocked')
						throw new Error(
							`Digest for volume ${volumeId} blocked by content policy`,
						)
					return result.value.summary
				} catch (error) {
					abortSiblings(error)
					throw error
				}
			}
			if (chunks.length === 1)
				return summarize(
					chunks[0].join('\n'),
					undefined,
					depth === 0
						? `preview-digest:${volumeId}`
						: `preview-digest:${volumeId}:reduce:${depth}`,
				)
			if (depth >= digestDepthCap)
				throw new Error(
					`Digest for volume ${volumeId} did not converge after ${digestDepthCap} reduce passes: the model returns summaries too long to compress; rerun with a larger-context model`,
				)
			const partials = await settleAll(
				chunks.map((chunk, index) =>
					summarize(
						chunk.join('\n'),
						{ index, count: chunks.length },
						`preview-digest:${volumeId}:chunk:${depth}:${index}`,
					),
				),
			)
			return runDigest(partials, depth + 1)
		}
		const characters = mergeEntityLists(
			finished.flatMap((preview) => preview.characters),
		)
		const locations = mergeEntityLists(
			finished.flatMap((preview) => preview.locations),
		)
		const timelineNotes = uniqueStrings(
			finished.flatMap((preview) => preview.timelineNotes),
		)
		const foreshadowingHints = uniqueStrings(
			finished.flatMap((preview) => preview.foreshadowingHints),
		)
		if (!digest || digest.inputFingerprint !== inputFingerprint) {
			const summary = await runDigest(
				finished.map((preview) => JSON.stringify(withoutFingerprint(preview))),
				0,
			)
			digest = {
				formatVersion,
				volumeId,
				summary,
				characters,
				locations,
				timelineNotes,
				foreshadowingHints,
				inputFingerprint,
			}
			await project.write(file, digest)
		}
		return { previews: finished, digest }
	}
	let volumes: { previews: ChapterPreview[]; digest: PreviewDigest }[]
	try {
		volumes = await settleAll(
			[...new Set(chapters.map((chapter) => chapter.volumeId))].map(
				(volumeId) => previewVolume(volumeId),
			),
		)
	} catch (error) {
		// When several volumes fail in flight at once, the first failure the
		// user caused is more useful than whichever rejection landed first.
		throw hasFailure && !options.signal?.aborted ? firstError : error
	}
	return {
		previews: volumes.flatMap((volume) => volume.previews),
		digests: volumes.map((volume) => volume.digest),
	}
}
