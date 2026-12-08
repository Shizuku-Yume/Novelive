import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { arr, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import sharp from 'sharp'
import {
	type AgentContext,
	AgentRunError,
	type AgentSpec,
	pool,
	type RunResult,
	runStructured,
} from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import {
	buildTextModel,
	createTextStream,
	prepareLlmImage,
	type TextConnection,
} from '../../models/text'
import type { ModelOptions } from '../../pipeline/art/models'
import type { Project } from '../../project'
import { createReplayFetch } from '../../replay'
import { SpendBudgetError } from '../../usage/spend'

/**
 * 插图裁切（规格「插图人物参考」）：筛选之后，视觉模型给每张入选插图里的
 * 每个可识别角色框出全身（或半身）框和脸框，`sharp` 按框裁切到
 * `source/imports/illustrations/crops/`。裁切不关心图片来源——EPUB 导入的
 * 插图和创作者自己拖入的参考图都走这条路（来源只是输入里的 stable id）。
 * 黑白插图只作人物参考；彩色插图（封面、彩页）同时是画风参考候选，
 * `colorMode` 随裁切索引持久化，由设定集 references 的写入方和消费方读取。
 */

/** Pixel box in the coordinate system of the stored illustration PNG
 * (origin top-left, x right, y down). */
export type IllustrationBox = {
	x: number
	y: number
	width: number
	height: number
}

export type IllustrationColorMode = 'color' | 'mono'

/** One character kept from the crop pass: exactly one full-body crop and one
 * face crop, chosen deterministically across every illustration the character
 * was recognized on. */
export type CharacterCrop = {
	characterId: string
	/** Project-relative path of the kept full-body (or half-body) crop. */
	bodyCropPath: string
	/** Project-relative path of the kept face crop. */
	faceCropPath: string
	/** Illustration id the kept crops were cut from. */
	sourceIllustrationId: string
	/** Project-relative path of the stored source illustration. */
	sourceCachePath: string
	/** Pixel boxes of the kept crops, in the source illustration's coordinates. */
	bodyBox: IllustrationBox
	faceBox: IllustrationBox
	/** Colour flag of the source illustration (mono = person reference only). */
	colorMode: IllustrationColorMode
	/** Model identification confidence (0–1) of the kept sighting. */
	confidence: number
}

/** Per-illustration outcome: the colour flag plus every valid character
 * sighting the model submitted (each sighting was cropped; the best one per
 * character is what `characters` keeps). */
export type IllustrationCropResult = {
	id: string
	cachePath: string
	colorMode: IllustrationColorMode
	sightings: {
		characterId: string
		confidence: number
		bodyBox: IllustrationBox
		faceBox: IllustrationBox
		bodyCropPath: string
		faceCropPath: string
	}[]
}

/** Machine-readable crop pass result, persisted at
 * `source/imports/illustrations/crops/index.json` next to the crop files. */
export type IllustrationCropIndex = {
	formatVersion: 1
	/** One entry per selected illustration that produced a valid verdict. */
	illustrations: IllustrationCropResult[]
	/** One entry per recognized character: the kept full-body and face crop. */
	characters: CharacterCrop[]
	/** Illustrations whose crop pass failed (screening-style partial failure);
	 * they stay usable as uncut references. */
	failures: { id: string; message: string }[]
}

export const ILLUSTRATION_CROPS_INDEX_PATH =
	'source/imports/illustrations/crops/index.json'

const cropsPrompt = loadPrompt('import.illustration-crops')

// Gemini-family vision models are trained to return boxes on a normalized
// 0–1000 grid as [ymin, xmin, ymax, xmax]; asking them for pixel coordinates
// produces unreliable regression (boxes landing on empty background), so the
// wire contract is the normalized grid and the verifier converts to pixels
// against the dimensions of the exact image the model saw.
const GRID_SCALE = 1000

/** Sightings whose identification confidence falls below this threshold are
 * dropped before cropping: at this level the model itself signals a guess,
 * and a mis-identified crop (a bystander filed under a roster hero) is worse
 * than a missing one — the character simply keeps references from other
 * illustrations. */
export const MIN_CROP_CONFIDENCE = 0.4

/** Fraction of the face box that must overlap the body box for the sighting
 * to be geometrically sound: the face is part of the figure, so anything
 * less means the model misplaced one of the boxes. Below total containment
 * the body box is first widened to cover the face; a face still mostly
 * outside (or fully disjoint) drops the sighting. */
const FACE_INSIDE_BODY_MIN_OVERLAP = 0.8

const gridBox = obj({
	ymin: int({ minimum: 0, maximum: GRID_SCALE }),
	xmin: int({ minimum: 0, maximum: GRID_SCALE }),
	ymax: int({ minimum: 0, maximum: GRID_SCALE }),
	xmax: int({ minimum: 0, maximum: GRID_SCALE }),
})
const cropSubmission = obj({
	colorMode: oneOf(['color', 'mono']),
	characters: arr(
		obj({
			characterId: str({ minLength: 1 }),
			body: gridBox,
			face: gridBox,
			confidence: opt(num({ minimum: 0, maximum: 1 })),
		}),
	),
})
type GridBox = {
	ymin: number
	xmin: number
	ymax: number
	xmax: number
}

/** The model-facing submission: boxes on the normalized 0–1000 grid. This is
 * the shape the schema validates and the journal records; consumers of the
 * crop pass never see it — the verifier converts it into the pixel-box
 * `CropSubmission` before acceptance. */
export type CropSubmissionWire = {
	colorMode: 'color' | 'mono'
	characters: readonly {
		characterId: string
		body: GridBox
		face: GridBox
		confidence?: number
	}[]
}

/** The accepted crop verdict with boxes converted into the source
 * illustration's pixel coordinates: the shape the crop pass, the persisted
 * index and every downstream consumer work in. */
export type CropSubmission = {
	colorMode: 'color' | 'mono'
	characters: {
		characterId: string
		/** Pixel boxes in the source illustration's coordinate system,
		 * converted from the model's normalized grid by the verifier. */
		body: IllustrationBox
		face: IllustrationBox
		confidence?: number
	}[]
}

/** Converts one normalized-grid edge to pixel positions along an axis.
 * Uses round on both ends (the model estimates fractional positions) and
 * guarantees at least one pixel of extent so a degenerate sliver never
 * reaches `sharp`. Values are already clamped to 0–1000 by the schema. */
function gridEdge(value: number, extent: number) {
	return Math.round((value / GRID_SCALE) * extent)
}

/** Converts a normalized 0–1000 grid box ([ymin, xmin, ymax, xmax]) to a
 * pixel box inside an image of the given dimensions. The conversion refers
 * to the pixel space of the exact PNG the model saw — `decodeCropInput`
 * passes the stored illustration through unresized, so the source pixel
 * space and the model's image share one coordinate system. */
export function gridBoxToPixels(
	box: GridBox,
	width: number,
	height: number,
): IllustrationBox {
	const x = gridEdge(box.xmin, width)
	const y = gridEdge(box.ymin, height)
	const right = gridEdge(box.xmax, width)
	const bottom = gridEdge(box.ymax, height)
	return {
		x,
		y,
		width: Math.max(1, right - x),
		height: Math.max(1, bottom - y),
	}
}

function overlapArea(a: IllustrationBox, b: IllustrationBox) {
	const x = Math.max(a.x, b.x)
	const y = Math.max(a.y, b.y)
	const right = Math.min(a.x + a.width, b.x + b.width)
	const bottom = Math.min(a.y + a.height, b.y + b.height)
	if (right <= x || bottom <= y) return 0
	return (right - x) * (bottom - y)
}

type CropInput = {
	bible: string
	roster: string
	characterIds: readonly string[]
	illustrationId: string
	width: number
	height: number
	/** sha256 of the PNG bytes: pins the picture into the journal input hash. */
	imageHash: string
}

/**
 * Converts the journaled wire submission (normalized 0–1000 grid boxes,
 * exactly what the model sent) into pixel boxes inside an image of the
 * given dimensions, dropping geometrically unsound sightings:
 *
 * - identification confidence below `MIN_CROP_CONFIDENCE` — at that level
 *   the model itself signals a guess, and a mis-identified crop (a
 *   bystander filed under a roster hero) is worse than a missing one;
 * - a face box mostly outside its body box — the face is part of the
 *   figure, so a disjoint or barely-overlapping pair means the model
 *   misplaced one of them and no crop can be trusted. Near-containment
 *   (80–100% overlap) is repaired by widening the body to cover the face.
 *
 * Grid edges are clamped to 0–1000 by the schema, so conversion always
 * lands inside the image bounds. The conversion refers to the pixel space
 * of the exact PNG the model saw: `decodeCropInput` passes the stored
 * illustration through unresized, so source pixels and the model's image
 * share one coordinate system.
 */
export function gridSubmissionToPixels(
	output: CropSubmissionWire,
	width: number,
	height: number,
): CropSubmission {
	const characters: CropSubmission['characters'] = []
	for (const entry of output.characters) {
		if ((entry.confidence ?? 0.5) < MIN_CROP_CONFIDENCE) continue
		const body = gridBoxToPixels(entry.body, width, height)
		const face = gridBoxToPixels(entry.face, width, height)
		const overlap = overlapArea(face, body) / (face.width * face.height)
		if (overlap < FACE_INSIDE_BODY_MIN_OVERLAP) continue
		if (overlap < 1) {
			const x = Math.min(body.x, face.x)
			const y = Math.min(body.y, face.y)
			body.width = Math.max(body.x + body.width, face.x + face.width) - x
			body.height = Math.max(body.y + body.height, face.y + face.height) - y
			body.x = x
			body.y = y
		}
		characters.push({
			characterId: entry.characterId,
			body,
			face,
			...(entry.confidence !== undefined
				? { confidence: entry.confidence }
				: {}),
		})
	}
	return { colorMode: output.colorMode, characters }
}

// The spec is a factory for the same reason as the screening spec: the PNG
// payload (too heavy for the input hash) is captured by the closure while
function cropSpec(
	imageData: string,
	mimeType: string,
): Omit<AgentSpec<CropInput, CropSubmissionWire>, 'scope'> {
	return {
		prompt: cropsPrompt.ref,
		role: 'visual',
		cache: 'long',
		finishTool: {
			name: 'submit_crops',
			description:
				'Submit the character boxes and colour verdict for this illustration. Submit exactly once.',
		},
		// Roster and bible are the stable prefix shared by every illustration of
		// the same book, so per-image requests hit the provider cache.
		system: (input) => [
			{ title: 'role', body: cropsPrompt.render({}) },
			{
				title: 'character-candidates',
				body:
					`Character IDs eligible for characterId: ${input.characterIds.join(', ')}\n\n` +
					input.roster,
			},
			{
				title: 'story-bible',
				body: input.bible || '(no bible available yet)',
			},
		],
		context: (input) => [
			{
				type: 'text',
				text:
					`Illustration: ${input.illustrationId}\n` +
					`Image dimensions: ${input.width} x ${input.height} pixels. ` +
					'Report all boxes on the normalized 0–1000 grid in the order [ymin, xmin, ymax, xmax] as the role instructions specify — never in pixels.',
			},
			{ type: 'image', mimeType, data: imageData },
		],
		task: () =>
			'Locate every recognizable roster character and submit the boxes through the submit_crops tool.',
		tools: [],
		output: cropSubmission,
		verifierVersion: '2',
		verify: (output, input) => {
			// Unknown ids and duplicate ids are dropped, not rejected: the
			// remaining sightings are still sound character references. Boxes
			// inverted by the model (ymax <= ymin or xmax <= xmin) would crop as
			// a one-pixel sliver no repair can save — the sighting is dropped.
			// The grid-to-pixel conversion does not happen here: the schema
			// speaks the wire contract and the journal records what the model
			// sent, so `verify` only filters the wire shape; conversion runs in
			// `gridSubmissionToPixels` on the accepted output.
			const seen = new Set<string>()
			const characters = output.characters.filter((entry) => {
				if (!input.characterIds.includes(entry.characterId)) return false
				if (seen.has(entry.characterId)) return false
				seen.add(entry.characterId)
				return (
					entry.body.ymax > entry.body.ymin &&
					entry.body.xmax > entry.body.xmin &&
					entry.face.ymax > entry.face.ymin &&
					entry.face.xmax > entry.face.xmin
				)
			})
			return { accepted: { ...output, characters }, rejected: [] }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'escalate',
	}
}

/** One illustration to box and crop: a stable id, its stored PNG, and the
 * pixel dimensions the model sees. Sources are indifferent (EPUB imports,
 * creator uploads): the id only keys the journal and the crop index. */
export type IllustrationCropInput = {
	id: string
	cachePath: string
	png: Uint8Array
	width: number
	height: number
}

/** Decodes and normalizes a stored illustration PNG for the crop pass:
 * the bytes the model sees and the dimensions box coordinates refer to. */
export async function decodeCropInput(
	id: string,
	cachePath: string,
	png: Uint8Array,
): Promise<IllustrationCropInput> {
	const normalized = await sharp(png).png().toBuffer()
	const metadata = await sharp(normalized).metadata()
	return {
		id,
		cachePath,
		png: normalized,
		width: metadata.width ?? 0,
		height: metadata.height ?? 0,
	}
}

export type CropIllustrationsOptions = ModelOptions & {
	/** Project database and work id activate run-journal reuse per image. */
	db?: DatabaseSync
	workId?: string
	/** Bounded parallelism across illustrations (default 6). */
	concurrency?: number
	/** 每张插图裁切落定（含失败）时回调一次——准备进度按它推进。 */
	onProgress?: () => void
}

function sanitizeFilePart(value: string) {
	return value.replace(/[^a-zA-Z0-9._-]/g, '-')
}

/**
 * Box every illustration through the vision model, crop the boxes into
 * `source/imports/illustrations/crops/` and persist the machine-readable crop
 * index next to them. Per-image failures are reported in the index instead of
 * throwing — the same partial-failure contract as screening; cancellation and
 * budget exhaustion still throw.
 *
 * Best-crop selection is deterministic: per character the sighting with the
 * highest model confidence wins; ties break on the larger body-box area, then
 * on illustration input order. Exactly one body crop and one face crop per
 * character are kept in the index, but every valid sighting's files stay on
 * disk (the visual workbench can offer them as alternates).
 */
export async function cropIllustrationCharacters(
	project: Project,
	images: readonly IllustrationCropInput[],
	connection: TextConnection,
	bible: string,
	roster: string,
	characterIds: readonly string[],
	options: CropIllustrationsOptions = {},
): Promise<IllustrationCropIndex> {
	const index: IllustrationCropIndex = {
		formatVersion: 1,
		illustrations: [],
		characters: [],
		failures: [],
	}
	if (!images.length) return index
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
	const results = await Promise.all(
		images.map((image, position) =>
			lanes.run(async () => {
				options.signal?.throwIfAborted()
				const fail = (message: string) => {
					index.failures.push({ id: image.id, message })
					options.onProgress?.()
					return undefined
				}
				const normalized = image.png
				const input: CropInput = {
					bible,
					roster,
					characterIds,
					illustrationId: image.id,
					width: image.width,
					height: image.height,
					imageHash: createHash('sha256').update(normalized).digest('hex'),
				}
				let result: RunResult<CropSubmissionWire>
				try {
					const visionImage = await prepareLlmImage(normalized)
					result = await runStructured(
						{
							...cropSpec(
								visionImage.bytes.toString('base64'),
								visionImage.mimeType,
							),
							scope: {
								...(options.workId !== undefined
									? { workId: options.workId }
									: {}),
								stage: 'import-illustration-crops',
								key: `import-illustration-crops:${image.id}`,
							},
						},
						input,
						ctx,
					)
				} catch (error) {
					// Same contract as screening: cancellation and caller-imposed
					// budget refusals are hard stops, never per-image failure entries.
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
					return fail('crop pass blocked by content policy')
				const verdict = gridSubmissionToPixels(
					result.value,
					image.width,
					image.height,
				)
				const sightings: IllustrationCropResult['sightings'] = []
				for (const entry of verdict.characters) {
					const base = `${sanitizeFilePart(image.id)}-${sanitizeFilePart(entry.characterId)}`
					const bodyCropPath = `source/imports/illustrations/crops/${base}-body.png`
					const faceCropPath = `source/imports/illustrations/crops/${base}-face.png`
					const crop = (region: IllustrationBox) =>
						sharp(normalized)
							.extract({
								left: region.x,
								top: region.y,
								width: region.width,
								height: region.height,
							})
							.png()
							.toBuffer()
					await project.writeFile(bodyCropPath, await crop(entry.body))
					await project.writeFile(faceCropPath, await crop(entry.face))
					sightings.push({
						characterId: entry.characterId,
						confidence: entry.confidence ?? 0.5,
						bodyBox: entry.body,
						faceBox: entry.face,
						bodyCropPath,
						faceCropPath,
					})
				}
				options.onProgress?.()
				return {
					position,
					result: {
						id: image.id,
						cachePath: image.cachePath,
						colorMode: result.value.colorMode,
						sightings,
					} satisfies IllustrationCropResult,
				}
			}),
		),
	)
	const area = (region: IllustrationBox) => region.width * region.height
	// Per-character best crop: highest model confidence first, then the larger
	// body box (more figure detail), then the earlier illustration in input
	// order — fully deterministic for a fixed input list.
	const best = new Map<
		string,
		{
			sighting: IllustrationCropResult['sightings'][number]
			position: number
			source: IllustrationCropResult
		}
	>()
	for (const settled of results) {
		if (!settled) continue
		index.illustrations.push(settled.result)
		for (const sighting of settled.result.sightings) {
			const current = best.get(sighting.characterId)
			if (
				!current ||
				sighting.confidence > current.sighting.confidence ||
				(sighting.confidence === current.sighting.confidence &&
					(area(sighting.bodyBox) > area(current.sighting.bodyBox) ||
						(area(sighting.bodyBox) === area(current.sighting.bodyBox) &&
							settled.position < current.position)))
			)
				best.set(sighting.characterId, {
					sighting,
					position: settled.position,
					source: settled.result,
				})
		}
	}
	// Promise.all preserves input order: both the per-illustration list and
	// the position-based tie-break above iterate the same stable sequence.
	index.characters = [...best.entries()]
		.map(([characterId, { sighting, source }]) => ({
			characterId,
			bodyCropPath: sighting.bodyCropPath,
			faceCropPath: sighting.faceCropPath,
			sourceIllustrationId: source.id,
			sourceCachePath: source.cachePath,
			bodyBox: sighting.bodyBox,
			faceBox: sighting.faceBox,
			colorMode: source.colorMode,
			confidence: sighting.confidence,
		}))
		.sort((a, b) => a.characterId.localeCompare(b.characterId))
	await project.writeFile(
		ILLUSTRATION_CROPS_INDEX_PATH,
		JSON.stringify(index, null, '\t'),
	)
	return index
}

/** Read the persisted crop index, or undefined when no crop pass ever
 * completed for this project. */
export async function readIllustrationCropIndex(
	project: Project,
): Promise<IllustrationCropIndex | undefined> {
	try {
		const raw = await project.readFile(ILLUSTRATION_CROPS_INDEX_PATH)
		return JSON.parse(raw.toString('utf8')) as IllustrationCropIndex
	} catch {
		return undefined
	}
}

export type RosterCharacter = {
	id: string
	name: string
	originalName?: string | undefined
	aliases?: readonly string[]
	appearance?: { description: string } | undefined
}

export type CharacterRoster<T extends RosterCharacter = RosterCharacter> = {
	characters: T[]
	roster: string
	characterIds: string[]
}

/**
 * Build the full known-character crop roster from a bible character list
 * (every known character — regardless of `major` or `firstSeenChapter`).
 * Deduplicates by `id` (preserving input order) and produces both the prompt
 * roster text (`roster`) and the accepted ID allowlist (`characterIds`).
 */
export function knownCharacterRoster<T extends RosterCharacter>(
	characters: readonly T[],
): CharacterRoster<T> {
	const seen = new Set<string>()
	const deduped: T[] = []
	for (const character of characters) {
		if (!character.id || seen.has(character.id)) continue
		seen.add(character.id)
		deduped.push(character)
	}
	const roster = deduped
		.map((character) => {
			const names = [character.originalName, ...(character.aliases ?? [])]
				.filter((name): name is string => Boolean(name?.trim()))
				.join(', ')
			const head = `- ${character.id}: ${character.name}${names ? ` (${names})` : ''}`
			return character.appearance?.description
				? `${head}\n  ${character.appearance.description}`
				: head
		})
		.join('\n')
	return {
		characters: deduped,
		roster,
		characterIds: deduped.map(({ id }) => id),
	}
}
