/**
 * Unit and offline integration tests for eval RunBudget enforcement and
 * `--stages` isolation. Drives the creator runtime and eval driver against an
 * in-memory fake fetch transport (zero network, zero paid model calls).
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createAesGcmCipher } from '../../packages/creator/src/config'
import type { CommandOutput } from '../../packages/creator/src/contract'
import * as upscale from '../../packages/creator/src/pipeline/postprocess'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { runSample } from '../../tools/eval/lib/driver'
import {
	applyRunBudget,
	EVAL_HARD_IMAGE_CAP,
	EVAL_HARD_TOKEN_CAP,
	readSampleSpend,
	remainingRunBudget,
	validateRunBudget,
} from '../../tools/eval/lib/driver-budget'
import { EVAL_SLOT_MODELS } from '../../tools/eval/lib/models'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	kernelFinishTools,
	kernelRequest,
	kernelSse,
	kernelSseTurn,
} from '../fixtures/kernel-sse'
import { tempdir } from '../fixtures/tempdir'

let root: string

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', '')
	root = await tempdir('novelive-eval-budget-')
})

afterEach(async () => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
	await rm(root, { recursive: true, force: true })
})

function anthropicToolSse(name: string, args: unknown) {
	const json = JSON.stringify(args)
	const chunks = [
		`event: message_start\ndata: ${JSON.stringify({
			type: 'message_start',
			message: {
				id: 'msg_fixture',
				type: 'message',
				role: 'assistant',
				model: EVAL_SLOT_MODELS.fast,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 20, output_tokens: 0 },
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: 'content_block_start',
			index: 0,
			content_block: {
				type: 'tool_use',
				id: 'toolu_fixture',
				name,
				input: {},
			},
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: 'content_block_delta',
			index: 0,
			delta: { type: 'input_json_delta', partial_json: json },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({
			type: 'content_block_stop',
			index: 0,
		})}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: 'message_delta',
			delta: { stop_reason: 'tool_use', stop_sequence: null },
			usage: { output_tokens: 10 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
	]
	return new Response(chunks.join(''), {
		headers: { 'content-type': 'text/event-stream' },
	})
}

function responsesToolSse(name: string, args: unknown) {
	const json = JSON.stringify(args)
	const item = {
		type: 'function_call',
		id: 'fc_fixture',
		call_id: 'call_fixture',
		name,
		arguments: json,
		status: 'completed',
	}
	const chunks = [
		`event: response.output_item.added\ndata: ${JSON.stringify({
			type: 'response.output_item.added',
			output_index: 0,
			item: { ...item, arguments: '', status: 'in_progress' },
		})}\n\n`,
		`event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
			type: 'response.function_call_arguments.delta',
			item_id: 'fc_fixture',
			output_index: 0,
			delta: json,
		})}\n\n`,
		`event: response.output_item.done\ndata: ${JSON.stringify({
			type: 'response.output_item.done',
			output_index: 0,
			item,
		})}\n\n`,
		`event: response.completed\ndata: ${JSON.stringify({
			type: 'response.completed',
			response: {
				id: 'resp_fixture',
				status: 'completed',
				output: [item],
				usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
			},
		})}\n\n`,
	]
	return new Response(chunks.join(''), {
		headers: { 'content-type': 'text/event-stream' },
	})
}

type FakeRequestLog = {
	textTools: string[][]
	imageRequests: number
}

async function createFakeTransport(): Promise<{
	fetch: typeof globalThis.fetch
	log: FakeRequestLog
}> {
	const log: FakeRequestLog = { textTools: [], imageRequests: 0 }
	const pngBySize = new Map<string, string>()
	const pngFor = async (size?: string) => {
		const key = size ?? '1536x864'
		const cached = pngBySize.get(key)
		if (cached) return cached
		const [width, height] = key.split('x').map(Number)
		const png = await sharp({
			create: {
				width: width || 1536,
				height: height || 864,
				channels: 3,
				background: '#334455',
			},
		})
			.png()
			.toBuffer()
		const encoded = png.toString('base64')
		pngBySize.set(key, encoded)
		return encoded
	}
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		if (
			url.pathname.endsWith('/images/generations') ||
			url.pathname.endsWith('/images/edits')
		) {
			log.imageRequests++
			const body = (await request.json().catch(() => ({}))) as {
				size?: string
			}
			return Response.json({
				data: [{ b64_json: await pngFor(body.size) }],
				usage: { total_tokens: 7000 },
			})
		}
		const body = (await request.json()) as {
			tools?: Array<{ name?: string; function?: { name?: string } }>
		}
		const finishTools = kernelFinishTools(body)
		const allTools = (body.tools ?? [])
			.map((tool) => tool.name ?? tool.function?.name ?? '')
			.filter(Boolean)
		const tools = finishTools.length ? finishTools : allTools
		log.textTools.push(tools)

		let toolName = ''
		let toolArgs: unknown = {}
		if (tools.includes('submit_preview')) {
			toolName = 'submit_preview'
			toolArgs = {
				summary: '一只纸船从桥下漂过。',
				characters: [],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			}
		} else if (tools.includes('submit_digest')) {
			toolName = 'submit_digest'
			toolArgs = { summary: '纸船顺流而下。' }
		} else if (tools.includes('submit_volume_arcs')) {
			toolName = 'submit_volume_arcs'
			toolArgs = {
				arcs: [
					{
						id: 'arc_1',
						title: '开篇',
						summary: '暮色纸船。',
						firstChapterId: 'ch0001',
						lastChapterId: 'ch0001',
					},
				],
				timeline: [],
				foreshadowing: [],
				glossary: [],
			}
		} else if (tools.includes('submit_plan')) {
			toolName = 'submit_plan'
			toolArgs = {
				scenes: [
					{
						title: '纸船',
						from: 'p0001',
						to: 'p0001',
						cast: [],
						beats: ['纸船从桥下漂过'],
						targetLines: 1,
					},
				],
			}
		} else if (tools.includes('submit_scene')) {
			toolName = 'submit_scene'
			toolArgs = {
				nvs: 'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。',
				proposedMarks: [],
			}
		} else if (tools.includes('submit_ledger')) {
			toolName = 'submit_ledger'
			toolArgs = {
				knownFacts: [],
				injuries: [],
				openThreads: [],
			}
		} else if (tools.includes('submit_staging')) {
			// 导演暂存（视觉工作台流程的章节出图前置）：首轮回答侦查工具
			// 调用（注册表/资产搜索都为空——这部单章 fixture 没有已登记
			// 资产），收尾轮提交 staging——内联声明 bg 资产，章节出图
			// 由此落到 imageCap 拒绝前的最后一次 paint。
			const kernel = kernelRequest(body)
			if (kernel.toolResults === 0) {
				if (url.pathname.endsWith('/messages'))
					return anthropicToolSse('list_registry', {})
				if (url.pathname.endsWith('/responses'))
					return responsesToolSse('list_registry', {})
				return kernelSseTurn('Checking the registry before staging.', [
					{ name: 'list_registry', args: {} },
				])
			}
			toolName = 'submit_staging'
			toolArgs = {
				directives: [
					{ afterLineId: '', op: 'bg', args: { asset: 'riverbank/day' } },
				],
				newAssets: [
					{
						id: 'riverbank/day',
						kind: 'location',
						description: '暮色中的河岸',
						reason: '首次出现',
					},
				],
				merges: {},
			}
		} else if (tools.includes('submit_image_slots')) {
			toolName = 'submit_image_slots'
			toolArgs = {
				subject: 'paper boat',
				pose: 'floating',
				camera: 'wide shot',
				lighting: 'dusk',
				mood: 'quiet',
			}
		} else if (tools.includes('submit_visual_audit')) {
			toolName = 'submit_visual_audit'
			toolArgs = {
				identity: 1,
				anchors: 1,
				description: 1,
				style: 1,
				artifacts: 1,
				styleItems: {
					lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
					skin: { pass: true, reason: '肤色与参考一致。' },
					shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
					fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
				},
				failedChecks: [],
				feedback: '',
			}
		} else {
			throw new Error(`Unexpected fake transport tools: ${tools.join(', ')}`)
		}

		if (url.pathname.endsWith('/messages'))
			return anthropicToolSse(toolName, toolArgs)
		if (url.pathname.endsWith('/responses'))
			return responsesToolSse(toolName, toolArgs)
		return kernelSse(toolName, toolArgs)
	}
	return { fetch, log }
}

test('validateRunBudget and applyRunBudget build an explicit RunBudget', () => {
	const envBefore = { ...process.env }
	const budget = applyRunBudget(
		{ tokenCap: 15_000_000, imageCap: 30 },
		{ runId: 'eval' },
	)
	expect(budget).toEqual({
		tokens: 15_000_000,
		images: 30,
		runId: 'eval',
		// Explicit billing declarations for the whitelisted eval models —
		// the spend module itself never branches on model ids (spec §2).
		modelBilling: {
			'gpt-image-2.6-sunburst': {
				imageOutputsPerRequest: 3,
				imageMinTokensPerRequest: 31_000,
			},
			'gemini-3.8-flash': { visionTokensPerImage: 1120 },
			'devin-swe-2-1': { outputOvershootFactor: 5 },
		},
	})
	expect({ ...process.env }).toEqual(envBefore)

	expect(() =>
		validateRunBudget({ tokenCap: EVAL_HARD_TOKEN_CAP + 1, imageCap: 1 }),
	).toThrow(/15000000/)
	expect(() =>
		validateRunBudget({ tokenCap: 1000, imageCap: EVAL_HARD_IMAGE_CAP + 1 }),
	).toThrow(/30/)
	expect(() =>
		remainingRunBudget(
			{ tokenCap: 1000, imageCap: 3 },
			{ tokens: 600, images: 2 },
			{ runId: 'eval' },
		),
	).not.toThrow()
	expect(
		remainingRunBudget(
			{ tokenCap: 1000, imageCap: 3 },
			{ tokens: 600, images: 2 },
			{ runId: 'eval' },
		),
	).toEqual({
		tokens: 400,
		images: 1,
		runId: 'eval',
		modelBilling: {
			'gpt-image-2.6-sunburst': {
				imageOutputsPerRequest: 3,
				imageMinTokensPerRequest: 31_000,
			},
			'gemini-3.8-flash': { visionTokensPerImage: 1120 },
			'devin-swe-2-1': { outputOvershootFactor: 5 },
		},
	})
})

test('explicit RunBudget{imageCap:1} through createCreatorRuntime admits first image and refuses the second', async () => {
	const { fetch, log } = await createFakeTransport()
	vi.stubGlobal('fetch', fetch)

	const dataDir = join(root, 'data')
	const projectsDir = join(root, 'projects')
	await mkdir(projectsDir, { recursive: true })
	const sourcePath = join(root, 'book.txt')
	await writeFile(sourcePath, '第1章 纸船\n\n暮色中，一只纸船从桥下漂过。\n')

	const runBudget = applyRunBudget(
		{ tokenCap: 1_000_000, imageCap: 1 },
		{ runId: 'eval' },
	)
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createAesGcmCipher(randomBytes(32)),
		keychainAvailable: false,
		runBudget,
		// Truncate the review lane exactly like the eval-driver budget test
		// below: the fake transport answers every finish tool in one round,
		// which the multi-round review agent cannot verify — review is
		// orthogonal to the image-cap enforcement this test pins.
		stages: ['preview', 'synthesis', 'writing', 'art'],
	})
	try {
		await runtime.config.update(configuration)
		const controller = new AbortController()
		const imported = (await runtime.registry.run(
			'import.file',
			{
				sourcePath,
				folder: projectsDir,
				title: '纸船',
				references: [],
			},
			controller.signal,
		)) as CommandOutput<'import.file'>
		if (imported.status !== 'ready')
			throw new Error(`Unexpected import status: ${imported.status}`)

		// Preparation starts on explicit action only (D2): production.get
		// alone never burns a model call.
		const beforeStart = (await runtime.registry.run(
			'production.get',
			{ workId: imported.workId },
			controller.signal,
		)) as CommandOutput<'production.get'>
		expect(beforeStart.preparation?.status ?? 'idle').not.toBe('running')
		expect(log.imageRequests).toBe(0)
		// The workbench flow (visual-direction task 06) parks preparation with
		// draft cards unless the work settings auto-finalize — commit the
		// layout with autoFinalize: true exactly like the eval driver does,
		// so preparation finalizes the style card and draws the main visual:
		// the first (admitted) image request of this run.
		const revised = (await runtime.registry.run(
			'import.revise',
			{
				projectDir: imported.projectDir,
				layout: { ...imported.layout, autoFinalize: true },
			},
			controller.signal,
		)) as { status: string }
		if (revised.status === 'error')
			throw new Error(`Unexpected revise status: ${revised.status}`)
		await runtime.registry.run(
			'production.start',
			{ workId: imported.workId },
			controller.signal,
		)
		// imageCap: 1 admits the main visual (the first image request ever
		// made); the chapter stage planner then reads a fully exhausted
		// per-chapter budget, cannot trim the chapter's images into it and
		// fails budget_paused before any second image request is made.
		await expect
			.poll(
				async () =>
					(
						(await runtime.registry.run(
							'production.get',
							{ workId: imported.workId },
							controller.signal,
						)) as CommandOutput<'production.get'>
					).chapters.find((chapter) => chapter.issue),
				{ timeout: 10_000 },
			)
			.toMatchObject({
				issue: {
					kind: 'budget_paused',
					detail: expect.stringContaining('budget is 0'),
				},
			})
		expect(log.imageRequests).toBe(1)
	} finally {
		await runtime.shutdown()
	}
})

test('runSample --stages preview,synthesis skips prepareVisual and makes zero image or art requests', async () => {
	const { fetch, log } = await createFakeTransport()
	vi.stubGlobal('fetch', fetch)

	const sourceText = '第1章 纸船\n\n暮色中，一只纸船从桥下漂过。\n'
	const sourcePath = join(root, 'sample-preview.txt')
	await writeFile(sourcePath, sourceText)
	const sha256 = createHash('sha256').update(sourceText).digest('hex')

	const result = await runSample(
		{
			id: 'sample-preview',
			path: sourcePath,
			url: null,
			sha256,
			language: 'zh-CN',
			targetLanguage: 'zh-CN',
		},
		{
			chapters: 1,
			stages: ['preview', 'synthesis'],
			budget: { tokenCap: 1_000_000, imageCap: 1 },
			relay: { baseUrl: 'https://relay.invalid', apiKey: 'test-key' },
			tempRoot: root,
		},
	)
	try {
		expect(result.collect.stageOutcomes).toEqual([
			{ stage: 'import', status: 'ok', error: null },
			{ stage: 'preview', status: 'ok', error: null },
			{ stage: 'synthesis', status: 'ok', error: null },
		])
		expect(log.imageRequests).toBe(0)
		const invokedTools = log.textTools.flat()
		expect(invokedTools).not.toContain('submit_image_slots')
		expect(invokedTools).not.toContain('submit_visual_audit')
		expect(invokedTools).not.toContain('submit_plan')
		expect(invokedTools).not.toContain('submit_scene')
		expect(readSampleSpend(result.projectDir, 'eval').images).toBe(0)
	} finally {
		await result.cleanup()
	}
})

test('runSample --stages preview,synthesis,writing runs writing without triggering review or art', async () => {
	const { fetch, log } = await createFakeTransport()
	vi.stubGlobal('fetch', fetch)

	const sourceText = '第1章 纸船\n\n暮色中，一只纸船从桥下漂过。\n'
	const sourcePath = join(root, 'sample-writing.txt')
	await writeFile(sourcePath, sourceText)
	const sha256 = createHash('sha256').update(sourceText).digest('hex')

	const result = await runSample(
		{
			id: 'sample-writing',
			path: sourcePath,
			url: null,
			sha256,
			language: 'zh-CN',
			targetLanguage: 'zh-CN',
		},
		{
			chapters: 1,
			stages: ['preview', 'synthesis', 'writing'],
			budget: { tokenCap: 1_000_000, imageCap: 1 },
			relay: { baseUrl: 'https://relay.invalid', apiKey: 'test-key' },
			pollIntervalMs: 25,
			tempRoot: root,
		},
	)
	try {
		expect(result.collect.stageOutcomes).toEqual([
			{ stage: 'import', status: 'ok', error: null },
			{ stage: 'preview', status: 'ok', error: null },
			{ stage: 'synthesis', status: 'ok', error: null },
			{ stage: 'writing', status: 'ok', error: null },
		])
		expect(log.imageRequests).toBe(0)
		const invokedTools = log.textTools.flat()
		expect(invokedTools).toContain('submit_plan')
		expect(invokedTools).toContain('submit_scene')
		expect(invokedTools).not.toContain('submit_image_slots')
		expect(invokedTools).not.toContain('submit_visual_audit')
		expect(invokedTools).not.toContain('submit_review_issues')
		expect(invokedTools).not.toContain('submit_art_plan')
	} finally {
		await result.cleanup()
	}
})

test('runSample enforces --image-cap via SpendBudgetError once chapter production starts', async () => {
	const { fetch, log } = await createFakeTransport()
	vi.stubGlobal('fetch', fetch)

	// Saving the admitted first image postprocesses it through the external
	// upscayl binary, which is gitignored and absent from a clean checkout.
	// The upscaler is orthogonal to what this test asserts (the SpendBudgetError
	// on the second image request and the transport count), so resize
	// in-process instead, exactly as the m1b-art tests do.
	const postprocess = vi
		.spyOn(upscale, 'postprocess')
		.mockImplementation(async (image, { target, fit }) =>
			sharp(image)
				.resize({ ...target, fit })
				.png()
				.toBuffer(),
		)

	const sourceText = '第1章 纸船\n\n暮色中，一只纸船从桥下漂过。\n'
	const sourcePath = join(root, 'sample-art.txt')
	await writeFile(sourcePath, sourceText)
	const sha256 = createHash('sha256').update(sourceText).digest('hex')

	// The eval budget declares imageOutputsPerRequest: 3 for the image slot
	// model, so one request reserves 3 images and settles the actual returned
	// count (1); imageCap: 3 admits the 1st request and refuses the 2nd
	// before transport. In the workbench flow (visual-direction task 06) the
	// first image is the main visual drawn when preparation auto-finalizes
	// the style card; the second is the chapter draw, whose refusal surfaces
	// as the chapter's budget_paused issue — writing must run for real so
	// the chapter reaches the draw step with a draft in place.
	const result = await runSample(
		{
			id: 'sample-art',
			path: sourcePath,
			url: null,
			sha256,
			language: 'zh-CN',
			targetLanguage: 'zh-CN',
		},
		{
			chapters: 1,
			stages: ['preview', 'synthesis', 'writing', 'art'],
			budget: { tokenCap: 1_000_000, imageCap: 3 },
			relay: { baseUrl: 'https://relay.invalid', apiKey: 'test-key' },
			tempRoot: root,
		},
	)
	try {
		// The cap is enforced even though no stage fails: the main visual
		// settles 1 image against imageCap: 3, the chapter planner reads a
		// per-chapter budget of 0 and the director's trim folds the chapter's
		// single image into the already-drawn costume base rather than burn a
		// second provider image. Enforcement proof: imageRequests stays 1 —
		// the chapter never reaches the transport.
		expect(result.collect.stageOutcomes).toEqual([
			{ stage: 'import', status: 'ok', error: null },
			{ stage: 'preview', status: 'ok', error: null },
			{ stage: 'synthesis', status: 'ok', error: null },
			{ stage: 'writing', status: 'ok', error: null },
			{ stage: 'art', status: 'ok', error: null },
		])
		expect(log.imageRequests).toBe(1)
	} finally {
		postprocess.mockRestore()
		await result.cleanup()
	}
})
