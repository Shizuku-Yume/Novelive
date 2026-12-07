import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { type AssetRegistry, projectFiles } from '@novelive/format/model'
import { compileScript, formatScript } from '@novelive/format/script'
import sharp from 'sharp'
import { expect, test, vi } from 'vitest'
import {
	buildTextModel,
	createTextStream,
} from '../../packages/creator/src/models/text'
import { ArtProduction } from '../../packages/creator/src/pipeline/art'
import * as background from '../../packages/creator/src/pipeline/art/background'
import {
	checkImage,
	spriteFrameIssue,
} from '../../packages/creator/src/pipeline/art/check'
import {
	applyDirectives,
	directChapterArt,
} from '../../packages/creator/src/pipeline/art/director'
import { characterDesignReference } from '../../packages/creator/src/pipeline/art/drawing'
import { saveWebp } from '../../packages/creator/src/pipeline/art/install'
import * as artModels from '../../packages/creator/src/pipeline/art/models'
import {
	type ManifestItem,
	planArt,
	playbackAssetIds,
} from '../../packages/creator/src/pipeline/art/plan'
import {
	type ArtContext,
	createArtContext,
	outputSize,
	resizeProfile,
	writeRegistry,
} from '../../packages/creator/src/pipeline/art/production'
import { spriteMargins } from '../../packages/creator/src/pipeline/art/prompt'
import { auditImage } from '../../packages/creator/src/pipeline/art/review'
import { trimStagingToBudget } from '../../packages/creator/src/pipeline/art/trim'
import {
	drawCostumeBatch,
	drawMainVisual,
	drawStyleSampleBatch,
	redrawCostumeBatch,
} from '../../packages/creator/src/pipeline/art/visual-workbench'
import * as upscale from '../../packages/creator/src/pipeline/postprocess'
import { Project } from '../../packages/creator/src/project'
import { persistOwnedEntries } from '../../packages/creator/src/project/series/ownership'
import { createReplayFetch } from '../../packages/creator/src/replay'
import {
	projectSpend,
	quoteSpend,
	type RunBudget,
	SpendBudgetError,
} from '../../packages/creator/src/usage/spend'
import {
	options as artOptions,
	bible,
	directory,
	empty,
	main,
	picture,
	projectSeed,
	runArt,
	runFailures,
	script,
	service,
} from '../fixtures/cassettes/m1b-art/fixture'
import { kernelSse } from '../fixtures/kernel-sse'

const { readProfiles } = upscale

const replay = {
	directory,
	mode: 'strict',
	fetch: async () => {
		throw new Error('Offline test cannot call upstream')
	},
} as const

// --- Kernel-era art fixtures -------------------------------------------------

type ReviewCheckName =
	| 'identity'
	| 'anchors'
	| 'description'
	| 'style'
	| 'artifacts'

type StyleItemVerdictArgs = { pass: boolean; reason: string }

type VisualAuditArgs = {
	identity: number
	anchors: number
	description: number
	style: number
	artifacts: number
	styleItems: Record<
		'lineWeight' | 'skin' | 'shadowDepth' | 'fragmentTexture',
		StyleItemVerdictArgs
	>
	failedChecks: ReviewCheckName[]
	feedback: string
	styleReferenceFeedback?: string
}

type PainterSlotsArgs = {
	subject: string
	pose: string
	camera: string
	lighting: string
	mood: string
	expressionCue?: string
}

/** Every style item passing, with a one-sentence reason each. */
function passingStyleItems(): VisualAuditArgs['styleItems'] {
	return {
		lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
		skin: { pass: true, reason: '肤色与参考一致。' },
		shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
		fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
	}
}

/** Passing visual-audit tool arguments: every check at the top of the scale. */
function passingAudit(): VisualAuditArgs {
	return {
		identity: 1,
		anchors: 1,
		description: 1,
		style: 1,
		artifacts: 1,
		styleItems: passingStyleItems(),
		failedChecks: [],
		feedback: '',
	}
}

/** Failing visual-audit tool arguments: the named checks drop below 0.5. */
function failingAudit(
	checks: readonly ReviewCheckName[],
	feedback: string,
): VisualAuditArgs {
	const failing = new Set(checks)
	const score = (check: ReviewCheckName) => (failing.has(check) ? 0.2 : 1)
	return {
		identity: score('identity'),
		anchors: score('anchors'),
		description: score('description'),
		style: score('style'),
		artifacts: score('artifacts'),
		styleItems: failing.has('style')
			? {
					lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
					skin: {
						pass: false,
						reason: '肤色发灰发白，比参考暗淡。',
					},
					shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
					fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
				}
			: passingStyleItems(),
		failedChecks: [...checks],
		feedback,
	}
}

/** Painter slot tool arguments; every slot non-empty per the schema. */
function painterSlots(
	content: string,
	expressionCue?: string,
): PainterSlotsArgs {
	return {
		subject: content,
		pose: content,
		camera: content,
		lighting: content,
		mood: content,
		...(expressionCue ? { expressionCue } : {}),
	}
}

type KernelBody = {
	messages?: { content?: unknown }[]
	model?: string
	tools?: { function?: { name?: string } }[]
}

type KernelRequest = {
	tools: string[]
	text: string
	model?: string
	images: number
	body: KernelBody
}

function flattenContent(content: unknown): string {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return content
		.map((part) =>
			typeof part === 'string'
				? part
				: part && typeof part === 'object' && 'text' in part
					? String((part as { text?: unknown }).text ?? '')
					: JSON.stringify(part),
		)
		.join('\n')
}

/** Decode every image part of a kernel request into buffers, in order. */
function kernelImageBuffers(body: KernelBody): Buffer[] {
	const images: Buffer[] = []
	for (const message of body.messages ?? []) {
		if (!Array.isArray(message.content)) continue
		for (const part of message.content) {
			if (!part || typeof part !== 'object') continue
			if ('image_url' in part) {
				const url = (part as { image_url?: { url?: unknown } }).image_url?.url
				if (typeof url === 'string')
					images.push(Buffer.from(url.replace(/^data:[^,]*,/, ''), 'base64'))
			} else if ('data' in part) {
				const data = (part as { data?: unknown }).data
				if (typeof data === 'string') images.push(Buffer.from(data, 'base64'))
			}
		}
	}
	return images
}

function parseKernelBody(body: KernelBody): KernelRequest {
	const text = (body.messages ?? [])
		.map((message) => flattenContent(message.content))
		.join('\n')
	return {
		tools: (body.tools ?? [])
			.map((tool) => tool.function?.name)
			.filter((name): name is string => typeof name === 'string'),
		text,
		model: body.model,
		images: kernelImageBuffers(body).length,
		body,
	}
}

/**
 * Fetch responder speaking the kernel tool-call protocol. `routes.slots`
 * answers painter slot fills, `routes.audit` visual audits; both receive the
 * flattened request for content assertions. Any other request throws.
 */
function kernelFetch(routes: {
	slots?: (request: KernelRequest, call: number) => PainterSlotsArgs
	audit?: (request: KernelRequest, call: number) => VisualAuditArgs
	onRequest?: (request: KernelRequest) => void
}) {
	let slotCalls = 0
	let auditCalls = 0
	return vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = (await new Request(input, init).json()) as KernelBody
		const request = parseKernelBody(body)
		routes.onRequest?.(request)
		if (request.tools.includes('submit_image_slots')) {
			const answer =
				routes.slots?.(request, ++slotCalls) ?? painterSlots('窗光')
			return kernelSse('submit_image_slots', answer)
		}
		if (request.tools.includes('submit_visual_audit')) {
			const answer = routes.audit?.(request, ++auditCalls) ?? passingAudit()
			return kernelSse('submit_visual_audit', answer)
		}
		throw new Error(
			`Unexpected kernel request: tools=${request.tools.join(',')} ${request.text.slice(0, 120)}`,
		)
	})
}

async function projectTest(run: (project: Project) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), 'novelive-m1b-art-'))
	try {
		using project = await Project.create(join(dir, 'project'), {
			...projectSeed,
			volumeIds: ['v1'],
		})
		await run(project)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}

// --- Workbench helpers: the confirm-point-1 candidates/confirmVisual driver
// is gone; tests drive the visual workbench backend (visual-workbench.ts)
// with fixture-level replicates of the session.ts persistence steps. ---------

/** Art context over the fixture options for direct workbench-backend calls. */
function workbenchContext(
	project: Project,
	replayOptions: Parameters<typeof artOptions>[0],
	retries = 1,
	concurrency = 2,
) {
	return createArtContext(
		project,
		artOptions(
			replayOptions,
			'offline-art-image',
			'offline-art-visual',
			{ mode: 'off', tier: 'anime' },
			retries,
			concurrency,
		),
	)
}

/** The costume of a fixture character, which always declares at least one. */
function costumeOf(character: (typeof bible)['characters'][number], index = 0) {
	const costume = character.costumes?.[index]
	if (!costume) throw new Error('fixture character must carry the costume')
	return costume
}

/**
 * Fixture-level replicate of the fixture's internal style confirmation:
 * creator reference images persist through the postprocess pipeline into
 * assets/style/reference-N.webp and the style entry flips to confirmed —
 * the workbench analog of what confirmVisual did with the chosen pool images.
 */
async function confirmStyle(
	ctx: ArtContext,
	creatorReferences: readonly { cachePath: string; description: string }[],
) {
	const references: { path: string; description: string }[] = []
	for (const [index, source] of creatorReferences.entries()) {
		const path = `assets/style/reference-${index + 1}.webp`
		await saveWebp(
			ctx,
			path,
			await ctx.project.readFile(source.cachePath),
			outputSize(ctx, false),
			resizeProfile(ctx),
		)
		await writeRegistry(ctx, async () => {
			const profile = (await readProfiles(ctx.project))[source.cachePath]
				?.profile
			await upscale.recordProfile(
				ctx.project,
				path,
				profile ?? resizeProfile(ctx),
			)
		})
		references.push({ path, description: source.description })
	}
	const { noReferenceImage: _dropped, source, ...rest } = bible.style
	const style = {
		...rest,
		...(source && source.kind !== 'none' ? { source } : {}),
		status: 'confirmed' as const,
		...(references.length ? { references } : {}),
	}
	await writeRegistry(ctx, () =>
		persistOwnedEntries(
			ctx.project,
			ctx.options.readScope ?? ctx.scope,
			ctx.scope,
			projectFiles.style,
			[style],
		),
	)
	return style
}

/** Mean red-channel value of a one-pixel downscale — color discriminator. */
async function pixel(bytes: Buffer) {
	return (await sharp(bytes).resize(1, 1).raw().toBuffer())[0]
}

test('parallel jobs serialize registry updates across art service instances', async () => {
	await projectTest(async (project) => {
		const art = service(project, replay)
		const [day] = await art.register(
			[{ id: 'room/day', kind: 'location', description: 'Sunny' }],
			bible,
		)
		const [cg] = await art.register(
			[{ id: 'cg-window', kind: 'cg', description: 'A window' }],
			bible,
		)
		const { entries } = await art.registry()
		await Promise.all(
			entries.map(({ path }) =>
				project.writeFile(path, Buffer.from('existing image')),
			),
		)
		await Promise.all(
			[day, cg].map((job) => service(project, replay).draw(job, bible)),
		)
		expect((await art.registry()).entries.map(({ status }) => status)).toEqual([
			'drawn',
			'drawn',
		])
	})
})

/** Transparent-margin sprite with a solid centered figure of one color. */
async function solidSprite(width: number, height: number, hex: string) {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
	<rect x="${width / 3}" y="${height / 8}" width="${width / 3}" height="${(height * 7) / 8}" fill="${hex}"/>
	</svg>`
	return sharp(Buffer.from(svg)).png().toBuffer()
}

/** Transparent-margin sprite whose centered figure is noisy, so its PNG
 * re-encoding is several times larger than a solid figure's — a synchronous
 * byte-length discriminator for the audit mock. */
async function noisySprite(width: number, height: number) {
	const channels = 4
	const data = Buffer.alloc(width * height * channels)
	for (let i = 0; i < width * height; i++) {
		const x = i % width
		const y = Math.floor(i / width)
		const inside = x > width / 3 && x < (2 * width) / 3 && y > height / 8
		data[i * channels] = 48
		data[i * channels + 1] = 64
		data[i * channels + 2] = inside ? 150 + ((x * 7 + y * 13) % 100) : 0
		data[i * channels + 3] = inside ? 255 : 0
	}
	return sharp(data, { raw: { width, height, channels } }).png().toBuffer()
}

test('offers the highest-scoring candidate when none pass review', async () => {
	// Round 1 (and only round: retries=0) draws two concurrent candidates. The
	// red one fails identity+artifacts (2 checks), the blue one fails only
	// description (1 check). Neither passes, so the base exhausts into
	// needs_attention — and the persisted candidates must be best-first, the
	// blue single-failure candidate ahead of the red double-failure one.
	const red = await solidSprite(320, 480, '#c03030')
	const blue = await noisySprite(320, 480)
	let renderCall = 0
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: await picture(320, 180, false) }
			renderCall++
			return { bytes: renderCall % 2 === 1 ? red : blue }
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: (request) => {
			const [candidate] = kernelImageBuffers(request.body)
			// The candidate preview is the first audit image. The noisy blue figure
			// re-encodes far larger than the solid red one, so the byte length
			// discriminates the two candidates without decoding.
			const kind = candidate.length > 50_000 ? 'blue' : 'red'
			return kind === 'red'
				? failingAudit(['identity', 'artifacts'], 'Identity off, extra limbs.')
				: failingAudit(['description'], 'Misses the hairpin.')
		},
	})
	try {
		await projectTest(async (project) => {
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				undefined,
				0,
			)
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			const result = await art.draw(job, bible)
			expect(result.status).toBe('needs_attention')
			const attention = await art.attentionCandidates('ada/uniform/neutral')
			expect(attention).toHaveLength(2)
			// Best-first regardless of render order: position 01 is the blue
			// single-failure candidate, position 02 the red double-failure one.
			expect(attention[0].id).toMatch(/^01-/)
			expect(attention[1].id).toMatch(/^02-/)
			const centerPixel = async (path: string) => {
				const { data, info } = await sharp(await project.readFile(path))
					.ensureAlpha()
					.raw()
					.toBuffer({ resolveWithObject: true })
				const center =
					(Math.floor(info.height / 2) * info.width +
						Math.floor(info.width / 2)) *
					info.channels
				return { r: data[center], g: data[center + 1], b: data[center + 2] }
			}
			const first = await centerPixel(attention[0].path)
			const second = await centerPixel(attention[1].path)
			// Blue (#~3040c0) is best (fewest failed checks) and must lead; red
			// (#c03030) trails.
			expect(first.b).toBeGreaterThan(first.r)
			expect(second.r).toBeGreaterThan(second.b)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('picks the highest-scoring passing base candidate regardless of render order', async () => {
	const red = await solidSprite(320, 480, '#c03030')
	const blue = await noisySprite(320, 480)
	let renderCall = 0
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: await picture(320, 180, false) }
			renderCall++
			return { bytes: renderCall % 2 === 1 ? red : blue }
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: (request) => {
			const [candidate] = kernelImageBuffers(request.body)
			const isBlue = candidate.length > 50_000
			const score = isBlue ? 0.95 : 0.6
			return {
				identity: score,
				anchors: score,
				description: score,
				style: score,
				artifacts: score,
				styleItems: passingStyleItems(),
				failedChecks: [],
				feedback: '',
			}
		},
	})
	try {
		await projectTest(async (project) => {
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				undefined,
				0,
			)
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			const result = await art.draw(job, bible)
			expect(result).toEqual({ status: 'drawn' })
			const entry = (await art.registry()).entries.find(
				(item) => item.id === 'ada/uniform/neutral',
			)
			const { data, info } = await sharp(
				await project.readFile(entry?.path ?? ''),
			)
				.ensureAlpha()
				.raw()
				.toBuffer({ resolveWithObject: true })
			const center =
				(Math.floor(info.height / 2) * info.width +
					Math.floor(info.width / 2)) *
				info.channels
			expect(data[center + 2]).toBeGreaterThan(data[center])
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

// ---- slice E: failure-type retry strategies (spec §4.6) ----

/** Render mock returning transparent valid sprites for every portrait call. */
function validSpriteRender() {
	return vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(
			async (_prompt, _refs, { width, height }, transparent) => ({
				bytes: transparent
					? await picture(width, height, true)
					: await picture(width, height, false),
			}),
		)
}

test('waits for the other render before propagating a candidate budget refusal', async () => {
	const releaseRender = Promise.withResolvers<void>()
	const renderRefused = Promise.withResolvers<void>()
	const budgetError = new SpendBudgetError('超出工程预算')
	let otherRenderFinished = false
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementationOnce(async () => {
			await releaseRender.promise
			otherRenderFinished = true
			return { bytes: Buffer.alloc(0) }
		})
		.mockImplementationOnce(async () => {
			renderRefused.resolve()
			throw budgetError
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	try {
		await projectTest(async (project) => {
			const art = service(project, {
				mode: 'replay',
				directory: join(project.root, 'cassettes'),
				fetch: kernelFetch({}),
			})
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			const draw = art.draw(job, bible).catch((error: unknown) => ({
				error,
				otherRenderFinished,
			}))
			try {
				await renderRefused.promise
				await setImmediate()
			} finally {
				releaseRender.resolve()
			}
			expect(await draw).toEqual({
				error: budgetError,
				otherRenderFinished: true,
			})
			expect(render).toHaveBeenCalledTimes(2)
		})
	} finally {
		renderer.mockRestore()
	}
})

test('settles the other audit spend before propagating a candidate budget refusal', async () => {
	const png = await picture(320, 480, true)
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async () => ({ bytes: png }))
	try {
		await projectTest(async (project) => {
			const releaseAudit = Promise.withResolvers<void>()
			const auditRefused = Promise.withResolvers<SpendBudgetError>()
			const budget: RunBudget = { tokens: 0, images: 0, softFraction: 1 }
			const admit = projectSpend(project.database, budget)
			const fetch = kernelFetch({})
			const drawingReplay = {
				mode: 'replay',
				directory: join(project.root, 'cassettes'),
				fetch,
				spend: async (request, send) => {
					const body = (await request.clone().json()) as KernelBody
					if (!parseKernelBody(body).tools.includes('submit_visual_audit'))
						return send(request, { tokens: 0, images: 0 })
					if (budget.tokens === 0)
						budget.tokens = (await quoteSpend(request, budget)).tokens
					try {
						return await admit(request, async (admitted, quote) => {
							await releaseAudit.promise
							return send(admitted, quote)
						})
					} catch (error) {
						if (error instanceof SpendBudgetError) auditRefused.resolve(error)
						throw error
					}
				},
			} satisfies Parameters<typeof service>[1]
			const art = new ArtProduction(project, {
				replay: drawingReplay,
				main,
				fast: main,
				visual: main,
				scope: {
					level: 'work',
					volumeId: 'v1',
					workId: '11111111-1111-4111-8111-111111111111',
				},
				image: {
					baseUrl: 'https://relay.invalid/v1',
					apiKey: 'offline-placeholder',
					model: 'offline-art-image',
					nativeMaxEdge: 1536,
					concurrency: 2,
					retries: 0,
					quality: 'medium',
					postProcess: 'off',
					upscaleTier: 'anime',
				},
			})
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			const auditUsage = () =>
				project.database
					.prepare('SELECT actual_tokens FROM spend_reservation')
					.get()?.actual_tokens
			const draw = art.draw(job, bible).catch((error: unknown) => ({
				error,
				actualTokens: auditUsage(),
			}))
			const error = await auditRefused.promise
			try {
				expect(auditUsage()).toBeNull()
				await vi.waitFor(
					() =>
						expect(
							project.database
								.prepare(
									"SELECT status FROM agent_run WHERE prompt_id = 'art.review-visual' AND status = 'interrupted'",
								)
								.get(),
						).toEqual({ status: 'interrupted' }),
					{ timeout: 5_000 },
				)
			} finally {
				releaseAudit.resolve()
				await vi.waitFor(() => expect(auditUsage()).toBe(27))
			}
			expect(await draw).toEqual({ error, actualTokens: 27 })
			expect(fetch).toHaveBeenCalledTimes(2)
		})
	} finally {
		renderer.mockRestore()
	}
}, 15_000)

test('retries the description failure by refilling slots with the audit feedback', async () => {
	const render = validSpriteRender()
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const painterPrompts: string[] = []
	let slotRequests = 0
	let auditRound = 0
	const fetch = kernelFetch({
		slots: (request) => {
			slotRequests++
			painterPrompts.push(request.text)
			return painterSlots('Ada')
		},
		audit: () => {
			auditRound++
			// Base assets audit both concurrent candidates; fail every audit of
			// round 1 on description, pass round 2.
			return auditRound <= 2
				? failingAudit(['description'], 'The hairpin is missing.')
				: passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				undefined,
				1,
			)
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			expect(await art.draw(job, bible)).toEqual({ status: 'drawn' })
			// Description is the reslot strategy: round 2 refills the slots, so the
			// painter runs once per round — two rounds, two slot fills.
			expect(slotRequests).toBe(2)
			// The retry feedback reaches the second refill as painter input.
			expect(painterPrompts[1]).toContain('Retry feedback to answer:')
			expect(painterPrompts[1]).toContain('The hairpin is missing.')
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('retries the artifacts failure by reseeding without refilling slots', async () => {
	const render = validSpriteRender()
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	let slotRequests = 0
	let auditRound = 0
	const fetch = kernelFetch({
		slots: () => {
			slotRequests++
			return painterSlots('Ada')
		},
		audit: () => {
			auditRound++
			return auditRound <= 2
				? failingAudit(['artifacts'], 'Extra fingers on the left hand.')
				: passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				undefined,
				1,
			)
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			expect(await art.draw(job, bible)).toEqual({ status: 'drawn' })
			// Artifacts is the reseed strategy: the same slots are reused, so the
			// painter fills exactly once for both rounds.
			expect(slotRequests).toBe(1)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('retries the identity failure by reordering identity references to the front', async () => {
	const render = validSpriteRender()
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	let auditRound = 0
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => {
			auditRound++
			return auditRound <= 2
				? failingAudit(['identity'], 'Does not look like Ada.')
				: passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const stylePath = 'assets/style.png'
			const designPath = 'assets/design.png'
			const styleOne = await picture(64, 64, false)
			const design = await solidSprite(64, 96, '#a05020')
			await project.writeFile(stylePath, styleOne)
			await project.writeFile(designPath, design)
			const styled = {
				...bible,
				style: {
					...bible.style,
					references: [{ path: stylePath, description: 'Style' }],
				},
				characters: bible.characters.map((character) => ({
					...character,
					references: [{ path: designPath, description: 'Design' }],
				})),
			}
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				undefined,
				1,
			)
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				styled,
			)
			expect(await art.draw(job, styled)).toEqual({ status: 'drawn' })
			// Round 1 references arrive style-first; the identity failure reorders
			// the identity design reference ahead of the style reference in round 2.
			const firstRoundRefs = render.mock.calls[0][1]
			const roundTwoStart = 2 // two concurrent candidates in round 1
			const secondRoundRefs = render.mock.calls[roundTwoStart][1]
			const firstIndex = (refs: readonly Buffer[]) => ({
				identity: refs.findIndex((ref) => ref.equals(design)),
				style: refs.findIndex((ref) => ref.equals(styleOne)),
			})
			const before = firstIndex(firstRoundRefs)
			const after = firstIndex(secondRoundRefs)
			expect(before.identity).toBeGreaterThan(before.style)
			expect(after.identity).toBeGreaterThanOrEqual(0)
			expect(after.identity).toBeLessThan(after.style)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('retries the style failure by dropping a style reference', async () => {
	const render = validSpriteRender()
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	let auditRound = 0
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => {
			auditRound++
			return auditRound <= 2
				? failingAudit(['style'], 'Off the cel-shaded style.')
				: passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const styleOnePath = 'assets/style-1.png'
			const styleTwoPath = 'assets/style-2.png'
			const designPath = 'assets/design.png'
			const styleOne = await picture(64, 64, false)
			const styleTwo = await solidSprite(64, 64, '#1050a0')
			const design = await solidSprite(64, 96, '#a05020')
			await project.writeFile(styleOnePath, styleOne)
			await project.writeFile(styleTwoPath, styleTwo)
			await project.writeFile(designPath, design)
			const styled = {
				...bible,
				// The identity design reference joins the style references in
				// the generation request; the style-drop retry must never drop it.
				characters: bible.characters.map((character) => ({
					...character,
					references: [{ path: designPath, description: 'Design' }],
				})),
				style: {
					...bible.style,
					references: [
						{ path: styleOnePath, description: 'Style one' },
						{ path: styleTwoPath, description: 'Style two' },
					],
				},
			}
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				undefined,
				1,
			)
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				styled,
			)
			expect(await art.draw(job, styled)).toEqual({ status: 'drawn' })
			// Round 1 carries both style references plus the identity design
			// reference; the style failure drops the trailing style reference, so
			// round 2 carries exactly one fewer.
			const roundOneRefs = render.mock.calls[0][1]
			const roundTwoRefs = render.mock.calls[2][1]
			expect(roundOneRefs).toHaveLength(3)
			expect(roundTwoRefs).toHaveLength(2)
			// The dropped reference is a style one: both surviving references still
			// include the identity design reference.
			expect(roundTwoRefs.some((ref) => ref.equals(design))).toBe(true)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('confirms the style card and costume candidates, stages the chapter and draws canonical assets in strict replay', async () => {
	await projectTest(async (project) => {
		const {
			art,
			batch,
			mainVisual,
			style,
			manifest,
			jobs,
			results,
			confirmed,
			chapter,
		} = await runArt(project, replay)
		// The workbench style card finalizes on the creator reference images
		// themselves — no three-visual confirm page — and exactly one main
		// visual is drawn afterwards for the accent color and cover only.
		expect(mainVisual.cachePath).toBe('assets/style/main-visual.webp')
		expect(batch.candidates).toHaveLength(3)
		expect(
			batch.candidates.every(({ cachePath }) =>
				cachePath.startsWith('candidates/characters/ada/uniform/costume-'),
			),
		).toBe(true)
		expect(style.references?.map(({ path }) => path)).toEqual([
			'assets/style/reference-1.webp',
		])
		expect(
			(await project.read(projectFiles.style({ level: 'series' }))).entries,
		).toEqual([style])
		expect(manifest.script).toContain(
			'@show ada/uniform/furious center\n@cg cg-window\nada: 窗外下雨了。 #0010',
		)
		expect((await project.read(projectFiles.chapter(chapter))).cg).toEqual([
			{ id: 'cg-window', description: 'Ada 在教室窗前' },
		])
		expect(jobs.map(({ assetId }) => assetId)).toEqual([
			'room/day',
			'room/rain',
			'ada/uniform/neutral',
			'ada/uniform/angry',
			'cg-window',
			'ada/coat/neutral',
		])
		expect(results).toEqual(jobs.map(() => ({ status: 'drawn' })))
		const { entries } = await art.registry()
		expect(entries.find((entry) => entry.id === 'cg-window')?.depicts).toEqual({
			characters: ['ada/uniform'],
			location: 'room',
		})
		const profiles = await readProfiles(project)
		for (const entry of entries.filter(({ id }) => id.startsWith('room/')))
			expect(profiles[entry.path]?.profile).toEqual({
				mode: 'off',
				tier: 'anime',
			})
		const stagedCostume = manifest.script.replace(
			'@show ada/coat/neutral center',
			'@costume ada/coat',
		)
		const compiled = compileScript(stagedCostume, {
			assets: entries,
			speakers: ['ada'],
			paragraphIds: ['p0001'],
		})
		expect(
			compiled.ok &&
				compiled.scenes[0].beats
					.flatMap(({ actions }) => actions)
					.find(({ name }) => name === 'costume')?.assets,
		).toEqual([{ id: 'ada/coat/neutral' }])
		expect(
			entries.find((entry) => entry.id === 'ada/uniform/angry')?.aliases,
		).toEqual(['ada/uniform/furious'])
		for (const entry of entries) {
			const portrait = entry.type === 'character' || entry.type === 'expression'
			expect(entry.status).toBe('drawn')
			expect(
				await sharp(await project.readFile(entry.path)).metadata(),
			).toMatchObject({
				format: 'webp',
				width: portrait ? 2048 : 2560,
				height: portrait ? 3072 : 1440,
				hasAlpha: portrait,
			})
		}
		const noRecording = service(project, {
			...replay,
			directory: join(directory, 'absent'),
		})
		for (const job of jobs)
			expect(await noRecording.draw(job, confirmed)).toEqual({
				status: 'drawn',
			})
	})
}, 45_000)

test('bounds chapter review quotes without shrinking generation references or saved images', async () => {
	const budget: RunBudget = { tokens: 1000000, images: 0 }
	const render = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, refs, size) => {
			expect(await sharp(refs[0]).metadata()).toMatchObject({
				width: 3840,
				height: 2160,
			})
			return { bytes: await picture(size.width, size.height, false) }
		})
	const postprocess = vi
		.spyOn(upscale, 'postprocess')
		.mockImplementation(async (image, { target, fit }) =>
			sharp(image)
				.resize({ ...target, fit })
				.png()
				.toBuffer(),
		)
	const auditImages: Buffer[][] = []
	const fetch = kernelFetch({
		audit: (request) => {
			auditImages.push(kernelImageBuffers(request.body))
			return passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const path = 'assets/style/reference.png'
			const original = await picture(3840, 2160, false)
			await project.writeFile(path, original)
			const art = new ArtProduction(project, {
				replay: { ...replay, mode: 'replay', fetch },
				main,
				fast: main,
				visual: { ...main, vision: true },
				image: {
					baseUrl: main.baseUrl,
					apiKey: main.apiKey,
					model: 'offline-art-image',
					nativeMaxEdge: 2048,
					concurrency: 1,
					retries: 0,
					quality: 'medium',
					postProcess: 'single',
					upscaleTier: 'anime',
				},
			})
			const confirmed = {
				...bible,
				style: {
					...bible.style,
					status: 'confirmed' as const,
					references: [{ path, description: 'Style' }],
				},
			}
			const [job] = await art.register(
				[{ id: 'cg-window', kind: 'cg', description: 'A window' }],
				confirmed,
			)
			expect(await art.draw(job, confirmed)).toEqual({ status: 'drawn' })
			expect(postprocess).toHaveBeenCalledTimes(1)
			expect(
				await sharp(postprocess.mock.calls[0][0]).metadata(),
			).toMatchObject({ width: 2048, height: 1152 })
			const entry = (await art.registry()).entries.find(
				(entry) => entry.id === job.assetId,
			)
			const profiles = await readProfiles(project)
			expect(entry && profiles[entry.path]?.profile).toEqual({
				mode: 'single',
				tier: 'anime',
			})
			expect(await project.readFile(path)).toEqual(original)
			// The round's candidates audit with the candidate preview plus the
			// style reference; identical candidates may dedupe through the journal.
			expect(auditImages.length).toBeGreaterThanOrEqual(1)
			for (const images of auditImages) {
				expect(images).toHaveLength(2)
				for (const image of images)
					expect(await sharp(image).metadata()).toMatchObject({
						width: 1536,
						height: 864,
					})
				const request = (withImages: boolean) =>
					new Request('https://example.invalid/v1/chat/completions', {
						method: 'POST',
						body: JSON.stringify({
							max_tokens: 4096,
							messages: [
								{
									role: 'user',
									content: [
										{ type: 'text', text: 'Visually audit' },
										...(withImages ? images : []).map((image) => ({
											type: 'image_url',
											image_url: {
												url: `data:image/png;base64,${image.toString('base64')}`,
											},
										})),
									],
								},
							],
						}),
					})
				// Full-size 1536x864 audit images: OpenAI scales the short side to
				// 768 → 1365x768 → 3x2 tiles → 85 + 170 × 6 = 1105 tokens each.
				expect(
					(await quoteSpend(request(true), budget)).tokens -
						(await quoteSpend(request(false), budget)).tokens,
				).toBe(2 * 1105)
			}
		})
	} finally {
		render.mockRestore()
		postprocess.mockRestore()
	}
}, 30_000)

test('surfaces the upscaler failure instead of silently drawing unprocessed', async () => {
	const render = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, size, alpha) => ({
			bytes: await picture(size.width, size.height, alpha),
		}))
	const fetch = kernelFetch({})
	try {
		await projectTest(async (project) => {
			vi.stubEnv('NL_UPSCALE_DIR', join(project.root, 'missing-upscaler'))
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				{
					mode: 'single',
					tier: 'fast',
				},
			)
			const [job] = await art.register(
				[{ id: 'room/day', kind: 'location', description: 'Sunny' }],
				bible,
			)
			// The configured postprocess cannot run without the upscaler binary:
			// the failure propagates to the caller instead of degrading the image
			// to a silently un-upscaled resize.
			await expect(art.draw(job, bible)).rejects.toThrow()
		})
	} finally {
		vi.unstubAllEnvs()
		render.mockRestore()
	}
})

test('candidates retain their applied profile and base redraws keep existing variants compatible', async () => {
	const render = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, size, alpha) => ({
			bytes: await picture(size.width, size.height, alpha),
		}))
	const fetch = kernelFetch({})
	const postprocess = vi
		.spyOn(upscale, 'postprocess')
		.mockImplementation(async (image, { target, fit }) =>
			sharp(image)
				.resize({ ...target, fit })
				.png()
				.toBuffer(),
		)
	try {
		await projectTest(async (project) => {
			const profile = { mode: 'single', tier: 'fast' } as const
			const drawingOptions = artOptions(
				{ ...replay, mode: 'replay', fetch },
				'offline-art-image',
				'offline-art-visual',
				profile,
			)
			const ctx = createArtContext(project, drawingOptions)
			const [ada] = bible.characters
			// The costume batch postprocesses each of its 3 candidates with the
			// configured profile and records exactly that profile per candidate.
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(postprocess).toHaveBeenCalledTimes(3)
			const portrait = batch.candidates[0]
			const records = await readProfiles(project)
			expect(records[portrait.cachePath]?.profile).toEqual(profile)

			// The single post-finalize main visual postprocesses with the same
			// configured profile, replacing the confirm-point-1 visual pool.
			const mainVisual = await drawMainVisual(ctx, {
				...bible,
				style: { ...bible.style, status: 'confirmed' },
			})
			expect(postprocess).toHaveBeenCalledTimes(4)
			expect(
				(await readProfiles(project))[mainVisual.cachePath]?.profile,
			).toEqual(profile)

			// Style confirmation in the workbench persists the creator reference
			// itself: bytes copy through saveWebp's resize path (never upscaled),
			// and the recorded profile is the resize profile of the confirming
			// context — here the 'detail' tier of a reconfigured pipeline.
			const imported = 'assets/imported.png'
			await project.writeFile(imported, await picture(32, 24, false))
			const changedOptions = artOptions(
				{ ...replay, mode: 'replay', fetch },
				'offline-art-image',
				'offline-art-visual',
				{ mode: 'double', tier: 'detail' },
			)
			const changed = new ArtProduction(project, changedOptions)
			const style = await confirmStyle(
				createArtContext(project, changedOptions),
				[{ cachePath: imported, description: '创作者参考' }],
			)
			expect(records[imported]).toBeUndefined()
			expect(postprocess).toHaveBeenCalledTimes(4)
			const baseId = 'ada/uniform/neutral'
			const basePath = `assets/characters/${baseId}.webp`
			const profiles = await readProfiles(project)
			expect(profiles[style.references?.[0].path ?? '']?.profile).toEqual({
				mode: 'off',
				tier: 'detail',
			})
			// The workbench character finalize installs a costume candidate as
			// the neutral base (session.ts installCostumeCandidate); registering
			// the expression first creates the base entry adopt overwrites.
			const [base, variant] = await changed.register(
				[
					{
						id: 'ada/uniform/angry',
						kind: 'expression',
						description: '眉毛压低',
					},
				],
				bible,
			)
			expect(base.assetId).toBe(baseId)
			await changed.adopt(baseId, portrait.cachePath)
			expect((await readProfiles(project))[basePath]?.profile).toEqual(profile)
			expect(await changed.draw(variant, bible)).toEqual({ status: 'drawn' })
			const path = 'candidates/redraw.webp'
			expect(await changed.redraw(base, bible, undefined, { path })).toEqual({
				status: 'drawn',
			})
			const adopted = await changed.adopt(baseId, path)
			const after = await readProfiles(project)
			expect(after[adopted]?.profile).toEqual(profile)
			const variantPath =
				(await changed.registry()).entries.find(
					({ id }) => id === variant.assetId,
				)?.path ?? ''
			expect(after[variantPath]?.profile).toEqual(profile)
			// 3 costume candidates + the main visual + the expression variant +
			// the base redraw upscale with the configured profile; nothing else
			// ever upscales.
			expect(postprocess).toHaveBeenCalledTimes(6)
			for (const [, options] of postprocess.mock.calls)
				expect(options).toMatchObject(profile)
			const adoptedImported = await changed.adopt(baseId, imported)
			expect((await readProfiles(project))[adoptedImported]?.profile).toEqual(
				profile,
			)
		})
	} finally {
		postprocess.mockRestore()
		render.mockRestore()
	}
}, 45_000)

test('uses three WebP placeholder families, but preserves pending status for unsupported capabilities', async () => {
	await projectTest(async (project) => {
		const { art, results } = await runFailures(project, replay)
		expect(results).toEqual([
			{ status: 'placeholder', issue: '图片无法解码。' },
			{ status: 'placeholder', issue: '图片无法解码。' },
			// Review exhaustion with audited candidates is a manual-pick state,
			// never a placeholder: both candidates persist best-first.
			{
				status: 'needs_attention',
				issue: '发卡缺失',
				candidates: [
					{
						id: expect.stringMatching(/^01-/),
						path: expect.stringContaining(
							'candidates/attention/cg-rejected/01-',
						),
					},
					{
						id: expect.stringMatching(/^02-/),
						path: expect.stringContaining(
							'candidates/attention/cg-rejected/02-',
						),
					},
					{
						id: expect.stringMatching(/^03-/),
						path: expect.stringContaining(
							'candidates/attention/cg-rejected/03-',
						),
					},
					{
						id: expect.stringMatching(/^04-/),
						path: expect.stringContaining(
							'candidates/attention/cg-rejected/04-',
						),
					},
				],
			},
			{ status: 'unsupported', issue: expect.stringContaining('能力不支持') },
			{ status: 'placeholder', issue: expect.stringContaining('内容审核拒绝') },
		])
		const { entries } = await art.registry()
		const placeholders = []
		for (const entry of [entries[0], entries[1], entries[4]]) {
			expect(entry.status).toBe('placeholder')
			const bytes = await project.readFile(entry.path)
			placeholders.push(bytes)
			expect(await sharp(bytes).metadata()).toMatchObject({
				format: 'webp',
				hasAlpha: entry.type === 'character',
				width: entry.type === 'character' ? 1024 : 1920,
				height: entry.type === 'character' ? 1536 : 1080,
			})
		}
		expect(placeholders[0].equals(placeholders[1])).toBe(false)
		expect(entries[2].status).toBe('needs_attention')
		const attention = await art.attentionCandidates('cg-rejected')
		expect(attention).toHaveLength(4)
		for (const candidate of attention)
			expect(
				await sharp(await project.readFile(candidate.path)).metadata(),
			).toMatchObject({ format: 'webp' })
		expect(entries[3].status).toBe('pending')
		await expect(project.readFile(entries[3].path)).rejects.toMatchObject({
			code: 'ENOENT',
		})
	})
}, 30_000)

test('missing strict cassettes fail closed, not as asset placeholders', async () => {
	await projectTest(async (project) => {
		const art = service(project, {
			...replay,
			directory: join(directory, 'absent'),
		})
		const [job] = await art.register(
			[{ id: 'cg-absent', kind: 'cg', description: '无回放' }],
			bible,
		)
		// The kernel surfaces a missing strict cassette as a network-class
		// model error rather than the raw cassette message; either way the draw
		// must fail closed and never substitute a placeholder.
		await expect(art.draw(job, bible)).rejects.toThrow()
		expect((await art.registry()).entries[0].status).toBe('pending')
	})
})

test('a moderation rewrite does not consume the technical redraw budget', async () => {
	// Base assets draw 2 concurrent candidates per round. Round 1: one
	// candidate is moderated, the other undecodable — no technically valid
	// candidate, so the round retries with the moderation adjustment (not the
	// technical budget). Round 2: both candidates decode; the technical issue
	// of round 1 must not leak into the prompt.
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockResolvedValueOnce({
			error: { code: 'moderation', message: '内容审核拒绝' },
		})
		.mockResolvedValueOnce({ bytes: Buffer.from('not an image') })
		.mockImplementation(async (_prompt, _refs, size, alpha) => ({
			bytes: await picture(size.width, size.height, alpha),
		}))
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({})
	try {
		await projectTest(async (project) => {
			const art = service(project, { ...replay, mode: 'replay', fetch })
			const [job] = await art.register(
				[{ id: 'cg-moderated-redraw', kind: 'cg', description: '窗边' }],
				bible,
			)
			expect(await art.draw(job, bible)).toEqual({ status: 'drawn' })
			expect(render).toHaveBeenCalledTimes(4)
			expect(render.mock.calls[2][0]).toContain('请收敛描写')
			expect(render.mock.calls[2][0]).not.toContain('图片无法解码')
		})
	} finally {
		renderer.mockRestore()
	}
})

test('a reduced-sensitivity expression audit checks the adapted saved cue independently', async () => {
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, { width, height }) => ({
			bytes: await picture(width, height, true),
		}))
	const auditRequests: string[] = []
	const fetch = kernelFetch({
		slots: (request) =>
			request.text.includes('Image brief (expression):')
				? {
						subject: 'Ada tilts her head.',
						pose: 'Slight head tilt.',
						camera: 'Medium close-up.',
						lighting: 'Soft window light.',
						mood: 'Quiet.',
						expressionCue: 'One brow raised, eyes wide, lips parted.',
					}
				: painterSlots('Ada in a blue uniform.'),
		audit: (request) => {
			auditRequests.push(request.text)
			return passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const baseArt = service(project, { ...replay, mode: 'replay', fetch })
			const originalCue = 'Morbid curiosity at a bloody sight'
			const [base, expression] = await baseArt.register(
				[
					{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' },
					{
						id: 'ada/uniform/curious',
						kind: 'expression',
						description: originalCue,
					},
				],
				bible,
			)
			expect(await baseArt.draw(base, bible)).toEqual({ status: 'drawn' })
			const art = new ArtProduction(project, {
				main,
				fast: main,
				visual: main,
				replay: { ...replay, mode: 'replay', fetch },
				desensitized: true,
				image: {
					baseUrl: main.baseUrl,
					apiKey: main.apiKey,
					model: 'offline-art-image',
					nativeMaxEdge: 1536,
					concurrency: 2,
					retries: 1,
					quality: 'medium',
					postProcess: 'off',
					upscaleTier: 'anime',
				},
			})
			expect(await art.draw(expression, bible)).toEqual({ status: 'drawn' })
			const audit = auditRequests.find((prompt) =>
				prompt.includes('Character preservation context:'),
			)
			expect(audit).toContain('Adapted image brief: Ada tilts her head.')
			// Expressions compile with fixed lighting, so the painter's lighting
			// slot never reaches the audit brief — same as the image prompt.
			expect(audit).not.toContain('Soft window light')
			expect(audit).toContain(
				"Saved expression cue (verify independently of the painter's rewrite): One brow raised, eyes wide, lips parted.",
			)
			expect(audit).not.toContain(originalCue)
		})
	} finally {
		renderer.mockRestore()
	}
})

test('base asset with audited candidates enters needs_attention instead of placeholder on provider-outcome stop', async () => {
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, size, alpha) =>
			render.mock.calls.length <= 2
				? { bytes: await picture(size.width, size.height, alpha) }
				: {
						error: {
							code: 'network',
							message: 'provider stopped regeneration',
						},
						doNotRegenerate: true,
					},
		)
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		audit: () => failingAudit(['description'], '窗外无雨'),
	})
	try {
		await projectTest(async (project) => {
			const art = service(project, { ...replay, mode: 'replay', fetch })
			const [job] = await art.register(
				[{ id: 'cg-provider-outcome', kind: 'cg', description: '窗边' }],
				bible,
			)
			const result = await art.draw(job, bible)
			expect(result.status).toBe('needs_attention')
			expect(render).toHaveBeenCalledTimes(4)
			const attention = await art.attentionCandidates('cg-provider-outcome')
			expect(attention).toHaveLength(2)
			const entry = (await art.registry()).entries.find(
				(item) => item.id === 'cg-provider-outcome',
			)
			expect(entry?.status).toBe('needs_attention')
			expect(entry).toBeDefined()
			if (entry)
				await expect(project.readFile(entry.path)).rejects.toMatchObject({
					code: 'ENOENT',
				})
		})
	} finally {
		renderer.mockRestore()
	}
})

test.each(['generation', 'audit'] as const)(
	'moderation on the final retry round (%s) still runs one desensitized rewrite',
	async (source) => {
		const render = vi
			.fn<ReturnType<typeof artModels.imageRenderer>>()
			.mockImplementation(async (_prompt, _refs, size, alpha) => {
				const call = render.mock.calls.length
				if (source === 'generation' && (call === 3 || call === 4))
					return { error: { code: 'moderation', message: '内容审核拒绝' } }
				return { bytes: await picture(size.width, size.height, alpha) }
			})
		const renderer = vi
			.spyOn(artModels, 'imageRenderer')
			.mockReturnValue(render)
		let auditCalls = 0
		const slotRequests: string[] = []
		const innerFetch = kernelFetch({
			slots: (request) => {
				slotRequests.push(request.text)
				return painterSlots('窗光')
			},
			audit: () =>
				auditCalls <= 2
					? failingAudit(['artifacts'], '有伪影')
					: passingAudit(),
		})
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			const bodyText =
				typeof init?.body === 'string'
					? init.body
					: await new Request(input, init).text()
			const body = JSON.parse(bodyText) as KernelBody
			const tools = (body.tools ?? [])
				.map((tool) => tool.function?.name)
				.filter((name): name is string => typeof name === 'string')
			if (tools.includes('submit_visual_audit')) {
				auditCalls++
				if (source === 'audit' && (auditCalls === 3 || auditCalls === 4))
					return Response.json(
						{ error: { message: 'content_filter: blocked' } },
						{ status: 400 },
					)
			}
			return innerFetch(input, init)
		})
		try {
			await projectTest(async (project) => {
				const art = service(project, { ...replay, mode: 'replay', fetch })
				const [job] = await art.register(
					[
						{
							id: 'cg-final-round-moderation',
							kind: 'cg',
							description: '窗边',
						},
					],
					bible,
				)
				expect(await art.draw(job, bible)).toEqual({ status: 'drawn' })
				expect(render).toHaveBeenCalledTimes(6)
				expect(render.mock.calls[4][0]).toContain('请收敛描写')
				expect(slotRequests).toHaveLength(2)
				expect(slotRequests[1]).toContain('Keep the adaptation non-graphic')
			})
		} finally {
			renderer.mockRestore()
		}
	},
)

test('rejects mismatched derivation sizes and RGB transparency, not legitimate RGBA PNG sprites', async () => {
	const target = { width: 64, height: 96 }
	const png = await picture(64, 96, true)
	expect(
		await checkImage(png, target, { transparent: true, variant: false }),
	).toHaveProperty('png')
	expect(
		await checkImage(await picture(64, 96, false), target, {
			transparent: true,
			variant: false,
		}),
	).toMatchObject({ unsupported: true })
	expect(
		await checkImage(await picture(32, 48, true), target, {
			transparent: true,
			variant: false,
			base: png,
		}),
	).toEqual({ issue: '差分图尺寸与基准图不一致。' })
})

test('restores a narrow expression crown without accepting clipped bases or shifted edits', async () => {
	const target = { width: 400, height: 600 }
	const sprite = (crown: string, join = 'M199 3h2v4h-2Z') =>
		sharp(
			Buffer.from(
				`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><path fill="#259" d="${crown} ${join} M201 7Q310 80 285 215L350 600H50l65-385Q90 80 199 7Z"/></svg>`,
			),
		)
			.png()
			.toBuffer()
	const base = await sprite('M199 1h2v2h-2Z')
	const drift = await sprite('M199 0h2v3h-2Z')
	const clipped = await sprite('M175 0h50v3h-50Z')
	const misalignedSeam = await sprite('M199 0h2v3h-2Z', 'M207 3h2v4h-2Z')
	const disconnectedTip = await sprite('M194 1h2v1h-2Z M199 1h2v2h-2Z')
	const checks = { transparent: true, variant: false }
	const fixed = await checkImage(drift, target, { ...checks, base })
	expect(fixed).toHaveProperty('png')
	if ('png' in fixed) {
		const raw = (input: Buffer) => sharp(input).raw().toBuffer()
		expect((await raw(fixed.png)).subarray(0, 400 * 4 * 3)).toEqual(
			(await raw(base)).subarray(0, 400 * 4 * 3),
		)
	}
	const flaredHair = 'M193 3h14v4h-14Z'
	const hairBase = await sprite('M199 1h2v1l5 1h-12l5-1Z', flaredHair)
	const hairEdit = await sprite('M199 0h2v2l5 1h-12l5-1Z', flaredHair)
	expect(
		await checkImage(hairEdit, target, { ...checks, base: hairBase }),
	).toHaveProperty('png')
	// 2px ahoge tip (0.5% of width) with no base is now tolerated as a stray tip,
	// and rejected crown restorations of 2px tips leave y=0 un-restored rather than
	// copying base's top rows.
	expect(await checkImage(drift, target, checks)).toHaveProperty('png')
	for (const [input, reference] of [
		[misalignedSeam, base],
		[drift, disconnectedTip],
	] as const) {
		const out = await checkImage(input, target, { ...checks, base: reference })
		expect(out).toHaveProperty('png')
		if ('png' in out) {
			const raw = (bytes: Buffer) => sharp(bytes).raw().toBuffer()
			expect((await raw(out.png)).subarray(0, 400 * 4 * 3)).not.toEqual(
				(await raw(reference)).subarray(0, 400 * 4 * 3),
			)
		}
	}
	// Wider crowns (2.5% of width: within restoreExpressionCrown's 5% cap, above
	// the 1.2% edge-contact tolerance) still fail when restoration rejects them.
	const wideJoin = 'M195 3h10v4h-10Z'
	const wideBase = await sprite('M195 1h10v2h-10Z', wideJoin)
	const wideDrift = await sprite('M195 0h10v3h-10Z', wideJoin)
	const wideMisaligned = await sprite('M195 0h10v3h-10Z', 'M215 3h10v4h-10Z')
	const wideDisconnected = await sprite(
		'M185 1h2v1h-2Z M195 1h10v2h-10Z',
		wideJoin,
	)
	expect(
		await checkImage(wideDrift, target, { ...checks, base: wideBase }),
	).toHaveProperty('png')
	for (const [input, reference] of [
		[clipped, base],
		[wideMisaligned, wideBase],
		[wideDrift, wideDisconnected],
	] as const) {
		expect(
			await checkImage(input, target, { ...checks, base: reference }),
		).toEqual({
			issue: spriteFrameIssue,
		})
	}
})

test.each([
	{
		name: 'a passing audit draws with the style reference',
		appearance: undefined,
		verdict: passingAudit(),
		status: 'drawn',
	},
	{
		name: 'a style mismatch blocks and exhausts into needs_attention',
		appearance: { description: ' ' },
		verdict: failingAudit(['style'], 'Use thicker black contours.'),
		// Review exhaustion on a base asset with audited candidates is a
		// manual-pick state, never a placeholder (spec §4.6).
		status: 'needs_attention',
	},
])(
	'shares a fallback base-sprite brief when $name',
	async ({ appearance, verdict, status }) => {
		const description = 'A red fox with a white-tipped tail.'
		const style = 'Thick black contours with flat shading.'
		const render = vi
			.fn<ReturnType<typeof artModels.imageRenderer>>()
			.mockImplementation(async (_prompt, _refs, { width, height }) => ({
				bytes: await picture(width, height, true),
			}))
		const renderer = vi
			.spyOn(artModels, 'imageRenderer')
			.mockReturnValue(render)
		const textCalls: { prompt: string; images: number; tools: string[] }[] = []
		const fetch = kernelFetch({
			slots: () => painterSlots('The subject looks up.'),
			audit: () => ({
				...verdict,
				styleReferenceFeedback: 'The reference uses a cool palette.',
			}),
			onRequest: (request) => {
				textCalls.push({
					prompt: request.text,
					images: request.images,
					tools: request.tools,
				})
			},
		})
		try {
			await projectTest(async (project) => {
				const path = 'assets/style.png'
				await project.writeFile(path, await picture(320, 180, false))
				const [ada] = bible.characters
				const styled = {
					...bible,
					characters: [
						{
							...ada,
							description,
							appearance,
							costumes: undefined,
							references: undefined,
						},
					],
					style: {
						...bible.style,
						description: style,
						references: [{ path, description: 'Style' }],
					},
				}
				const art = service(
					project,
					{ ...replay, mode: 'replay', fetch },
					undefined,
					undefined,
					undefined,
					0,
				)
				const [base] = await art.register(
					[{ id: 'ada/uniform/neutral', kind: 'character', description: '' }],
					styled,
				)
				expect((await art.draw(base, styled)).status).toBe(status)
				// Base assets draw 2 concurrent candidates of one round; the painter
				// slots fill once per round and both candidates audit.
				expect(render).toHaveBeenCalledTimes(2)
				expect(render.mock.calls[0][0]).toContain(description)
				expect(render.mock.calls[0][0]).toContain(style)
				expect(render.mock.calls[0][1]).toHaveLength(1)
				const slotsCalls = textCalls.filter((call) =>
					call.tools.includes('submit_image_slots'),
				)
				const auditCalls = textCalls.filter((call) =>
					call.tools.includes('submit_visual_audit'),
				)
				expect(slotsCalls).toHaveLength(1)
				expect(slotsCalls[0].prompt).toContain(
					`Image brief (character): ${description}`,
				)
				expect(auditCalls).toHaveLength(2)
				expect(auditCalls[0].prompt).toContain(
					`Original image brief (verify independently of the painter's rewrite): ${description}`,
				)
				// The painter sees the style reference even without an identity
				// reference: the audit is the reference comparison, never the
				// withdrawn text-only wording.
				expect(auditCalls[0].prompt).not.toContain(
					'Judge the blocking style check only against this written style description',
				)
				expect(auditCalls[0].prompt).not.toContain(
					'The painter could not see the style images',
				)
				expect(auditCalls[0].prompt).toContain('Match how it is drawn')
				expect(auditCalls[0].images).toBe(2)
			})
		} finally {
			renderer.mockRestore()
		}
	},
)

test('a sprite touching the top edge retries with the margin instruction', async () => {
	const touchingTop = (width: number, height: number) =>
		sharp({
			create: {
				width,
				height,
				channels: 4,
				background: { r: 0, g: 0, b: 0, alpha: 0 },
			},
		})
			.composite([
				{
					input: {
						create: {
							width: Math.round(width / 2),
							height: Math.round(height * 0.8),
							channels: 4,
							background: { r: 200, g: 60, b: 40, alpha: 1 },
						},
					},
					left: Math.round(width / 4),
					top: 0,
				},
			])
			.png()
			.toBuffer()
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, { width, height }) => ({
			bytes:
				render.mock.calls.length <= 2
					? await touchingTop(width, height)
					: await picture(width, height, true),
		}))
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('The subject looks up.'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const art = service(project, { ...replay, mode: 'replay', fetch })
			const [base] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: '' }],
				bible,
			)
			expect((await art.draw(base, bible)).status).toBe('drawn')
			expect(render).toHaveBeenCalledTimes(4)
			// The framing sentence carries the margin requirement once; the
			// retry after an edge touch sends it again, never the check message.
			expect(render.mock.calls[0][0].split(spriteMargins)).toHaveLength(2)
			expect(render.mock.calls[2][0].split(spriteMargins)).toHaveLength(3)
			expect(render.mock.calls[2][0]).not.toContain(spriteFrameIssue)
		})
	} finally {
		renderer.mockRestore()
	}
})

test('an expression uses only the base and retries composition and blocking audit failures', async () => {
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, { width, height }) => ({
			bytes:
				render.mock.calls.length === 2
					? await sharp(
							Buffer.from(
								`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width / 2}" height="${height}" fill="#456def"/></svg>`,
							),
						)
							.png()
							.toBuffer()
					: await picture(width, height, true),
		}))
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const auditPrompts: string[] = []
	const painterPrompts: string[] = []
	let expressionAudits = 0
	const fetch = kernelFetch({
		slots: (request) => {
			painterPrompts.push(request.text)
			return painterSlots(
				'Ada raises her eyebrows.',
				request.text.includes('Image brief (expression):')
					? 'Curious'
					: undefined,
			)
		},
		audit: (request) => {
			auditPrompts.push(request.text)
			// The first expression audit rejects on anchors+description; the retry passes.
			if (request.text.includes('Character preservation context:')) {
				expressionAudits++
				if (expressionAudits === 1)
					return failingAudit(
						['anchors', 'description'],
						'Keep the eyes aligned and raise the brows.',
					)
			}
			return passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const art = service(
				project,
				{ ...replay, mode: 'replay', fetch },
				undefined,
				undefined,
				undefined,
				2,
			)
			const path = 'assets/style.png'
			await project.writeFile(path, await picture(320, 180, false))
			const styled = {
				...bible,
				characters: bible.characters.map((character) => ({
					...character,
					description: 'Ada is a red fox with a cream muzzle.',
					appearance: undefined,
				})),
				style: { ...bible.style, references: [{ path, description: 'Style' }] },
			}
			const [base, expression] = await art.register(
				[
					{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' },
					{
						id: 'ada/uniform/curious',
						kind: 'expression',
						description: 'Curious',
					},
				],
				styled,
			)
			expect(await art.draw(base, styled)).toEqual({ status: 'drawn' })
			// The base is a base asset: 2 concurrent candidates; a character
			// without identity references still sends the style reference image
			// (no text-only exclusion anymore).
			expect(render.mock.calls[0][1]).toHaveLength(1)
			expect(render.mock.calls[0][0]).toContain(styled.style.description)
			expect(render.mock.calls[0][0]).toContain(
				'Image 1 is a style reference only.',
			)
			const baseAudit = auditPrompts[0]
			expect(baseAudit).not.toContain(
				'Judge the blocking style check only against this written style description',
			)
			expect(baseAudit).toContain('Image prompt the painter saw')
			expect(await art.draw(expression, styled)).toEqual({ status: 'drawn' })
			// Base (2 candidates) + expression first attempt (1) + retry (1) = 4.
			expect(render).toHaveBeenCalledTimes(4)
			// Render calls 0-1 are the base candidates; 2 is the first expression
			// edit (rejected on anchors+description), 3 the retry.
			const baseRef = render.mock.calls[2][1][0]
			expect(render.mock.calls[2][1]).toHaveLength(1)
			expect(render.mock.calls[3][1]).toEqual([baseRef])
			expect(render.mock.calls[2][0]).toContain(
				'pixel-aligned outside the face',
			)
			expect(render.mock.calls[3][0]).toContain(
				'Keep the eyes aligned and raise the brows.',
			)
			expect(render.mock.calls[2][0]).toContain('Expression cue: Curious')
			expect(render.mock.calls[2][0]).toContain(
				'Preserve: Ada is a red fox with a cream muzzle.',
			)
			expect(render.mock.calls[2][0]).toContain('蓝色制服')
			expect(render.mock.calls[2][0]).not.toContain(styled.style.description)
			const expressionPainter = painterPrompts.filter((prompt) =>
				prompt.includes('Image brief (expression): Curious'),
			)
			// The worst failing check ties anchors/description in schema order, so
			// anchors wins and the identity-reference retry strategy applies: the
			// slots are not refilled.
			expect(expressionPainter).toHaveLength(1)
			expect(expressionPainter[0]).toContain(
				'Character preservation context (not part of the expression cue): Ada is a red fox with a cream muzzle.',
			)
			const expressionAuditPrompts = auditPrompts.filter((prompt) =>
				prompt.includes('Character preservation context:'),
			)
			expect(expressionAuditPrompts).toHaveLength(2)
			for (const prompt of expressionAuditPrompts) {
				expect(prompt).toContain('Saved expression cue')
				expect(prompt).toContain(
					"Original image brief (verify independently of the painter's rewrite): Curious",
				)
				expect(prompt).toContain(
					'Character preservation context: Ada is a red fox with a cream muzzle.',
				)
				expect(prompt).not.toContain(styled.style.description)
			}
		})
	} finally {
		renderer.mockRestore()
	}
})

test('removes an opaque sprite background before validating and auditing the result', async () => {
	const svg = Buffer.from(
		'<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><path fill="#e8dfd7" d="M0 0h300v450H0z"/><ellipse fill="#3d2536" cx="150" cy="122" rx="49" ry="63"/><ellipse fill="#e1a07f" cx="150" cy="126" rx="36" ry="48"/><path fill="#5230a0" d="M112 175q-44 12-51 81l18 92 22-14 2 116h94l2-116 22 14 18-92q-7-69-51-81z"/></svg>',
	)
	const opaque = await sharp(svg).removeAlpha().png().toBuffer()
	const landscape = await picture(320, 180, false)
	let nativeCandidate = false
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(
			async (prompt, _refs, { width, height }, transparent) => {
				// The compiled prompt no longer carries candidate numbering. Choose
				// the successful natives by asset facts instead: Bea's whole jacket
				// group, plus the Ada edit candidate that carries the EPUB identity
				// reference. Everything else stays opaque (and so cannot be matted).
				const native =
					nativeCandidate &&
					(prompt.includes('Bea:') ||
						(_refs.length > 0 && prompt.includes('Ada 外套')))
				return {
					bytes: !transparent
						? landscape
						: native
							? await picture(width, height, true)
							: opaque,
				}
			},
		)
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: (request) =>
			painterSlots(
				request.text.includes('Bea')
					? 'Bea 银色外套'
					: request.text.includes('外套')
						? 'Ada 外套'
						: 'Ada 蓝色制服',
			),
		audit: (request) => {
			const images = kernelImageBuffers(request.body)
			if (!images.length) return passingAudit()
			void (async () => {
				const { data, info } = await sharp(images[0])
					.raw()
					.toBuffer({ resolveWithObject: true })
				if (info.height > info.width) {
					expect(request.text).toContain(
						'Transparent areas in Image 1 are flattened onto a solid light gray (#e5e5e5) background for review',
					)
					expect(info.channels).toBe(3)
					expect([...data.subarray(0, 3)]).toEqual([229, 229, 229])
					const center =
						Math.floor(info.height / 2) * info.width +
						Math.floor(info.width / 2)
					expect(data[center * 3]).not.toBe(229)
				} else {
					expect(request.text).not.toContain('Transparent areas')
				}
			})()
			return passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const art = service(project, { ...replay, mode: 'replay', fetch })
			const [ada] = bible.characters
			const twoCostumes = {
				...bible,
				characters: [
					{
						...ada,
						costumes: [
							...(ada.costumes ?? []),
							{ id: 'coat', description: '外套' },
						],
					},
				],
			}
			const portraitRequests = () =>
				render.mock.calls.filter(([, , , portrait]) => portrait)
			vi.stubEnv('NL_MATTING_DIR', join(project.root, 'missing-matting'))
			const ctx = workbenchContext(project, {
				...replay,
				mode: 'replay',
				fetch,
			})
			// Every opaque candidate fails technical validation while matting is
			// unavailable: both costume groups of ada exhaust their retries into
			// zero candidates and the per-batch failed count.
			for (const costume of [0, 1].map((index) =>
				costumeOf(twoCostumes.characters[0], index),
			)) {
				const batch = await drawCostumeBatch(
					ctx,
					twoCostumes,
					twoCostumes.characters[0],
					costume,
				)
				expect(batch.candidates).toHaveLength(0)
				expect(batch.failed).toBe(3)
			}
			// Without the deleted opaque-streak cutoff each opaque candidate now
			// retries its full budget: 2 costumes × 3 candidates × (retries=1 → 2
			// rounds) portrait requests, none passing technical validation.
			expect(portraitRequests()).toHaveLength(12)
			const illustration = 'source/references/illustration-1.png'
			await project.writeFile(illustration, landscape)
			render.mockClear()
			nativeCandidate = true
			const bea = {
				...ada,
				id: 'bea',
				name: 'Bea',
				costumes: [{ id: 'jacket', description: '银色外套' }],
			}
			const cast = {
				...twoCostumes,
				characters: [...twoCostumes.characters, bea],
			}
			// Only the candidates rendered as valid transparent natives survive
			// review: ada's coat costume-epub edit (identity reference = the EPUB
			// illustration) and every bea jacket candidate. The opaque rest cannot
			// be matted while matting is unavailable, so the batch `failed` count
			// carries what the pool's mattingUnavailable flag used to say.
			const coatBatch = await drawCostumeBatch(
				ctx,
				cast,
				cast.characters[0],
				costumeOf(cast.characters[0], 1),
				{ illustration: { cachePath: illustration } },
			)
			expect(coatBatch.candidates).toHaveLength(1)
			expect(coatBatch.candidates[0].cachePath).toContain('costume-epub')
			expect(coatBatch.failed).toBe(2)
			const jacketBatch = await drawCostumeBatch(
				ctx,
				cast,
				bea,
				costumeOf(bea),
				{ illustration: { cachePath: illustration } },
			)
			expect(jacketBatch.candidates).toHaveLength(3)
			expect(jacketBatch.candidates[0].cachePath).toContain('costume-epub')
			expect(
				jacketBatch.candidates.slice(1).map(({ cachePath }) => cachePath),
			).toEqual([
				expect.stringContaining('costume-2'),
				expect.stringContaining('costume-3'),
			])
			expect(jacketBatch.failed).toBe(0)
			// The EPUB character-design reference rides only renders whose prompt
			// declares the EPUB design reference — never a plain generation; each
			// illustrated batch produced at least one such render. (Retry rounds
			// may repeat a candidate's render, so the invariant keys on the
			// prompt content rather than render positions.)
			const epubRenders = portraitRequests().filter(([prompt]) =>
				prompt.includes('EPUB character design reference'),
			)
			expect(epubRenders.length).toBeGreaterThanOrEqual(2)
			for (const [, refs] of epubRenders) expect(refs).toHaveLength(1)
			const plainRenders = portraitRequests().filter(
				([prompt]) => !prompt.includes('EPUB character design reference'),
			)
			expect(plainRenders.length).toBeGreaterThan(0)
			for (const [, refs] of plainRenders) expect(refs).toHaveLength(0)
			nativeCandidate = false
			const [fallback] = await art.register(
				[{ id: 'ada/coat/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			await expect(art.draw(fallback, bible)).resolves.toEqual({
				status: 'placeholder',
				reason: 'matting_unavailable',
				issue: '本地去背景不可用；请使用可返回透明底的图片模型。',
			})
			const registry = await art.registry()
			const saved = registry.entries.find(({ id }) => id === fallback.assetId)
			if (!saved) throw new Error('Missing registered sprite')
			expect(saved?.status).toBe('placeholder')
			expect(
				await sharp(await project.readFile(saved.path)).metadata(),
			).toMatchObject({
				format: 'webp',
				hasAlpha: true,
			})
			vi.unstubAllEnvs()
			const [sprite] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			expect(await art.draw(sprite, bible)).toEqual({ status: 'drawn' })
			const drawn = (await art.registry()).entries.find(
				({ id }) => id === sprite.assetId,
			)
			if (!drawn) throw new Error('Missing drawn sprite')
			const { data } = await sharp(await project.readFile(drawn.path))
				.ensureAlpha()
				.raw()
				.toBuffer({ resolveWithObject: true })
			expect(data[3]).toBe(0)
		})
	} finally {
		vi.unstubAllEnvs()
		renderer.mockRestore()
	}
}, 15_000)

test('retries after an unmattable image instead of dropping the costume candidate', async () => {
	// The workbench batch paints one candidate per job with no positional
	// label in the prompt, so the unmattable render cannot key on a candidate
	// position. What the confirm-point-1 test pinned — a candidate whose
	// round-2 render cannot be matted is retried again rather than dropped —
	// is exactly the paint loop's technical-retry path, which the two sides
	// of the coin pin here through the render sequence: opaque renders can
	// never validate while matting is unavailable, valid transparent ones
	// pass and persist.
	const opaque = await picture(320, 480, false)
	const landscape = await picture(320, 180, false)
	const portrait = await picture(320, 480, true)
	let portraitRenders = 0
	const matte = vi
		.spyOn(background, 'removeBackground')
		.mockRejectedValue(new background.MattingUnavailableError(undefined))
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			// Every odd render is opaque and unmattable; every even one is a
			// valid transparent sprite. The lane pool is serialized below
			// (concurrency 1) so each job's two rounds are exactly one opaque
			// first try and one valid retry, in order.
			return { bytes: portraitRenders % 2 === 1 ? opaque : portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(project, { mode: 'replay', fetch }, 1, 1)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			// Matting unavailability no longer surfaces on a pool flag: with a
			// technically valid retry inside the budget every candidate survives,
			// so nothing fails — the opaque renders cost the extra round each.
			expect(batch.candidates).toHaveLength(3)
			expect(batch.failed).toBe(0)
			expect(portraitRenders).toBe(6)
			expect(matte).toHaveBeenCalled()
		})
	} finally {
		matte.mockRestore()
		renderer.mockRestore()
	}
})

test('offers all technically valid costume options after visual rejection when matting works', async () => {
	const opaque = await picture(320, 480, false)
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	const matte = vi
		.spyOn(background, 'removeBackground')
		.mockResolvedValue(portrait)
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => ({
			bytes: transparent ? opaque : landscape,
		}))
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: (request) =>
			request.text.includes('Ada：蓝色制服')
				? failingAudit(['style'], 'Try another style')
				: passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const illustration = 'source/references/illustration-1.png'
			await project.writeFile(illustration, landscape)
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada), {
				illustration: { cachePath: illustration },
			})
			// Matting works: every opaque candidate recovers through the local
			// matte, the visual rejection still offers the technically valid
			// candidates — costume-epub edit first, then the plain generations in
			// batch order.
			expect(batch.failed).toBe(0)
			expect(batch.candidates.map(({ cachePath }) => cachePath)).toEqual([
				expect.stringContaining('costume-epub'),
				expect.stringContaining('costume-2'),
				expect.stringContaining('costume-3'),
			])
			expect(matte).toHaveBeenCalledTimes(3)
		})
	} finally {
		matte.mockRestore()
		renderer.mockRestore()
	}
}, 30_000)

test('failed costume jobs surface as nonzero failed counts (PREP-9)', async () => {
	// costume-1 and costume-2 already exist as persisted candidates (the
	// file-reuse path): only costume-3 actually runs, and retries are 0 in
	// this context setup. The workbench batch counts a job as failed when no
	// technically valid image ever materialized — audit-rejected fallbacks
	// still persist as candidates — so the failure channel here is the
	// undecodable render, the same technical exhaustion the confirm-point-1
	// pool counted.
	const landscape = await picture(320, 180, false)
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => ({
			bytes: transparent ? Buffer.from('not an image') : landscape,
		}))
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	const events: [string, boolean][] = []
	try {
		await projectTest(async (project) => {
			const scope = projectFiles
				.style({ level: 'series' })
				.path.replace('bible/style.json', '')
			for (const id of ['costume-1', 'costume-2'])
				await project.writeFile(
					`${scope}candidates/characters/ada/uniform/${id}.webp`,
					await picture(320, 480, true),
				)
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada), {
				progress: {
					begin: () => {},
					jobDone: (id, failed) => events.push([id, failed]),
				},
			})
			// The failed job is counted both on the batch result and through the
			// jobDone progress feed — the workbench's candidate counter reads
			// exactly these numbers; the reused costume-1/2 never ran a job.
			expect(batch.failed).toBe(1)
			expect(batch.candidates.map(({ cachePath }) => cachePath)).toEqual([
				expect.stringContaining('costume-1'),
				expect.stringContaining('costume-2'),
			])
			expect(events.filter(([, failed]) => failed).map(([id]) => id)).toEqual([
				'costume-3',
			])
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a single unsupported candidate fails into the count without voiding the batch', async () => {
	// task06-d：供应商能力缺失（透明底/参考图不受支持）是这张候选自己的
	// 技术失败，不是整批的死刑——costume-2 的渲染器报 unsupported 时，
	// costume-1/3 照常画成并落盘，failed 计 1，批次本身不抛。并发 1
	// 使三张候选的渲染顺序确定，按序命中主题。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	let portraitRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			if (portraitRenders === 2)
				// 与真实供应商的 capability 拒绝同一形状：renderImage 返回
				// 带 code 'unsupported' 的错误结果，paint 译作
				// provider-unsupported（渲染器 throw 会炸掉 paint 自己的
				// Promise.all——那不是供应商语义，是渲染器契约外行为）。
				return { error: { code: 'unsupported', message: '文生图能力不支持' } }
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	const events: [string, boolean][] = []
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada), {
				progress: {
					begin: () => {},
					jobDone: (id, failed) => events.push([id, failed]),
				},
			})
			// 批次不抛：两张画成的候选按批内顺序落盘，失败的一张计入
			// failed（PREP-9 语义扩展——能力缺失与审核/技术穷尽同一计数通道）。
			expect(batch.failed).toBe(1)
			expect(batch.candidates.map(({ cachePath }) => cachePath)).toEqual([
				expect.stringContaining('costume-1'),
				expect.stringContaining('costume-3'),
			])
			expect(events.filter(([, failed]) => failed).map(([id]) => id)).toEqual([
				'costume-2',
			])
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('other characters proceed when one costume group has a failing candidate', async () => {
	// task06-d：跨角色隔离——ada 的一张候选失败不再炸掉整批 promise，
	// 后续角色（bea）的批次照常画完。两个批次顺序驱动（与 session 的
	// runCostumeBatches 循环同一形状），两边都不许抛。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	let adaRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			if (prompt.includes('Ada')) {
				adaRenders++
				if (adaRenders === 1)
					return {
						error: { code: 'unsupported', message: '文生图能力不支持' },
					}
			}
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			const bea = {
				...ada,
				id: 'bea',
				name: 'Bea',
				costumes: [{ id: 'jacket', description: '银色外套' }],
			}
			const cast = { ...bible, characters: [ada, bea] }
			const adaBatch = await drawCostumeBatch(ctx, cast, ada, costumeOf(ada))
			const beaBatch = await drawCostumeBatch(ctx, cast, bea, costumeOf(bea))
			// ada：第一张失败计入 failed，其余两张画成；bea：三张全成——
			// 一个角色的失败候选对另一个角色的批次零影响。
			expect(adaBatch.failed).toBe(1)
			expect(adaBatch.candidates).toHaveLength(2)
			expect(beaBatch.failed).toBe(0)
			expect(beaBatch.candidates).toHaveLength(3)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a candidate budget refusal rejects the whole costume batch instead of counting into failed', async () => {
	// gate 反馈（M1）：paint 把 SpendBudgetError 原样重抛（models.ts——SDK
	// 重试包装之外保预算语义），批次必须在计数 failed 之前把它从拒绝里
	// 找回来原样抛出，否则一次预算耗尽被静默吞掉：批次报成功、准备腿报
	// done、budget_paused 永远透不出来（failure-kind.ts 的 budgetRefusal
	// 契约）。并发 1 使三张候选的渲染顺序确定：第二张渲染器 throw
	// （渲染器契约外行为——真实预算拒绝正是这样穿过 paint 的 Promise.all
	// 到达批次的），第一张与第三张画成落盘，批次整体以同一个
	// SpendBudgetError 实例拒绝。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	const budgetError = new SpendBudgetError('超出工程预算')
	let portraitRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			if (portraitRenders === 2) throw budgetError
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			await expect(
				drawCostumeBatch(ctx, bible, ada, costumeOf(ada)),
			).rejects.toBe(budgetError)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a budget refusal nested in the cause chain also rejects the batch', async () => {
	// budgetRefusal（failure-kind.ts）沿 cause 链判预算拒绝，批次的扫描
	// 同一契约：SpendBudgetError 被包装进外层错误的 cause 时一样原样抛出，
	// 不降级成单张失败计数。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	const budgetError = new SpendBudgetError('超出工程预算')
	const wrapped = new Error('渲染管线失败', { cause: budgetError })
	let portraitRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			if (portraitRenders === 2) throw wrapped
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			// 原样抛出的是链上的 SpendBudgetError 本身，不是包装它的外层错误。
			await expect(
				drawCostumeBatch(ctx, bible, ada, costumeOf(ada)),
			).rejects.toBe(budgetError)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a style sample batch shares the budget hard-stop through runCostumeJobs', async () => {
	// drawStyleSampleBatch 与造型候选共用 runCostumeJobs：预算拒绝自动
	// 受益——样张批次同样以 SpendBudgetError 整体拒绝，而不是把耗尽的
	// 那张候选计进 failed 报成功。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	const budgetError = new SpendBudgetError('超出工程预算')
	let portraitRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			if (portraitRenders === 2) throw budgetError
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			await expect(
				drawStyleSampleBatch(ctx, bible, {
					version: 1,
					count: 3,
					firstVolumeChapters: ['c1'],
				}),
			).rejects.toBe(budgetError)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a single non-budget job explosion counts into failed without rejecting the batch', async () => {
	// 预算之外的单候选爆炸保持原语义：计进 failed（与 provider-unsupported
	// 同一透出通道），批次本身不抛——其余候选照常画成落盘。爆炸的是
	// 普通 Error，不是预算拒绝。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	let portraitRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			if (portraitRenders === 2) throw new Error('抠图进程崩溃')
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.failed).toBe(1)
			expect(batch.candidates.map(({ cachePath }) => cachePath)).toEqual([
				expect.stringContaining('costume-1'),
				expect.stringContaining('costume-3'),
			])
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a self-cyclic cause chain does not hang the scan and counts as a normal failure', async () => {
	// 评审反馈（minor）：cause 链成环（自环 a.cause = a）时沿链扫描必须
	// 有界——无界深走挂死整个批次。环上是普通错误时：扫描在层数封顶处
	// 放弃，该张候选按非预算爆炸计进 failed，批次不抛。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	const cyclic = new Error('抠图进程崩溃')
	cyclic.cause = cyclic
	let portraitRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			if (portraitRenders === 2) throw cyclic
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.failed).toBe(1)
			expect(batch.candidates.map(({ cachePath }) => cachePath)).toEqual([
				expect.stringContaining('costume-1'),
				expect.stringContaining('costume-3'),
			])
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a budget refusal reachable before a cycle in the cause chain is still rethrown', async () => {
	// 环不在链首时扫描仍然先遇预算拒绝：SpendBudgetError 藏在环上游的
	// 链节里（wrapper.cause = budgetError，budgetError.cause = cyclic，
	// cyclic 自环），必须在撞上环之前就被原样抛出——层数封顶只是防挂死
	// 的兜底，不改变可达链节的语义。
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	const cyclic = new Error('循环节')
	cyclic.cause = cyclic
	const budgetError = new SpendBudgetError('超出工程预算')
	budgetError.cause = cyclic
	const wrapped = new Error('渲染管线失败', { cause: budgetError })
	let portraitRenders = 0
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async (_prompt, _refs, _size, transparent) => {
			if (!transparent) return { bytes: landscape }
			portraitRenders++
			if (portraitRenders === 2) throw wrapped
			return { bytes: portrait }
		})
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			await expect(
				drawCostumeBatch(ctx, bible, ada, costumeOf(ada)),
			).rejects.toBe(budgetError)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test.each([2, 1])(
	'trims least-used CGs first, then variants and expressions, without dropping bases at budget %i',
	(limit) => {
		const source = `scene Room
source p0001

@bg room/rain
@show ada/uniform/furious center
@cg cg-z
@cg cg-a
@fg cg-popular
@cg cg-popular
@face ada/angry 0.5
ada: The rain. #0010
`
		const items: ManifestItem[] = [
			{ id: 'cg-z', kind: 'cg', description: 'Z' },
			{ id: 'cg-popular', kind: 'cg', description: 'Popular' },
			{ id: 'cg-a', kind: 'cg', description: 'A' },
			{ id: 'room/rain', kind: 'variant', description: 'Rain' },
			{ id: 'ada/uniform/furious', kind: 'expression', description: 'Furious' },
		]
		const compile = (script: string, registry = empty) =>
			compileScript(script, {
				assets: registry.entries,
				paragraphIds: ['p0001'],
				speakers: ['ada'],
			})
		const fit = trimStagingToBudget(
			{
				script: source,
				items,
				merges: { 'ada/uniform/furious': 'ada/uniform/angry' },
			},
			bible,
			empty,
			{ limit, previousBases: new Map(), reusedImages: new Set() },
			(script, registry) => {
				const result = compile(script, registry)
				return result.ok ? result.scenes : undefined
			},
		)
		if (limit === 1) {
			expect(fit).toBeUndefined()
			return
		}
		if (!fit) throw new Error('Expected a plan within the chapter budget')
		expect(fit.trimmed).toEqual([
			{ id: 'cg-a' },
			{ id: 'cg-z' },
			{ id: 'cg-popular' },
			{ id: 'room/rain', replacement: 'room/day' },
			{ id: 'ada/uniform/angry', replacement: 'ada/uniform/neutral' },
		])
		expect(fit.merges).toEqual({})
		expect(fit.items.map(({ id }) => id)).toEqual([
			'room/day',
			'ada/uniform/neutral',
		])
		expect(fit.script).toContain(
			'@bg room/day\n@show ada/uniform/neutral center',
		)
		expect(fit.script).toContain('@fg none\n@cg none\n@face ada/neutral 0.5')
		expect(fit.script).toContain('ada: The rain. #0010')
		const playable = compile(
			fit.script,
			planArt(fit.items, bible, empty, fit.merges).registry,
		)
		if (!playable.ok) throw new Error(JSON.stringify(playable.diagnostics))
		expect(playbackAssetIds(playable.scenes)).toEqual(
			new Set(['room/day', 'ada/uniform/neutral']),
		)
	},
)

test.each([6, 5, 4, 3])(
	'folds costumes before scene-local backgrounds at budget %i',
	(limit) => {
		const source = `scene First
source p0001

@bg room/day
@bg garden/day
@bg hall/day
@bg hall/day
@show ada/wedding/neutral center
@costume ada/uniform
@face ada/uniform/neutral
@costume ada/wedding
@show ben/coats/neutral left
@cg cg-window
ada: One. #0010

scene Second
source p0002

@bg room/day
ada: Two. #0020

scene Third
source p0003

@bg hall/day
ada: Three. #0030
`
		const items: ManifestItem[] = [
			{ id: 'room/day', kind: 'location', description: 'Room' },
			{ id: 'garden/day', kind: 'location', description: 'Garden' },
			{ id: 'hall/day', kind: 'location', description: 'Hall' },
			{ id: 'ada/wedding/neutral', kind: 'character', description: 'Wedding' },
			{ id: 'ada/uniform/neutral', kind: 'character', description: 'Uniform' },
			{ id: 'ben/coats/neutral', kind: 'character', description: 'Coat' },
			{ id: 'cg-window', kind: 'cg', description: 'Window' },
		]
		const failure = vi.fn()
		const fit = trimStagingToBudget(
			{ script: source, items, merges: {} },
			bible,
			empty,
			{ limit, previousBases: new Map(), reusedImages: new Set() },
			(script, { entries }) => {
				const compiled = compileScript(script, {
					assets: entries,
					paragraphIds: ['p0001', 'p0002', 'p0003'],
					speakers: ['ada'],
				})
				return compiled.ok ? compiled.scenes : undefined
			},
			failure,
		)
		if (limit === 3) {
			expect(fit).toBeUndefined()
			expect(failure).toHaveBeenCalledWith(
				['room/day', 'hall/day', 'ada/uniform/neutral', 'ben/coats/neutral'],
				4,
			)
			return
		}
		expect(fit?.trimmed).toEqual([
			{ id: 'cg-window' },
			...(limit < 6
				? [{ id: 'ada/wedding/neutral', replacement: 'ada/uniform/neutral' }]
				: []),
			...(limit < 5 ? [{ id: 'garden/day', replacement: 'hall/day' }] : []),
		])
		expect(fit?.script).toContain('scene Second\nsource p0002\n\n@bg room/day')
		expect(fit?.script).toContain('@show ben/coats/neutral left')
		if (limit < 6) {
			expect(fit?.script).toContain('@show ada/uniform/neutral center')
			expect(fit?.script).not.toContain('@costume ada/wedding')
		}
	},
)

test.each([
	[
		'protects the sole inherited background in the next scene',
		'@bg z-hall/day\n@bg a-room/day',
		'ada: Two. #0020',
	],
	[
		'folds a mid-scene change into the inherited background',
		'@bg a-room/day',
		'ada: Two. #0020\n@bg z-hall/day\nada: Three. #0030',
	],
])('%s', (_name, opening, next) => {
	const fit = trimStagingToBudget(
		{
			script: `scene First
source p0001

${opening}
ada: One. #0010

scene Second
source p0002

${next}
`,
			items: [
				{ id: 'a-room/day', kind: 'location', description: 'Room' },
				{ id: 'z-hall/day', kind: 'location', description: 'Hall' },
			],
			merges: {},
		},
		bible,
		empty,
		{ limit: 1, previousBases: new Map(), reusedImages: new Set() },
		(script, { entries }) => {
			const compiled = compileScript(script, {
				assets: entries,
				paragraphIds: ['p0001', 'p0002'],
				speakers: ['ada'],
			})
			return compiled.ok ? compiled.scenes : undefined
		},
	)
	expect(fit?.trimmed).toEqual([
		{ id: 'z-hall/day', replacement: 'a-room/day' },
	])
	expect(fit?.script).not.toContain('z-hall/day')
})

test('folds into a less-used drawn costume when the favorite would not save an image', () => {
	const drawn = 'ada/uniform/neutral'
	const favorite = 'ada/wedding/neutral'
	const fit = trimStagingToBudget(
		{
			script: `scene Room
source p0001

@show ${favorite} center
@face ${favorite}
@costume ada/uniform
ada: One. #0010
`,
			items: [{ id: favorite, kind: 'character', description: 'Wedding' }],
			merges: {},
		},
		bible,
		{
			...empty,
			entries: [
				{
					id: drawn,
					type: 'character',
					status: 'drawn',
					path: 'assets/characters/ada/uniform/neutral.webp',
					aliases: [],
				},
			],
		},
		{ limit: 0, previousBases: new Map(), reusedImages: new Set() },
		(script, { entries }) => {
			const compiled = compileScript(script, {
				assets: entries,
				paragraphIds: ['p0001'],
				speakers: ['ada'],
			})
			return compiled.ok ? compiled.scenes : undefined
		},
	)
	expect(fit?.trimmed).toEqual([{ id: favorite, replacement: drawn }])
	expect(fit?.script).toContain(`@show ${drawn} center\n@face ${drawn}`)
	expect(fit?.items).toEqual([])
})

test('opens on the scene-local retained background when its inherited backdrop was folded', () => {
	const fit = trimStagingToBudget(
		{
			script: `scene First
source p0001

@bg hall/day
@bg hall/day
@bg shared/day
ada: One. #0010

scene Second
source p0002

ada: Two. #0020
@bg garden/day
@bg garden/day
ada: Three. #0030
`,
			items: ['hall/day', 'shared/day', 'garden/day'].map((id) => ({
				id,
				kind: 'location',
				description: id,
			})),
			merges: {},
		},
		bible,
		empty,
		{ limit: 2, previousBases: new Map(), reusedImages: new Set() },
		(script, { entries }) => {
			const compiled = compileScript(script, {
				assets: entries,
				paragraphIds: ['p0001', 'p0002'],
				speakers: ['ada'],
			})
			return compiled.ok ? compiled.scenes : undefined
		},
	)
	expect(fit?.trimmed).toEqual([
		{ id: 'shared/day', replacement: 'hall/day' },
		{ id: 'shared/day', replacement: 'garden/day' },
	])
	expect(fit?.script).toContain('@bg hall/day\nada: One.')
	expect(fit?.script).toContain(
		'source p0002\n\n@bg garden/day none\nada: Two.',
	)
})

// --- Art director: kernel-era concurrent staging ---------------------------

function compileScenes(source: string, customMarks: string[] = []) {
	const compiled = compileScript(source, {
		assets: [],
		paragraphIds: ['p0001'],
		speakers: ['ada'],
		customMarks,
	})
	if (!compiled.ok) throw new Error('fixture script must compile')
	return compiled.scenes.map(({ scene }) => scene)
}

test.each([
	[
		'scene opening',
		'',
		'scene 教室\nsource p0001-p0001\n\n@bg room/day\nada: 窗外下雨了。 #0010\n',
	],
	[
		'after the only line',
		'0010',
		'scene 教室\nsource p0001-p0001\n\nada: 窗外下雨了。 #0010\n@bg room/day\n',
	],
])('applyDirectives inserts a directive %s', (_name, afterLineId, expected) => {
	const [scene] = compileScenes(script)
	const staged = applyDirectives(scene, [
		{ afterLineId, op: 'bg', args: { asset: 'room/day' } },
	])
	expect(formatScript([staged])).toBe(expected)
})

test('applyDirectives throws on an anchor that is not a scene line', () => {
	const [scene] = compileScenes(script)
	expect(() =>
		applyDirectives(scene, [
			{ afterLineId: 'ffff', op: 'bg', args: { asset: 'room/day' } },
		]),
	).toThrow('Directive anchored at unknown line id')
})

test('a single scene stages directives from a tool-call reply and declares the manifest', async () => {
	const payload = {
		directives: [
			{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
			{
				afterLineId: '',
				op: 'show',
				args: { asset: 'ada/uniform/neutral', slot: 'center' },
			},
		],
		newAssets: [
			{
				id: 'room/day',
				kind: 'location',
				description: '教室',
				reason: '首次出现',
			},
			{
				id: 'ada/uniform/neutral',
				kind: 'character',
				description: '制服',
				reason: '首次出现',
			},
		],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const tools = (body.tools ?? []).map(
			(tool: { function?: { name?: string } }) => tool.function?.name,
		)
		expect(tools).toContain('submit_staging')
		expect(tools).toContain('stage_state')
		expect(tools).toContain('search_assets')
		expect(tools).toContain('list_registry')
		expect(tools).not.toContain('budget_status')
		return kernelSse('submit_staging', payload)
	})
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch: fetch,
	})
	expect(staged.script).toBe(
		'scene 教室\nsource p0001-p0001\n\n@bg room/day\n@show ada/uniform/neutral center\nada: 窗外下雨了。 #0010\n',
	)
	expect(staged.items).toEqual([
		{ id: 'room/day', kind: 'location', description: '教室' },
		{ id: 'ada/uniform/neutral', kind: 'character', description: '制服' },
	])
	expect(staged.trimmed).toEqual([])
	expect(staged.unresolved).toEqual([])
	expect(staged.merges).toEqual({})
	expect(fetch).toHaveBeenCalledTimes(1)
})

test('verify rejections feed back into the next request and accepted items accumulate', async () => {
	const first = {
		directives: [
			{
				afterLineId: 'ffff',
				op: 'show',
				args: { asset: 'ada/uniform/neutral', slot: 'center' },
			},
			{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
		],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
			{
				id: 'ada/uniform/neutral',
				kind: 'character',
				description: '制服',
				reason: 'x',
			},
		],
		merges: {},
	}
	const second = {
		directives: [
			{
				afterLineId: '0010',
				op: 'show',
				args: { asset: 'ada/uniform/neutral', slot: 'center' },
			},
		],
		newAssets: [],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const calls = fetch.mock.calls.length
		if (calls === 1) return kernelSse('submit_staging', first)
		expect(JSON.stringify(body.messages)).toContain('not a line of this scene')
		return kernelSse('submit_staging', second)
	})
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch: fetch,
	})
	expect(staged.script).toContain('@bg room/day')
	expect(staged.script).toContain(
		'ada: 窗外下雨了。 #0010\n@show ada/uniform/neutral center',
	)
	expect(staged.items.map((item) => item.id)).toEqual([
		'room/day',
		'ada/uniform/neutral',
	])
	expect(staged.unresolved).toEqual([])
})

test('verify rejects a reference to an asset that is neither registered nor declared', async () => {
	const bad = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'rom/day' } }],
		newAssets: [],
		merges: {},
	}
	const good = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
		],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		if (fetch.mock.calls.length === 1) return kernelSse('submit_staging', bad)
		expect(JSON.stringify(body.messages)).toContain(
			'neither registered nor declared',
		)
		return kernelSse('submit_staging', good)
	})
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch: fetch,
	})
	expect(staged.script).toContain('@bg room/day')
	expect(staged.items.map((item) => item.id)).toEqual(['room/day'])
})

test('redeclaring a registered asset is rejected with a reuse hint', async () => {
	const registry: AssetRegistry = {
		formatVersion: 1,
		entries: [
			{
				id: 'room/day',
				type: 'location',
				path: 'assets/locations/room/day.webp',
				status: 'drawn',
				aliases: [],
			},
		],
	}
	const redundant = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
		],
		merges: {},
	}
	const clean = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
		newAssets: [],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		if (fetch.mock.calls.length === 1)
			return kernelSse('submit_staging', redundant)
		expect(JSON.stringify(body.messages)).toContain('already available')
		return kernelSse('submit_staging', clean)
	})
	const staged = await directChapterArt(script, bible, registry, {
		main,
		fetch: fetch,
	})
	expect(staged.items).toEqual([])
	expect(staged.script).toContain('@bg room/day')
})

test('redeclaring a prior accepted asset in the same scene with a different description is rejected within the run', async () => {
	const first = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'missing/day' } }],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
		],
		merges: {},
	}
	const conflicting = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
		newAssets: [
			{
				id: 'room/day',
				kind: 'location',
				description: '不一样的教室',
				reason: 'x',
			},
		],
		merges: {},
	}
	const clean = { directives: [], newAssets: [], merges: {} }
	const requests: string[] = []
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		requests.push(JSON.stringify(body.messages))
		if (requests.length === 1) return kernelSse('submit_staging', first)
		if (requests.length === 2) return kernelSse('submit_staging', conflicting)
		return kernelSse('submit_staging', clean)
	})
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch,
	})
	expect(fetch).toHaveBeenCalledTimes(3)
	expect(requests[2]).toContain(
		'earlier in this scene with a different description',
	)
	expect(staged.items).toEqual([
		{ id: 'room/day', kind: 'location', description: '教室' },
	])
	expect(staged.script).toContain('@bg room/day')
})

test('declaring a new asset id that paraphrases an existing registered asset is rejected with the suggested id', async () => {
	const registry: AssetRegistry = {
		formatVersion: 1,
		entries: [
			{
				id: 'room/day',
				type: 'location',
				path: 'assets/locations/room/day.webp',
				status: 'drawn',
				aliases: [],
			},
		],
	}
	const paraphrase = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/bright' } }],
		newAssets: [
			{
				id: 'room/bright',
				kind: 'variant',
				description: '教室',
				reason: '再次出现',
			},
		],
		merges: {},
	}
	const reused = {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
		newAssets: [],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		if (fetch.mock.calls.length === 1)
			return kernelSse('submit_staging', paraphrase)
		expect(JSON.stringify(body.messages)).toContain(
			'similar asset is already available as',
		)
		expect(JSON.stringify(body.messages)).toContain('room/day')
		return kernelSse('submit_staging', reused)
	})
	const staged = await directChapterArt(script, bible, registry, {
		main,
		fetch,
		assetDescriptions: new Map([['room/day', '教室']]),
	})
	expect(staged.items).toEqual([])
	expect(staged.script).toContain('@bg room/day')
})

test('directives compile failures feed back inside the director run and recover', async () => {
	const invalidCompile = {
		directives: [
			{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
			{ afterLineId: '', op: 'costume', args: { asset: 'ada/uniform' } },
			{
				afterLineId: '0010',
				op: 'show',
				args: { asset: 'ada/uniform/neutral', slot: 'center' },
			},
			{ afterLineId: '0010', op: 'face', args: { asset: 'ada/sad' } },
		],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
			{
				id: 'ada/uniform/neutral',
				kind: 'character',
				description: '制服',
				reason: 'x',
			},
			{
				id: 'ada/coat/sad',
				kind: 'expression',
				description: '外套伤心',
				reason: 'x',
			},
		],
		merges: {},
	}
	const fixed = {
		directives: [
			{ afterLineId: '0010', op: 'costume', args: { asset: 'ada/coat' } },
			{ afterLineId: '0010', op: 'face', args: { asset: 'ada/sad' } },
		],
		newAssets: [
			{
				id: 'ada/coat/neutral',
				kind: 'character',
				description: '外套',
				reason: 'x',
			},
		],
		merges: {},
	}
	const requests: string[] = []
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		requests.push(JSON.stringify(body.messages))
		if (requests.length === 1)
			return kernelSse('submit_staging', invalidCompile)
		return kernelSse('submit_staging', fixed)
	})
	const staged = await directChapterArt(script, bible, empty, { main, fetch })
	expect(fetch).toHaveBeenCalledTimes(2)
	expect(requests[1]).toContain('舞台上找不到')
	expect(requests[1]).toContain('未登记、歧义或类型错误的素材')
	expect(staged.script).toContain('@bg room/day')
	expect(staged.script).toContain('@show ada/uniform/neutral center')
	expect(staged.script).toContain('@costume ada/coat')
	expect(staged.script).toContain('@face ada/sad')
	expect(staged.unresolved).toEqual([])
})

test('id-less scripts reuse deterministic director journal runs and invalidate on chapter compile failure', async () => {
	await projectTest(async (project) => {
		const workId = '00000000-0000-0000-0000-000000000001'
		project.tasks.registerWork({ workId, title: 'The classroom' })
		const idLess = 'scene 教室\nsource p0001-p0001\n\nada: 窗外下雨了。\n'
		const okPayload = {
			directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
			newAssets: [
				{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
			],
			merges: {},
		}
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			kernelSse('submit_staging', okPayload),
		)
		const opts = {
			main,
			fetch,
			db: project.database,
			workId,
			chapterId: 'ch0001',
		}
		const first = await directChapterArt(idLess, bible, empty, opts)
		const second = await directChapterArt(idLess, bible, empty, opts)
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(second.script).toBe(first.script)

		// Chapter compile-gate failure (scene 2 uses @costume without @show in
		// scene 1) must invalidate its ok journal rows so retry does not replay
		// the broken output.
		const withCostume: AssetRegistry = {
			formatVersion: 1,
			entries: [
				{
					id: 'ada/uniform/neutral',
					type: 'character',
					path: 'assets/characters/ada/uniform/neutral.webp',
					status: 'drawn',
					aliases: [],
				},
			],
		}
		const twoIdLess =
			'scene 教室\nsource p0001\n\nada: 一。\n\nscene 走廊\nsource p0002\n\nada: 二。\n'
		let sceneTwoCalls = 0
		const retryFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			const body = await new Request(input, init).json()
			const sceneTwo = JSON.stringify(body.messages).includes('Scene 2 of 2')
			const bad = sceneTwo && ++sceneTwoCalls === 1
			return kernelSse('submit_staging', {
				directives: [
					...(sceneTwo
						? []
						: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }]),
					...(bad
						? [
								{
									afterLineId: '',
									op: 'costume',
									args: { asset: 'ada/uniform' },
								},
							]
						: []),
				],
				newAssets: sceneTwo
					? []
					: [
							{
								id: 'room/day',
								kind: 'location',
								description: '教室',
								reason: 'x',
							},
						],
				merges: {},
			})
		})
		const retryOpts = {
			main,
			fetch: retryFetch,
			db: project.database,
			workId,
			chapterId: 'ch0002',
		}
		await expect(
			directChapterArt(twoIdLess, bible, withCostume, retryOpts),
		).rejects.toThrow('舞台上找不到')
		const recovered = await directChapterArt(
			twoIdLess,
			bible,
			withCostume,
			retryOpts,
		)
		expect(recovered.script).toContain('@bg room/day')
		expect(sceneTwoCalls).toBe(2)
	})
})

test('scenes stage concurrently and merge in scene order', async () => {
	const two = `scene 教室
source p0001-p0001

ada: 窗外下雨了。 #0010

scene 走廊
source p0002-p0002

ada: 她跑过走廊。 #0020
`
	const payloads = [
		{
			directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
			newAssets: [
				{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
			],
			merges: {},
		},
		{
			directives: [
				{ afterLineId: '', op: 'bg', args: { asset: 'corridor/day' } },
			],
			newAssets: [
				{
					id: 'corridor/day',
					kind: 'location',
					description: '走廊',
					reason: 'x',
				},
			],
			merges: {},
		},
	]
	let started = 0
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		started += 1
		const body = await new Request(input, init).json()
		// the scene under staging closes the request as `Scene N of M — …`
		const corridor = JSON.stringify(body.messages).includes('Scene 2 of 2')
		return kernelSse('submit_staging', payloads[corridor ? 1 : 0])
	})
	const staged = await directChapterArt(two, bible, empty, {
		main,
		fetch: fetch,
		concurrency: 2,
	})
	expect(started).toBe(2)
	expect(staged.script).toBe(
		`scene 教室
source p0001-p0001

@bg room/day
ada: 窗外下雨了。 #0010

scene 走廊
source p0002-p0002

@bg corridor/day
ada: 她跑过走廊。 #0020
`,
	)
	expect(staged.items.map((item) => item.id)).toEqual([
		'room/day',
		'corridor/day',
	])
})

test('conflicting newAssets descriptions across scenes dedupe in scene order', async () => {
	const two = `scene 教室
source p0001-p0001

ada: 窗外下雨了。 #0010

scene 走廊
source p0002-p0002

ada: 她跑过走廊。 #0020
`
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const corridor = JSON.stringify(body.messages).includes('Scene 2 of 2')
		return kernelSse('submit_staging', {
			directives: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }],
			newAssets: [
				{
					id: 'room/day',
					kind: 'location',
					description: corridor ? '不一样的描写' : '教室',
					reason: 'x',
				},
			],
			merges: {},
		})
	})
	const staged = await directChapterArt(two, bible, empty, {
		main,
		fetch: fetch,
		concurrency: 2,
	})
	expect(staged.items).toEqual([
		{ id: 'room/day', kind: 'location', description: '教室' },
	])
	expect(staged.script).toContain(
		'scene 走廊\nsource p0002-p0002\n\n@bg room/day\n',
	)
})

test('an explicit image budget adds budget_status and trims over-budget staging', async () => {
	const payload = {
		directives: [
			{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
			{ afterLineId: '', op: 'cg', args: { asset: 'cg-window' } },
		],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
			{ id: 'cg-window', kind: 'cg', description: '窗边', reason: 'x' },
		],
		merges: {},
	}
	let sawBudgetTool = false
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const tools = (body.tools ?? []).map(
			(tool: { function?: { name?: string } }) => tool.function?.name,
		)
		if (tools.includes('budget_status')) sawBudgetTool = true
		return kernelSse('submit_staging', payload)
	})
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch: fetch,
		imageBudget: {
			limit: 1,
			previousBases: new Map(),
			reusedImages: new Set(),
			paragraphIds: ['p0001'],
			speakers: ['ada'],
		},
	})
	expect(sawBudgetTool).toBe(true)
	// the CG is the least-used class and folds to `@cg none` first
	expect(staged.script).toContain('@cg none')
	expect(staged.script).not.toContain('@cg cg-window')
	expect(staged.trimmed).toEqual([{ id: 'cg-window' }])
	expect(staged.items.map((item) => item.id)).toEqual(['room/day'])
})

test('without a budget the director keeps every image and hides budget_status', async () => {
	const payload = {
		directives: [
			{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
			{ afterLineId: '', op: 'cg', args: { asset: 'cg-window' } },
		],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
			{ id: 'cg-window', kind: 'cg', description: '窗边', reason: 'x' },
		],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const tools = (body.tools ?? []).map(
			(tool: { function?: { name?: string } }) => tool.function?.name,
		)
		expect(tools).not.toContain('budget_status')
		return kernelSse('submit_staging', payload)
	})
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch: fetch,
	})
	expect(staged.script).toContain('@cg cg-window')
	expect(staged.trimmed).toEqual([])
})

test('configured custom marks survive staging while unconfigured marks fail fast', async () => {
	const marked = script.replace('窗外下雨了。', '{wave}窗外下雨了。{/wave}')
	const payload = {
		directives: [{ afterLineId: '', op: 'cg', args: { asset: 'cg-window' } }],
		newAssets: [
			{ id: 'cg-window', kind: 'cg', description: '窗边', reason: 'x' },
		],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		kernelSse('submit_staging', payload),
	)
	await expect(
		directChapterArt(marked, bible, empty, { main, fetch: fetch }),
	).rejects.toThrow()
	const staged = await directChapterArt(marked, bible, empty, {
		main,
		fetch: fetch,
		customMarks: new Set(['wave']).values(),
	})
	expect(staged.script).toContain('@cg cg-window')
	expect(staged.script).toContain('ada: {wave}窗外下雨了。{/wave}')
})

test('cg references come from the staged cast at the CG line', async () => {
	const payload = {
		directives: [
			{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
			{
				afterLineId: '',
				op: 'show',
				args: { asset: 'ada/uniform/neutral', slot: 'center' },
			},
			{ afterLineId: '0010', op: 'cg', args: { asset: 'cg-window' } },
		],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: '教室', reason: 'x' },
			{
				id: 'ada/uniform/neutral',
				kind: 'character',
				description: '制服',
				reason: 'x',
			},
			{ id: 'cg-window', kind: 'cg', description: '窗边', reason: 'x' },
		],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		kernelSse('submit_staging', payload),
	)
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch: fetch,
	})
	expect(staged.cgReferences.get('cg-window')).toEqual({
		costumes: ['ada/uniform/neutral'],
		location: 'room/day',
	})
})

test('reports the remaining image and base counts when trimming cannot fit the budget', async () => {
	const payload = {
		directives: [
			{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
			{ afterLineId: '', op: 'cg', args: { asset: 'cg-window' } },
		],
		newAssets: [
			{ id: 'room/day', kind: 'location', description: 'Room', reason: 'x' },
			{ id: 'cg-window', kind: 'cg', description: 'Window', reason: 'x' },
		],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		kernelSse('submit_staging', payload),
	)
	await expect(
		directChapterArt(script, bible, empty, {
			main,
			fetch: fetch,
			imageBudget: {
				limit: 0,
				paragraphIds: ['p0001'],
				speakers: ['ada'],
				previousBases: new Map(),
				reusedImages: new Set(),
			},
		}),
	).rejects.toThrow(
		'Chapter needs 1 new provider images after trimming; budget is 0. Costume and background bases remaining after trim: 1.',
	)
})

test('trim remaps stage assets after leading named options without changing the options', async () => {
	const payload = {
		directives: [
			{
				afterLineId: '',
				op: 'bg',
				args: {
					transition: 'fade',
					duration: 0.6,
					asset: 'room/rain',
				},
			},
			{
				afterLineId: '',
				op: 'show',
				args: { duration: 0.7, asset: 'ada/uniform/angry', slot: 'center' },
			},
			{
				afterLineId: '',
				op: 'face',
				args: { duration: 0.8, asset: 'ada/angry' },
			},
		],
		newAssets: [
			{ id: 'room/rain', kind: 'variant', description: 'Rain', reason: 'x' },
			{
				id: 'ada/uniform/angry',
				kind: 'expression',
				description: 'Angry',
				reason: 'x',
			},
		],
		merges: {},
	}
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		kernelSse('submit_staging', payload),
	)
	const staged = await directChapterArt(script, bible, empty, {
		main,
		fetch: fetch,
		imageBudget: {
			limit: 2,
			paragraphIds: ['p0001'],
			speakers: ['ada'],
			previousBases: new Map(),
			reusedImages: new Set(),
		},
	})
	// formatScript canonicalizes argument order: the asset first, then the
	// named options, which the trim leaves untouched.
	expect(staged.script).toContain(
		'@bg room/day transition fade duration 0.6\n' +
			'@show ada/uniform/neutral center duration 0.7\n' +
			'@face ada/neutral duration 0.8',
	)
})

test.each(['audit rejection', 'undecodable redraw'] as const)(
	'keeps the last usable main visual after %s and reuses the saved file',
	async (redraw) => {
		const frames: Buffer[] = []
		const solid = async (
			size: { width: number; height: number },
			red: number,
		) =>
			sharp({
				create: { ...size, channels: 3, background: { r: red, g: 80, b: 120 } },
			})
				.png()
				.toBuffer()
		const render = vi
			.fn<ReturnType<typeof artModels.imageRenderer>>()
			.mockImplementation(async (_prompt, _refs, size) => {
				const invocation = render.mock.calls.length
				let bytes: Buffer
				if (invocation === 1) {
					if (redraw === 'undecodable redraw') {
						// Round 1 decodes into garbage: the technical retry renders
						// round 2 without any audit of the broken bytes.
						bytes = Buffer.from('not an image')
					} else {
						// Round 1 is deliberately noisy: its large PNG encoding
						// survives audit preview recompression and lets the audit mock
						// reject exactly that render without any label in the prompt.
						const channels = 3
						const data = Buffer.alloc(size.width * size.height * channels)
						let state = 0x9e3779b9
						for (let i = 0; i < data.length; i++) {
							state = (state * 1664525 + 1013904223) >>> 0
							data[i] = state >>> 24
						}
						bytes = await sharp(data, {
							raw: { ...size, channels },
						})
							.png()
							.toBuffer()
					}
				} else {
					bytes = await solid(size, 40 + 50 * (invocation - 2))
				}
				frames[invocation - 1] = bytes
				return { bytes }
			})
		const renderer = vi
			.spyOn(artModels, 'imageRenderer')
			.mockReturnValue(render)
		const auditPrompts: string[] = []
		const fetch = kernelFetch({
			slots: () => painterSlots('窗光'),
			audit: (request) => {
				auditPrompts.push(request.text)
				const [candidate] = kernelImageBuffers(request.body)
				return candidate.length > 50_000
					? failingAudit(['style'], '收敛画风')
					: passingAudit()
			},
		})
		try {
			await projectTest(async (project) => {
				// drawMainVisual draws exactly one visual with one retry: round 1's
				// noisy image fails the audit (or decodes into garbage), the redraw
				// persists to the deterministic accent/cover path. What the old
				// three-visual pool asserted per candidate — redraw persistence,
				// last-usable fallback, file-existence reuse — the single visual
				// now pins alone.
				const ctx = workbenchContext(
					project,
					{ ...replay, mode: 'replay', fetch },
					1,
					1,
				)
				const visual = await drawMainVisual(ctx, bible)
				expect(visual.cachePath).toBe('assets/style/main-visual.webp')
				// Round 1 failed (audit rejection or undecodable bytes), round 2's
				// redraw passed and persisted — exactly two renders, never a third.
				expect(render).toHaveBeenCalledTimes(2)
				expect(auditPrompts).toHaveLength(redraw === 'audit rejection' ? 2 : 1)
				const saved = await project.readFile(visual.cachePath)
				// The persisted visual is the round-2 frame — never the rejected or
				// broken round-1 render.
				expect(await pixel(saved)).toBeCloseTo(await pixel(frames[1]), -1)
				if (redraw === 'audit rejection') {
					expect(render.mock.calls[1][0]).toContain('收敛画风')
					expect(await pixel(saved)).not.toBeCloseTo(await pixel(frames[0]), -1)
				}
				// The deterministic path already holds the visual: a rerun reuses
				// the file at zero render cost instead of redrawing.
				expect(await drawMainVisual(ctx, bible)).toEqual(visual)
				expect(render).toHaveBeenCalledTimes(2)
			})
		} finally {
			renderer.mockRestore()
		}
	},
	30_000,
)

test('uses a supplied character design in both costume candidate rendering and auditing', async () => {
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, size, alpha) => ({
			bytes: await picture(size.width, size.height, alpha),
		}))
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const auditRequests: { text: string; images: number }[] = []
	const fetch = kernelFetch({
		slots: () => painterSlots('窗光'),
		audit: (request) => {
			auditRequests.push({ text: request.text, images: request.images })
			return passingAudit()
		},
	})
	try {
		await projectTest(async (project) => {
			const path = 'assets/ada-design.png'
			const design = await picture(64, 96, true)
			await project.writeFile(path, design)
			const ctx = workbenchContext(project, {
				...replay,
				mode: 'replay',
				fetch,
			})
			const designed = {
				...bible,
				characters: [
					{
						...bible.characters[0],
						references: [{ path, description: '创作者设定图' }],
					},
				],
			}
			await drawCostumeBatch(
				ctx,
				designed,
				designed.characters[0],
				costumeOf(designed.characters[0]),
			)
			const portraits = render.mock.calls.filter((call) => call[3])
			expect(portraits).toHaveLength(3)
			for (const [prompt, refs] of portraits) {
				expect(prompt).toContain('ada character design reference')
				expect(refs).toHaveLength(1)
				expect(await sharp(refs[0]).metadata()).toMatchObject({
					width: 64,
					height: 96,
				})
			}
			const audits = auditRequests.filter((request) =>
				request.text.includes('ada character design reference'),
			)
			expect(audits).toHaveLength(3)
			for (const { text, images } of audits) {
				expect(images).toBe(2)
				expect(text).toMatch(/Original image brief .*: Ada：蓝色制服/)
				expect(text).toContain('Image 2 is the ada character design reference.')
				expect(text).not.toContain(
					'Image 1 is the ada character design reference.',
				)
			}
			// The design reference is the identity image the batch appends after
			// the style selection, exactly as characterDesignReference declares.
			expect(characterDesignReference(designed.characters[0])).toMatchObject({
				role: 'identity',
				path,
			})
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('generates workbench costume candidates concurrently within image concurrency', async () => {
	const portrait = await picture(320, 480, true)
	const landscape = await picture(320, 180, false)
	let active = 0
	let peak = 0
	const release = Promise.withResolvers<void>()
	let started = 0
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, _size, transparent) => {
			active++
			peak = Math.max(peak, active)
			started++
			if (started >= 2) release.resolve()
			await release.promise
			active--
			return { bytes: transparent ? portrait : landscape }
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(project, { mode: 'replay', fetch })
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.candidates).toHaveLength(3)
			// fixture options configure concurrency=2: the batch's candidates
			// share one lane pool so peak stays bounded at 2 (>1 proves concurrent).
			expect(peak).toBe(2)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('a provider-incapable costume batch counts per-job failures exactly like undecodable renders', async () => {
	// task06-d 前的旧语义是让 provider-unsupported 炸掉整批——单候选的
	// 能力缺失把同批画成的候选与后续角色的批次一起拖死。两种失败通道
	// 现在同一计数语义（PREP-9）：供应商能力缺失与不可解码字节都只
	// 耗尽自己那张候选的重试、计进批次的 failed 张数，批次本身不抛——
	// 整失败组的快照透出靠这个计数（重试入口），不靠异常。
	const portrait = await picture(320, 480, true)
	for (const failure of ['unsupported', 'undecodable'] as const) {
		let portraits = 0
		const render = vi
			.fn<ReturnType<typeof artModels.imageRenderer>>()
			.mockImplementation(async (_prompt, _refs, _size, transparent) => {
				if (transparent) {
					portraits++
					return failure === 'unsupported'
						? { error: { code: 'unsupported', message: '文生图能力不支持' } }
						: { bytes: Buffer.from('not an image') }
				}
				return { bytes: portrait }
			})
		const renderer = vi
			.spyOn(artModels, 'imageRenderer')
			.mockReturnValue(render)
		const fetch = kernelFetch({
			slots: () => painterSlots('Ada'),
			audit: () => passingAudit(),
		})
		try {
			await projectTest(async (project) => {
				const ctx = workbenchContext(project, { mode: 'replay', fetch })
				const [ada] = bible.characters
				// Costume candidates paint transparent: every job of the batch hits
				// the failing portrait lane. 能力缺失与不可解码同一结局——
				// 零候选、failed 计满、批次正常返回（调用方按计数透出快照）。
				const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
				expect(batch.candidates).toHaveLength(0)
				expect(batch.failed).toBe(3)
				expect(portraits, failure).toBeGreaterThan(0)
			})
		} finally {
			renderer.mockRestore()
		}
	}
}, 30_000)

test('a provider-incapable costume batch settles every lane in full and persists nothing', async () => {
	// Confirm-point-1 doomed the batch on the first failure: queued candidates
	// never started and in-flight ones were aborted mid-flight. The workbench
	// batch has no abort — every queued lane runs its paint out（task06-d：
	// 全部落定后也不再拒绝——单候选的能力缺失计入 failed 张数，批次正常
	// 返回）。三个任务各烧一轮，什么也不落盘。
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, size, transparent) => {
			if (transparent)
				return { error: { code: 'unsupported', message: '文生图能力不支持' } }
			return { bytes: await picture(size.width, size.height, false) }
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	let slots = 0
	const fetch = kernelFetch({
		slots: () => {
			slots++
			return painterSlots('Ada')
		},
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(project, { mode: 'replay', fetch })
			const [ada] = bible.characters
			const scope = projectFiles
				.style({ level: 'series' })
				.path.replace('bible/style.json', '')
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			// provider-unsupported is a paint-level stop with no retry: exactly
			// one render per job, and the third job ran too — the lanes settled
			// in full instead of aborting the way the confirm-point-1 batch did.
			expect(batch.candidates).toHaveLength(0)
			expect(batch.failed).toBe(3)
			expect(render).toHaveBeenCalledTimes(3)
			expect(slots).toBe(3)
			for (const id of ['costume-1', 'costume-2', 'costume-3'])
				await expect(
					project.readFile(
						`${scope}candidates/characters/ada/uniform/${id}.webp`,
					),
				).rejects.toThrow()
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('preserves audited candidates into needs_attention when painter or visual audit escalates on retry', async () => {
	for (const culprit of ['painter', 'audit'] as const) {
		const render = validSpriteRender()
		const renderer = vi
			.spyOn(artModels, 'imageRenderer')
			.mockReturnValue(render)
		let slotCalls = 0
		let auditCalls = 0
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			const body = (await new Request(input, init).json()) as KernelBody
			const request = parseKernelBody(body)
			if (request.tools.includes('submit_image_slots')) {
				slotCalls++
				if (culprit === 'painter' && slotCalls > 1)
					return kernelSse('submit_image_slots', { bad: 'schema' })
				return kernelSse('submit_image_slots', painterSlots('Ada'))
			}
			if (request.tools.includes('submit_visual_audit')) {
				auditCalls++
				if (culprit === 'audit' && auditCalls > 2)
					return kernelSse('submit_visual_audit', { bad: 'schema' })
				return kernelSse(
					'submit_visual_audit',
					culprit === 'painter'
						? failingAudit(['description'], 'Missing hairpin.')
						: failingAudit(['artifacts'], 'Extra finger.'),
				)
			}
			throw new Error(`Unexpected request: ${request.tools.join(',')}`)
		})
		try {
			await projectTest(async (project) => {
				const art = service(
					project,
					{ ...replay, mode: 'replay', fetch },
					undefined,
					undefined,
					undefined,
					1,
				)
				const [job] = await art.register(
					[
						{
							id: 'ada/uniform/neutral',
							kind: 'character',
							description: 'Ada',
						},
					],
					bible,
				)
				const result = await art.draw(job, bible)
				expect(result.status).toBe('needs_attention')
				expect(
					await art.attentionCandidates('ada/uniform/neutral'),
				).toHaveLength(2)
			})
		} finally {
			renderer.mockRestore()
		}
	}
}, 30_000)

test('populates agent_run.asset_id on painter and visual review runs', async () => {
	const render = validSpriteRender()
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const workId = '11111111-1111-4111-8111-111111111111'
			const art = new ArtProduction(project, {
				replay: { ...replay, mode: 'replay', fetch },
				main,
				fast: main,
				visual: main,
				scope: { level: 'work', volumeId: 'v1', workId },
				image: {
					baseUrl: 'https://relay.invalid/v1',
					apiKey: 'offline-placeholder',
					model: 'offline-art-image',
					nativeMaxEdge: 1536,
					concurrency: 2,
					retries: 0,
					quality: 'medium',
					postProcess: 'off',
					upscaleTier: 'anime',
				},
			})
			const [job] = await art.register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
			expect(await art.draw(job, bible)).toEqual({ status: 'drawn' })
			const rows = project.database
				.prepare(
					'SELECT prompt_id, asset_id FROM agent_run WHERE work_id = ? ORDER BY started_at',
				)
				.all(workId) as { prompt_id: string; asset_id: string | null }[]
			expect(rows).toEqual([
				{ prompt_id: 'art.painter', asset_id: 'ada/uniform/neutral' },
				{ prompt_id: 'art.review-visual', asset_id: 'ada/uniform/neutral' },
				{ prompt_id: 'art.review-visual', asset_id: 'ada/uniform/neutral' },
			])
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('visual review candidateDigest distinguishes reference image changes in the journal', async () => {
	const fetch = kernelFetch({
		audit: () => passingAudit(),
	})
	await projectTest(async (project) => {
		const candidate = await picture(64, 64, true)
		const refA = await solidSprite(64, 64, '#aa2222')
		const refB = await solidSprite(64, 64, '#2222aa')
		const stream = createTextStream({
			fetch: createReplayFetch({ mode: 'replay', fetch }),
		})
		const ctx = {
			model: buildTextModel({ ...main, vision: true }),
			stream: (current, context, streamOptions) =>
				stream(current, context, {
					...streamOptions,
					apiKey: main.apiKey,
				} as Parameters<typeof stream>[2]),
			apiKey: main.apiKey,
			db: project.database,
		} satisfies Parameters<typeof auditImage>[0]
		const input = {
			kind: 'character',
			imagePrompt: 'Ada',
			brief: 'Ada',
		}
		await auditImage(
			ctx,
			[{ png: candidate }, { png: refA }],
			input,
			'audit:digest-test',
			'w1',
			'ada/uniform/neutral',
		)
		await auditImage(
			ctx,
			[{ png: candidate }, { png: refB }],
			input,
			'audit:digest-test',
			'w1',
			'ada/uniform/neutral',
		)
		expect(fetch).toHaveBeenCalledTimes(2)
	})
})

test('auditImage flattens transparent candidates and references onto #e5e5e5 and skips hint for opaque stacks', async () => {
	const seen: { text: string; images: Buffer[] }[] = []
	const fetch = kernelFetch({
		audit: (request) => {
			seen.push({
				text: request.text,
				images: kernelImageBuffers(request.body),
			})
			return passingAudit()
		},
	})
	await projectTest(async (project) => {
		const stream = createTextStream({
			fetch: createReplayFetch({ mode: 'replay', fetch }),
		})
		const ctx = {
			model: buildTextModel({ ...main, vision: true }),
			stream: (current, context, streamOptions) =>
				stream(current, context, {
					...streamOptions,
					apiKey: main.apiKey,
				} as Parameters<typeof stream>[2]),
			apiKey: main.apiKey,
			db: project.database,
		} satisfies Parameters<typeof auditImage>[0]

		const transparentCandidate = await picture(64, 96, true)
		const transparentBase = await picture(64, 96, true)
		await auditImage(
			ctx,
			[{ png: transparentCandidate }, { png: transparentBase }],
			{ kind: 'expression', imagePrompt: 'Ada', brief: 'Ada' },
			'audit:flatten-both',
			'w1',
			'ada/uniform/smile',
		)
		expect(seen).toHaveLength(1)
		expect(seen[0].text).toContain(
			'Transparent areas in Images 1, 2 are flattened onto a solid light gray (#e5e5e5) background for review',
		)
		expect(seen[0].images).toHaveLength(2)
		for (const buf of seen[0].images) {
			const { data, info } = await sharp(buf)
				.raw()
				.toBuffer({ resolveWithObject: true })
			expect(info.channels).toBe(3)
			expect([...data.subarray(0, 3)]).toEqual([229, 229, 229])
		}

		const opaqueA = await picture(64, 48, false)
		const opaqueB = await picture(64, 48, false)
		await auditImage(
			ctx,
			[{ png: opaqueA }, { png: opaqueB }],
			{ kind: 'cg', imagePrompt: 'Room', brief: 'Room' },
			'audit:opaque-both',
			'w1',
			'cg-room',
		)
		expect(seen).toHaveLength(2)
		expect(seen[1].text).not.toContain('Transparent areas')
		expect(seen[1].images[0].equals(opaqueA)).toBe(true)
		expect(seen[1].images[1].equals(opaqueB)).toBe(true)
	})
})

// --- 工作台造型批次永久性失败分类（visual-direction 任务 18）---

test('classifies unsupported-only costume batch and redraw batch as permanent unsupported failure', async () => {
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockResolvedValue({
			error: {
				code: 'unsupported',
				message: '透明底能力不支持；请换图片模型。',
			},
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.candidates).toHaveLength(0)
			expect(batch.failed).toBe(3)
			expect(batch.permanentFailure).toEqual({
				reason: 'unsupported',
				message: '透明底能力不支持；请换图片模型。',
			})

			// 手动重画通道共享 CostumeBatchResult 与同一分类逻辑。
			const redraw = await redrawCostumeBatch(ctx, bible, ada, costumeOf(ada), {
				note: '换一下姿势',
				count: 2,
				version: 1,
			})
			expect(redraw.candidates).toHaveLength(0)
			expect(redraw.failed).toBe(2)
			expect(redraw.permanentFailure).toEqual({
				reason: 'unsupported',
				message: '透明底能力不支持；请换图片模型。',
			})
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('classifies content-policy-only costume batch as permanent content_policy failure', async () => {
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockResolvedValue({
			error: {
				code: 'moderation',
				message: '透明底被内容审核拒绝。',
			},
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.candidates).toHaveLength(0)
			expect(batch.failed).toBe(3)
			expect(batch.permanentFailure).toEqual({
				reason: 'content_policy',
				message: '透明底被内容审核拒绝。',
			})
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('omits permanentFailure when all costume jobs fail from transient network/provider-outcome errors', async () => {
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockResolvedValue({
			error: {
				code: 'network',
				message: '图片服务暂时不可用，请检查接口地址、Key 和模型名后重试。',
			},
			doNotRegenerate: true,
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.candidates).toHaveLength(0)
			expect(batch.failed).toBe(3)
			expect(batch.permanentFailure).toBeUndefined()
			expect('permanentFailure' in batch).toBe(false)
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('omits permanentFailure on mixed permanent and transient failures', async () => {
	let call = 0
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async () => {
			call++
			if (call === 1)
				return {
					error: {
						code: 'unsupported',
						message: '透明底能力不支持；请换图片模型。',
					},
				}
			if (call === 2)
				return {
					error: {
						code: 'network',
						message: '图片连接失败，请检查接口地址、Key 和模型名。',
					},
					doNotRegenerate: true,
				}
			return {
				error: {
					code: 'moderation',
					message: '透明底被内容审核拒绝。',
				},
			}
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			// 并发 1 保证 3 张候选依次命中 unsupported / network / moderation。
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.candidates).toHaveLength(0)
			expect(batch.failed).toBe(3)
			expect(batch.permanentFailure).toBeUndefined()
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('omits permanentFailure on partial success even when every failed job is permanent', async () => {
	const portrait = await picture(320, 480, true)
	let call = 0
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async () => {
			call++
			if (call === 1) return { bytes: portrait }
			return {
				error: {
					code: 'unsupported',
					message: '透明底能力不支持；请换图片模型。',
				},
			}
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.candidates).toHaveLength(1)
			expect(batch.failed).toBe(2)
			expect(batch.permanentFailure).toBeUndefined()
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)

test('picks the first permanent reason when mixed permanent reasons fail the whole group', async () => {
	let call = 0
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async () => {
			call++
			if (call === 1)
				return {
					error: {
						code: 'unsupported',
						message: '透明底能力不支持；请换图片模型。',
					},
				}
			return {
				error: {
					code: 'moderation',
					message: '透明底被内容审核拒绝。',
				},
			}
		})
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const fetch = kernelFetch({
		slots: () => painterSlots('Ada'),
		audit: () => passingAudit(),
	})
	try {
		await projectTest(async (project) => {
			const ctx = workbenchContext(
				project,
				{ ...replay, mode: 'replay', fetch },
				0,
				1,
			)
			const [ada] = bible.characters
			const batch = await drawCostumeBatch(ctx, bible, ada, costumeOf(ada))
			expect(batch.candidates).toHaveLength(0)
			expect(batch.failed).toBe(3)
			expect(batch.permanentFailure).toEqual({
				reason: 'unsupported',
				message: '透明底能力不支持；请换图片模型。',
			})
		})
	} finally {
		renderer.mockRestore()
	}
}, 30_000)
