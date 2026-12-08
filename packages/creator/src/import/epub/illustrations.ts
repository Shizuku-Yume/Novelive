import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { compile, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { formats } from '@earendil-works/pi-schema/formats'
import sharp from 'sharp'
import {
	type AgentContext,
	AgentRunError,
	AgentRunJournal,
	type AgentSpec,
	contractFingerprint,
	pool,
	type RunResult,
	reusedResultStillValid,
	runStructured,
	stableInputHash,
} from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import { ImportFailureError } from '../../contract/errors'
import {
	buildTextModel,
	createTextStream,
	prepareLlmImage,
	type TextConnection,
} from '../../models/text'
import type { ModelOptions } from '../../pipeline/art/models'
import { createReplayFetch } from '../../replay'
import { SpendBudgetError } from '../../usage/spend'
import type { EpubBook, EpubExtraction } from './index'

const classification = obj({
	label: oneOf(['character', 'scene', 'irrelevant']),
	reason: str({ minLength: 1 }),
	characterId: opt(str()),
})
type Classification = {
	label: 'character' | 'scene' | 'irrelevant'
	reason: string
	characterId?: string
}

export interface IllustrationCandidate {
	location: EpubBook['illustrations'][number]
	label: 'character' | 'scene' | 'irrelevant' | 'unclassified'
	reason: string
	characterId?: string
	selected: boolean
}

export type ScreeningContext = ModelOptions & {
	/** Project database and work id activate run-journal reuse per image. */
	db?: DatabaseSync
	workId?: string
	/** Bounded parallelism across illustrations; pass production.textConcurrency (default 6). */
	concurrency?: number
	/** Live preparation progress: one call per settled image. */
	onImageDone?: (archivePath: string, failed: boolean) => void
}

type ScreeningInput = {
	bible: string
	characterIds: readonly string[]
	chapter: string | null
	nearby: string
	archivePath: string
	/** sha256 of the PNG bytes: pins the picture into the journal input hash. */
	imageHash: string
}

const screeningPrompt = loadPrompt('import.screening')

// The spec is a factory because the kernel's context() only sees the input:
// the PNG payload (too heavy for the input hash) is captured by the closure,
// while `imageHash` inside the input pins the picture for journal reuse.
function screeningSpec(
	imageData: string,
	mimeType = 'image/png',
): Omit<AgentSpec<ScreeningInput, Classification>, 'scope'> {
	return {
		prompt: screeningPrompt.ref,
		role: 'visual',
		cache: 'long',
		finishTool: {
			name: 'submit_screening',
			description:
				'Submit the classification verdict for this illustration. Submit exactly once.',
		},
		// The bible and character roster are the stable prefix shared by every
		// illustration of the same book, so the per-image requests hit the
		// provider cache instead of re-sending the book for every picture.
		system: (input) => [
			{ title: 'role', body: screeningPrompt.render({}) },
			{
				title: 'story-bible',
				body: input.bible || '(no bible available yet)',
			},
			...(input.characterIds.length
				? [
						{
							title: 'character-candidates',
							body: `Character IDs eligible for characterId: ${input.characterIds.join(', ')}`,
						},
					]
				: []),
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Archive path: ${input.archivePath}`,
					input.chapter === null
						? 'This illustration is not anchored inside a chapter (cover or front matter); there is no nearby text.'
						: `Chapter: ${input.chapter}\nNearby source text:\n${input.nearby}`,
				].join('\n'),
			},
			{ type: 'image', mimeType, data: imageData },
		],
		task: () =>
			'Classify the illustration and submit the verdict through the submit_screening tool.',
		tools: [],
		output: classification,
		verifierVersion: '1',
		verify: (output, input) => {
			// An invented character id is dropped rather than rejected: the label
			// verdict itself is still sound, and the human selects references.
			if (
				output.label === 'character' &&
				output.characterId !== undefined &&
				!input.characterIds.includes(output.characterId)
			)
				return {
					accepted: { ...output, characterId: undefined },
					rejected: [],
				}
			return { accepted: output, rejected: [] }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'escalate',
	}
}

/** Per-illustration input for screening: the location plus its PNG bytes. */
export interface ScreeningImage {
	location: EpubBook['illustrations'][number]
	png: Uint8Array
	chapter: string | null
	nearby: string
}

export async function decodeScreeningImages(
	extraction: EpubExtraction,
): Promise<ScreeningImage[]> {
	const images: ScreeningImage[] = []
	for (const location of extraction.book.illustrations) {
		const chapter =
			extraction.book.volumes[location.volume].chapters[location.chapter]
		const paragraph = location.paragraph ?? 0
		const nearby =
			location.paragraph === undefined
				? ''
				: chapter.paragraphs
						.slice(Math.max(0, paragraph - 1), paragraph + 2)
						.join('\n')
		const bytes = extraction.images.get(location.archivePath)
		if (!bytes)
			throw new ImportFailureError(
				'invalid_epub',
				`Missing EPUB image: ${location.archivePath}`,
			)
		const png = await sharp(bytes).png().toBuffer()
		images.push({
			location,
			png,
			chapter: location.paragraph === undefined ? null : chapter.title,
			nearby,
		})
	}
	return images
}

/**
 * Classify every illustration concurrently through the agent kernel. Each
 * image is its own structured run — one failure never discards the verdicts
 * already computed for the other illustrations, and the journal reuses
 * finished images when a later attempt re-runs the batch.
 *
 * Per-image failures come back in `failures` instead of throwing: the caller
 * decides how to surface them. Cancellation and explicit budget exhaustion
 * still throw — they are caller-imposed stops, not classification outcomes.
 */
export async function classifyIllustrations(
	images: readonly ScreeningImage[],
	bible: string,
	connection: TextConnection,
	options: ScreeningContext,
	characterIds: readonly string[] = [],
): Promise<{
	candidates: IllustrationCandidate[]
	failures: { archivePath: string; message: string }[]
}> {
	if (!images.length) return { candidates: [], failures: [] }
	const model = buildTextModel(connection)
	const stream = createTextStream({
		fetch: options.replay ? createReplayFetch(options.replay) : undefined,
	})
	const ctx: AgentContext = {
		model,
		stream: (current, context, streamOptions) =>
			stream(current, context, {
				...streamOptions,
				apiKey: connection.apiKey,
				signal: options.signal,
			} as Parameters<typeof stream>[2]),
		apiKey: connection.apiKey,
		...(options.db !== undefined ? { db: options.db } : {}),
		signal: options.signal,
	}
	const lanes = pool(Math.max(1, Math.floor(options.concurrency ?? 6)))
	const failures: { archivePath: string; message: string }[] = []
	const candidates = await Promise.all(
		images.map((image) =>
			lanes.run(async (): Promise<IllustrationCandidate | undefined> => {
				options.signal?.throwIfAborted()
				const imageHash = createHash('sha256').update(image.png).digest('hex')
				const input: ScreeningInput = {
					bible,
					characterIds,
					chapter: image.chapter,
					nearby: image.nearby,
					archivePath: image.location.archivePath,
					imageHash,
				}
				const fail = (message: string) => {
					failures.push({ archivePath: image.location.archivePath, message })
					options.onImageDone?.(image.location.archivePath, true)
					return undefined
				}
				let result: RunResult<Classification>
				try {
					const visionImage = await prepareLlmImage(image.png)
					result = await runStructured(
						{
							...screeningSpec(
								visionImage.bytes.toString('base64'),
								visionImage.mimeType,
							),
							scope: {
								...(options.workId !== undefined
									? { workId: options.workId }
									: {}),
								stage: 'import-screening',
								key: `import-screening:${image.location.archivePath}`,
							},
						},
						input,
						ctx,
					)
				} catch (error) {
					// Cancellation and caller-imposed budget refusals are hard stops for
					// the whole batch, not per-image classification outcomes: the kernel
					// surfaces SpendBudgetError (possibly wrapped in AgentRunError) and
					// cancelled runs as AgentRunError('cancelled'). Recording either as a
					// failure entry would hide the stop behind a fallback report.
					if (error instanceof AgentRunError && error.kind === 'cancelled')
						throw error
					for (
						let current: unknown = error;
						current instanceof Error;
						current = current.cause
					)
						if (current instanceof SpendBudgetError) throw current
					options.signal?.throwIfAborted()
					return fail(error instanceof Error ? error.message : String(error))
				}
				if (result.status === 'escalated') return fail(result.reason)
				if (result.status === 'policy_blocked')
					return fail('screening blocked by content policy')
				const { characterId, ...verdict } = result.value
				options.onImageDone?.(image.location.archivePath, false)
				return {
					location: image.location,
					...verdict,
					...(result.value.label === 'character' &&
						characterId &&
						characterIds.includes(characterId) && { characterId }),
					selected: false,
				}
			}),
		),
	)
	return {
		candidates: candidates.filter(
			(candidate): candidate is IllustrationCandidate =>
				candidate !== undefined,
		),
		failures,
	}
}

/**
 * Zero-cost journal probe for the verify-only rebuild path (restoring the
 * illustration screening verdicts when a session reopens a prepared work
 * without burning model calls): resolves every illustration's screening
 * verdict strictly from journaled runs, keyed by the exact input hash the
 * kernel computes — prompt identity, model identity, screening input
 * (including the image hash) and the output
 * contract fingerprint. Returns undefined the moment anything cannot be
 * proven reusable: no journaled run, an interrupted one, or a stored
 * verdict that no longer validates against the current contract. It never
 * dispatches a model call and never writes to the journal, so reopening a
 * project consumes nothing (docs/ux.md: preparation only starts by
 * explicit action). Verifier exceptions propagate exactly like the
 * kernel's own reuse check — a broken verifier is a real error, not a
 * cache miss.
 */
export function journaledScreeningVerdicts(
	images: readonly ScreeningImage[],
	bible: string,
	connection: TextConnection,
	db: DatabaseSync,
	workId: string,
	characterIds: readonly string[] = [],
): IllustrationCandidate[] | undefined {
	const journal = new AgentRunJournal(db)
	const model = buildTextModel(connection)
	const spec = screeningSpec('')
	const fingerprint = contractFingerprint(spec.output, spec.verifierVersion)
	const validator = compile(spec.output, {
		coerce: true,
		formats,
		unresolvedRefs: 'reject',
	})
	const verdicts: IllustrationCandidate[] = []
	for (const image of images) {
		const imageHash = createHash('sha256').update(image.png).digest('hex')
		const input: ScreeningInput = {
			bible,
			characterIds,
			chapter: image.chapter,
			nearby: image.nearby,
			archivePath: image.location.archivePath,
			imageHash,
		}
		const inputHash = stableInputHash(spec.prompt, model, input, fingerprint)
		const reused = journal.reuse<Classification>(
			workId,
			`import-screening:${image.location.archivePath}`,
			inputHash,
		)
		if (!reused || reused === 'interrupted') return undefined
		if (
			!reusedResultStillValid(
				reused.result,
				spec,
				validator,
				journal.visibleEvidenceIds(reused.runId),
			)
		)
			return undefined
		const { characterId, ...verdict } = reused.result
		verdicts.push({
			location: image.location,
			...verdict,
			...(reused.result.label === 'character' &&
				characterId &&
				characterIds.includes(characterId) && { characterId }),
			selected: false,
		})
	}
	return verdicts
}
