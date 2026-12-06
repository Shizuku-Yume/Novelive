import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { projectFiles, type Style } from '@novelive/format/model'
import sharp from 'sharp'
import type { TextConnection } from '../../../../packages/creator/src/models/text'
import { ArtProduction } from '../../../../packages/creator/src/pipeline/art'
import {
	createArtContext,
	writeRegistry,
} from '../../../../packages/creator/src/pipeline/art/production'
import {
	drawCostumeBatch,
	drawMainVisual,
} from '../../../../packages/creator/src/pipeline/art/visual-workbench'
import { Project } from '../../../../packages/creator/src/project'
import { persistOwnedEntries } from '../../../../packages/creator/src/project/series/ownership'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { bible, projectSeed } from './fixture'

function replayMode() {
	const mode = process.env.NL_REPLAY
	if (mode !== 'record' && mode !== 'strict')
		throw new Error('Set NL_REPLAY=record or NL_REPLAY=strict.')
	return mode
}

const mode = replayMode()

const root = join(homedir(), '.local/novelive-tools/m1b-art-provider')
const directory = join(root, 'cassette')
const ledger = join(homedir(), 'memory/poke_5b9601/files/novelive/usage.csv')
const imageModel = 'gpt-image-2.6-sunburst'
const mainModel = 'devin-swe-2-1'
const fastModel = 'deepseek-v4.1-flash'
const visualModel = 'gemini-3.8-flash'
const reservation = 48_000
const imageLimit = 12
let calls = 0
let images = 0
let tokens = 0
let estimated = 0
let previousImages = 0
let previousTokens = 0

function usage(body: string, streaming: boolean) {
	const events = streaming
		? body
				.split('\n')
				.filter((line) => line.startsWith('data:') && !line.includes('[DONE]'))
				.map((line) => JSON.parse(line.slice(5)))
		: [JSON.parse(body)]
	const value = events.findLast((event) => event.usage)?.usage
	const total =
		value?.total_tokens ?? value?.prompt_tokens + value?.completion_tokens
	return Number.isSafeInteger(total) && total > 0 ? Number(total) : undefined
}

const paidFetch: typeof globalThis.fetch = async (input, init) => {
	if (mode !== 'record')
		throw new Error('Offline art smoke cannot call upstream')
	const request = new Request(input, init)
	const isImage = /\/images\/(generations|edits)$/.test(
		new URL(request.url).pathname,
	)
	const multipart = request.headers
		.get('content-type')
		?.startsWith('multipart/')
	const body = request.clone()
	const model = multipart
		? (await body.formData()).get('model')
		: (await body.json()).model
	if (
		isImage
			? model !== imageModel
			: ![mainModel, fastModel, visualModel].includes(model)
	)
		throw new Error('Unexpected provider model')
	if (
		previousTokens + tokens + reservation > 1_000_000 ||
		(isImage && previousImages + images >= imageLimit)
	)
		throw new Error('Provider recording allocation reached')
	calls++
	if (isImage) images++
	tokens += reservation
	let total: number | undefined
	try {
		const response = await globalThis.fetch(request)
		if (response.ok) {
			try {
				total = usage(
					await response.clone().text(),
					response.headers.get('content-type')?.includes('text/event-stream') ??
						false,
				)
			} catch {
				// Keep the reservation if provider usage was not parseable.
			}
		} else console.error(`Provider HTTP ${response.status} for ${model}`)
		return response
	} finally {
		if (total === undefined) estimated++
		tokens += (total ?? reservation) - reservation
		await appendFile(
			ledger,
			`${new Date().toISOString().slice(0, 10)},${model},1,${total ?? reservation},${isImage ? 1 : 0},M1b/03 art smoke${total === undefined ? ' (reserved upper bound)' : ''}\n`,
		)
	}
}

const recordMissing: typeof globalThis.fetch = (input, init) => {
	const request = new Request(input, init)
	return createReplayFetch({
		mode: 'record',
		directory,
		case: 'm1b-art-provider',
		fetch:
			request.method === 'GET'
				? (recordedRequest) => globalThis.fetch(recordedRequest, init)
				: paidFetch,
	})(request)
}

async function run() {
	const baseUrl =
		mode === 'record'
			? process.env.NL_IMAGE_BASE_URL
			: 'https://relay.invalid/v1'
	const apiKey = mode === 'record' ? process.env.NL_IMAGE_API_KEY : 'offline'
	if (!baseUrl || !apiKey)
		throw new Error('Recording requires the provisioned relay environment.')
	if (mode === 'record') {
		for (const line of (await readFile(ledger, 'utf8')).split('\n')) {
			const [, , , tokens, images, purpose] = line.split(',')
			if (purpose?.startsWith('M1b/03 art smoke')) {
				previousTokens += Number(tokens)
				previousImages += Number(images)
			}
		}
	}
	const url = new URL(baseUrl)
	if (url.pathname === '/') url.pathname = '/v1'
	const connection = {
		baseUrl: url.href,
		apiKey,
		contextWindow: 16_384,
		format: 'openai-completions',
		compat: 'auto',
	} satisfies Omit<TextConnection, 'model'>
	await mkdir(root, { recursive: true, mode: 0o700 })
	const dir = await mkdtemp(join(root, 'project-'))
	try {
		using project = await Project.create(join(dir, 'work'), {
			...projectSeed,
			volumeIds: ['v1'],
		})
		const art = new ArtProduction(project, {
			replay: {
				mode: mode === 'record' ? 'replay' : 'strict',
				directory,
				fetch: mode === 'record' ? recordMissing : paidFetch,
			},
			main: { ...connection, model: mainModel },
			fast: { ...connection, model: fastModel },
			visual: { ...connection, model: visualModel, vision: true },
			image: {
				baseUrl: connection.baseUrl,
				apiKey,
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 1,
				quality: 'medium',
				postProcess: 'off',
				upscaleTier: 'anime',
			},
		})
		// 视觉设定工作台流程（任务 06 后确认点 1 的 candidates/confirmVisual
		// 已删除）：造型候选按组画一批、定稿一张装成立绘基准，画风定稿后画
		// 一张主视觉。提供方冒烟覆盖的仍是同一条出图后端管线。
		const ctx = createArtContext(project, {
			replay: {
				mode: mode === 'record' ? 'replay' : 'strict',
				directory,
				fetch: mode === 'record' ? recordMissing : paidFetch,
			},
			main: { ...connection, model: mainModel },
			fast: { ...connection, model: fastModel },
			visual: { ...connection, model: visualModel, vision: true },
			image: {
				baseUrl: connection.baseUrl,
				apiKey,
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 1,
				quality: 'medium',
				postProcess: 'off',
				upscaleTier: 'anime',
			},
		})
		// 画风定稿（fixture 级复刻 confirmSeriesStyleReferences 的持久终态：
		// 作品没有向导参考图时纯文字兜底——references 为空、条目转
		// confirmed）；随后一张主视觉。
		const style: Style = { ...bible.style, status: 'confirmed' }
		await writeRegistry(ctx, () =>
			persistOwnedEntries(
				project,
				ctx.options.readScope ?? ctx.scope,
				ctx.scope,
				projectFiles.style,
				[style],
			),
		)
		await drawMainVisual(ctx, { ...bible, style })
		const adaCostumes = bible.characters[0].costumes
		if (!adaCostumes?.length)
			throw new Error('Fixture bible is missing ada costumes')
		const batch = await drawCostumeBatch(
			ctx,
			{ ...bible, style },
			bible.characters[0],
			adaCostumes[0],
		)
		console.log(`Costume candidates: ${batch.candidates.length}`)
		const confirmed = { ...bible, style }
		// 注册先行（ada/uniform/neutral 在行里）才能把候选装成基准——与
		// session 定稿的安装副作用同一路径（installCostumeCandidate → adopt）。
		// 冒烟直接登记立绘基准行：真实流程里它由导演 staging 声明进登记表。
		const [base] = await art.register(
			[
				{
					id: 'ada/uniform/neutral',
					kind: 'character',
					description: 'Ada in her uniform',
				},
			],
			confirmed,
		)
		await art.adopt(base.assetId, batch.candidates[0].cachePath)
		const jobs = await art.register(
			[
				{
					id: 'ada/uniform/angry',
					kind: 'expression',
					description: 'Ada narrows her eyes in frustration',
				},
				{
					id: 'room/day',
					kind: 'location',
					description: 'Quiet classroom in afternoon light',
				},
				{
					id: 'cg-window',
					kind: 'cg',
					description:
						'Ada stands next to the classroom window and watches the falling rain',
				},
			],
			confirmed,
		)
		const drawn = new Set<string>()
		for (const job of jobs) {
			if (
				job.kind === 'cg' &&
				(!drawn.has('ada/uniform/neutral') || !drawn.has('room/day'))
			) {
				console.error(
					`${job.assetId}: skipped because a reference was not drawn`,
				)
				process.exitCode = 1
				continue
			}
			const result = await art.draw(
				job,
				confirmed,
				job.kind === 'cg'
					? {
							costumes: ['ada/uniform/neutral'],
							location: 'room/day',
						}
					: undefined,
			)
			console.log(`${job.assetId}: ${result.status}`)
			if (result.status !== 'drawn') {
				console.error(result.issue)
				process.exitCode = 1
				continue
			}
			drawn.add(job.assetId)
			const entry = (await art.registry()).entries.find(
				({ id }) => id === job.assetId,
			)
			if (!entry) throw new Error('Missing drawn asset registry entry')
			const metadata = await sharp(
				await project.readFile(entry.path),
			).metadata()
			if (
				metadata.format !== 'webp' ||
				((job.kind === 'character' || job.kind === 'expression') &&
					!metadata.hasAlpha)
			)
				throw new Error('Unexpected output format or missing portrait alpha')
		}
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}

try {
	await run()
} catch (error) {
	console.error(
		mode === 'record'
			? `Art recording stopped: ${error instanceof Error ? error.name : 'unknown error'}`
			: error,
	)
	process.exitCode = 1
} finally {
	console.log(
		`Paid usage: ${calls} calls, ${tokens} tokens (${estimated} estimated), ${images} images including reservations.`,
	)
}
