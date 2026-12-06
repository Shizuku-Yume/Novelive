import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createConfigStore } from '../../../../packages/creator/src/config'
import { ProjectEditor } from '../../../../packages/creator/src/editor/history'
import { importTxtProject } from '../../../../packages/creator/src/import/wizard'
import { Project } from '../../../../packages/creator/src/project'
import { createProduction } from '../../../../packages/creator/src/project/production'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { projectFiles } from '../../../../packages/format/src/model'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequest,
	kernelRequestText,
	kernelSse,
	kernelSseTurn,
} from '../../kernel-sse'
import { createTestCipher } from '../../test-cipher'
import { picture } from '../m1b-art/fixture'
import {
	artDirectory,
	configuration,
	gateDirectory,
	original,
	recoveredWriter,
	rejectedWriter,
} from './fixture'

// The author is invoked with NL_REPLAY=strict like every cassette build, but
// the production service would otherwise wrap the fetch below in its own
// strict replay layer against the default cassette directory and miss every
// kernel-era request before it reaches the synthetic responder. Blank the
// environment mode so the inner layer stays transparent; the outer fetch
// handles art-cassette reuse and recording itself.
process.env.NL_REPLAY = ''

const existing = createReplayFetch({ mode: 'strict', directory: artDirectory })
let hits = 0

/** One scene per chapter: both fixture chapters are a single paragraph. */
const sceneNvs = {
	paperBoat: 'scene 纸船\nsource p0001-p0003\n\n: 暮色中，一只纸船从桥下漂过。',
	lamplight:
		'scene 灯火\nsource p0001-p0002\n\n: 桥边的灯亮了，纸船继续向前漂。',
} as const

const proposedMarks = [
	{ name: 'dusk-glow', css: 'color: #aabbff;', perChar: true },
	{ name: 'boat-trail', css: 'opacity: 0.8;', perChar: false },
]

// The kernel-era writer/review flow (spec §4.3/§4.4): chapter.plan once,
// scene.write per scene with check_nvs before submit_scene, fidelity and
// style review lanes per scene, ledger.update at chapter close. The finish
// tools declared on each request identify the stage; model, prompt text and
// tool-result count carry the rest. The rejected-writer chapter two gate
// fails on its very first writer request (chapter.plan), so the failure
// branch never reaches scene.write; the recovered run starts from the plan
// again because the planner is not journaled.
function kernelStage(
	body: Parameters<typeof kernelRequest>[0],
): Response | undefined {
	const { tools, toolResults, text } = kernelRequest(body)
	const model: string = kernelRequest(body).body.model ?? ''
	const lamplight = text.includes('桥边的灯亮了，纸船继续向前漂')

	if (tools.includes('submit_plan')) {
		if (lamplight && model === rejectedWriter)
			return Response.json(
				{ error: { message: 'Temporary fixture rejection' } },
				{ status: 400 },
			)
		if (lamplight) assert.equal(model, recoveredWriter)
		return kernelSse('submit_plan', {
			scenes: [
				{
					title: lamplight ? '灯火' : '纸船',
					from: 'p0001',
					to: lamplight ? 'p0002' : 'p0003',
					cast: [],
					beats: ['adapt the single paragraph'],
					targetLines: 1,
				},
			],
		})
	}

	if (tools.includes('submit_scene')) {
		if (lamplight && model === rejectedWriter)
			return Response.json(
				{ error: { message: 'Temporary fixture rejection' } },
				{ status: 400 },
			)
		if (lamplight) assert.equal(model, recoveredWriter)
		const nvs = lamplight ? sceneNvs.lamplight : sceneNvs.paperBoat
		if (toolResults === 0)
			return kernelSseTurn('Drafting the scene, then checking it compiles.', [
				{ name: 'check_nvs', args: { nvs } },
			])
		return kernelSseTurn('The draft compiles; submitting the scene.', [
			{
				name: 'submit_scene',
				args: {
					nvs,
					// Only the first chapter proposes the custom marks the gate
					// resolves in the editor; chapter two keeps the proposal list empty.
					proposedMarks: lamplight ? [] : proposedMarks,
				},
			},
		])
	}

	if (tools.includes('submit_review')) {
		if (toolResults === 0)
			return kernelSseTurn('Checking the chapter context before judging.', [
				{ name: 'read_preview', args: {} },
			])
		return kernelSseTurn('The adaptation covers the source faithfully.', [
			{ name: 'submit_review', args: { issues: [] } },
		])
	}

	if (tools.includes('submit_style_review'))
		return kernelSse('submit_style_review', { issues: [] })

	if (tools.includes('submit_ledger'))
		return kernelSse('submit_ledger', {
			facts: [],
			injuries: [],
			openThreads: [],
		})

	return undefined
}

const synthetic: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	assert.equal(new URL(request.url).origin, 'https://relay.invalid')
	const path = new URL(request.url).pathname
	const body = request.headers.get('content-type')?.startsWith('multipart/')
		? Object.fromEntries(await request.formData())
		: await request.json()
	if (path.includes('/images/')) {
		const [width, height] = body.size.split('x').map(Number)
		const bytes = body.prompt.includes('远处昏暗的旧桥')
			? Buffer.from('bad image')
			: await picture(width, height, body.background === 'transparent')
		return Response.json({ data: [{ b64_json: bytes.toString('base64') }] })
	}
	const kernel = kernelStage(body)
	if (kernel) return kernel
	// Kernel-era requests no longer place the prompt in the first/last message
	// as a plain string; flatten every content block.
	const prompt: string = kernelRequestText(body)
	// Kernel-era art director: submit_staging is declared as a finish tool and
	// the answer is a tool_calls delta. The scene under staging closes the
	// request, so its text (not the read-only neighbor scenes) decides which
	// chapter is being directed.
	if (
		body.tools?.some(
			({ function: { name } }: { function: { name: string } }) =>
				name === 'submit_staging',
		)
	) {
		const second = kernelRequestText(body).includes('Scene 1 of 1 — 灯火')
		return kernelSse('submit_staging', {
			directives: second
				? [{ afterLineId: '', op: 'bg', args: { asset: 'room/night' } }]
				: [
						{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
						{
							afterLineId: '',
							op: 'show',
							args: {
								asset: 'new-character-ada/uniform/neutral',
								slot: 'center',
							},
						},
					],
			newAssets: second
				? [
						{
							id: 'room/night',
							kind: 'variant',
							description: '远处昏暗的旧桥',
							reason: '夜晚首次出现',
						},
					]
				: [
						{
							id: 'room/day',
							kind: 'location',
							description: '暮色中的安静桥边',
							reason: '首次出现',
						},
					],
			merges: {},
		})
	}
	// Kernel-era painter slots and visual audit: finish tools, scored audit.
	if (
		body.tools?.some(
			({ function: { name } }: { function: { name: string } }) =>
				name === 'submit_image_slots',
		)
	)
		return kernelSse('submit_image_slots', {
			subject: prompt.includes('远处昏暗的旧桥')
				? '远处昏暗的旧桥'
				: '窗外暮色，窗边一道微光。',
			pose: 'empty',
			camera: 'wide',
			lighting: 'dusk light',
			mood: 'quiet',
		})
	if (
		body.tools?.some(
			({ function: { name } }: { function: { name: string } }) =>
				name === 'submit_visual_audit',
		)
	)
		return kernelSse('submit_visual_audit', {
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
		})
	if (isPreviewSegmentRequest(body))
		return kernelSse('submit_preview', {
			summary: kernelRequestText(body).includes('桥边的灯亮了')
				? '灯火照亮纸船的去路。'
				: '纸船在暮色中经过桥下。',
			characters: [
				{
					name: 'Ada',
					aliases: [],
					description: '黑发、蓝眼',
					evidence: kernelRequestText(body).includes('桥边的灯亮了')
						? ['p0001', 'p0002']
						: ['p0001', 'p0002', 'p0003'],
				},
			],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	if (isDigestRequest(body))
		return kernelSse('submit_digest', {
			summary: '一只纸船在暮光中启程。',
		})
	const { tools, text } = kernelRequest(body)
	if (tools.includes('submit_disambiguation'))
		return kernelSse('submit_disambiguation', {
			verdict: 'merge',
			canonicalName: 'Ada',
			reason: 'Same entity',
			evidence: [],
		})
	if (tools.includes('submit_importance_verdicts')) {
		const section = text.split('Borderline candidates:\n')[1] ?? ''
		const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map((m) => m[1])
		return kernelSse('submit_importance_verdicts', {
			verdicts: ids.map((id) => ({ id, keep: true, reason: 'gate fixture' })),
		})
	}
	if (tools.includes('submit_entity_card'))
		return kernelSse('submit_entity_card', {
			aliases: [],
			description: '黑发、蓝眼的少女。',
			evidence: [
				{ chapterId: 'ch0001', paragraphId: 'p0001' },
				{ chapterId: 'ch0002', paragraphId: 'p0001' },
			],
			relations: [],
			visual: {
				anchors: ['黑发', '发卡'],
				colors: {
					hair: 'black hair',
					eyes: 'blue eyes',
					outfit: 'blue uniform',
				},
				costumes: [{ id: 'uniform', description: '蓝色制服' }],
			},
		})
	if (tools.includes('submit_volume_arcs'))
		return kernelSse('submit_volume_arcs', {
			arcs: [],
			timeline: [],
			foreshadowing: [],
			glossary: [],
		})
	throw new Error(
		`Unexpected m1b-gate request; finish tools: ${tools.join(', ') || '(none)'}`,
	)
}

const record = createReplayFetch({
	mode: 'record',
	directory: gateDirectory,
	normalizeIds: true,
	fetch: synthetic,
	case: 'm1b-gate',
	tags: ['synthetic', 'no-provider'],
})
const fetch: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	try {
		const response = await existing(request.clone())
		hits++
		return response
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!error.message.startsWith('Missing strict replay cassette:')
		)
			throw error
		return record(request).catch((failure) => {
			console.error(failure)
			throw failure
		})
	}
}

const root = await mkdtemp(join(homedir(), '.m1b-gate-author-'))
try {
	await rm(join(gateDirectory, 'cassette.jsonl'), { force: true })
	const config = createConfigStore(root, createTestCipher(), true)
	await config.update(configuration)
	const sourcePath = join(root, 'paper-boat.txt')
	await writeFile(sourcePath, original)
	const imported = await importTxtProject({
		sourcePath,
		folder: root,
		title: '纸船与灯火',
		encoding: 'utf-8',
		references: [],
	})
	assert.equal(imported.status, 'ready')
	if (imported.status !== 'ready') throw new Error('TXT fixture did not import')
	const { workId, projectDir } = imported
	const production = createProduction(
		root,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	try {
		await production.remember(workId, projectDir)
		const session = await production.get(workId)
		// D2 explicit start: opening the session only opens the lazy session —
		// preparation begins with the explicit start command, exactly the way
		// the import wizard's 开始制作 drives it. Preparation then runs as
		// service-level background work, so the snapshot is polled instead of
		// the queue idle. 视觉设定工作台（task 06 新流程）：确认点 1 已废止，
		// confirmVisual 不存在。
		// 开 autoFinalize——准备阶段自动定稿画风卡与每张已具备候选的
		// 角色卡，firstChapterReady 成立即提交章节行并恢复调度，第一章自动
		// 开工；保留盒带原本「一气呵成」的时间线（手动定稿路径下首批造型
		// 候选只能逐组 redrawCandidates，请求流完全不同）。设置必须在 start
		// 之前写好：准备现读作品文件里的 settings。
		{
			using project = await Project.open(projectDir)
			const series = await project.read(projectFiles.series)
			const file = projectFiles.work(series.volumeIds[0], workId)
			const work = await project.read(file)
			await project.write(file, {
				...work,
				settings: { ...work.settings, autoFinalize: true },
			})
		}
		await session.start()
		// 第一章自动开工（不停在已废止的 confirm-visual）：准备落定后章节行
		// 已提交，等相位经 producing 落到 confirm-first。
		for (let spins = 0; session.snapshot().phase !== 'confirm-first'; spins++) {
			const preparation = session.snapshot().preparation
			if (preparation?.status === 'failed')
				throw new Error(
					`Preparation failed while authoring: ${JSON.stringify(preparation.error)}`,
				)
			assert.ok(
				spins < 3000,
				`Production never reached confirm-first: ${JSON.stringify(session.snapshot().preparation)}`,
			)
			const { promise, resolve } = Promise.withResolvers<void>()
			setTimeout(resolve, 20)
			await promise
		}
		await session.queue.idle()
		assert.equal(
			session.snapshot().phase,
			'confirm-first',
			JSON.stringify(session.snapshot()),
		)
		// 工作台终态（对应旧 visual.characters.length === 1 的断言）：一张
		// 角色卡，画风与角色卡都由 autoFinalize 定稿，第一章放行门已开。
		const visual = session.snapshot().visual
		assert.ok(visual, 'Expected the visual workbench snapshot')
		assert.equal(
			visual.cards.filter((card) => card.kind === 'character').length,
			1,
		)
		assert.deepEqual(visual.gates, {
			styleFinal: true,
			firstChapterReady: true,
		})
		{
			using project = await Project.open(projectDir)
			const editor = new ProjectEditor(project, 'v0001', workId)
			const target = { workId, chapterId: 'ch0001' }
			const { chapter, editorId } = await editor.open(target)
			const dusk = chapter.markSuggestions.find(
				({ name }) => name === 'dusk-glow',
			)
			assert.ok(dusk)
			await editor.resolveMark({
				...target,
				editorId,
				expectedRevision: chapter.revision,
				suggestionId: dusk.id,
				decision: 'accept',
			})
		}
		await config.update({ models: { writing: { model: rejectedWriter } } })
		await session.continue()
		await session.queue.idle()
		assert.equal(
			session.snapshot().blockedChapterId,
			'ch0002',
			JSON.stringify(session.snapshot()),
		)
		await config.update({ models: { writing: { model: recoveredWriter } } })
		await session.retry('ch0002')
		await session.queue.idle()
		assert.equal(
			session.snapshot().phase,
			'done',
			JSON.stringify(session.snapshot()),
		)
		assert.equal(session.snapshot().chapters[0].issue, undefined)
		assert.ok(session.snapshot().chapters[1].issue)
		assert.ok(hits > 0, 'Expected exact matches from the existing art cassette')
		console.log(
			`Reused ${hits} existing art responses; added only synthetic gate responses.`,
		)
	} finally {
		await production.close()
	}
} finally {
	await rm(root, { recursive: true, force: true })
}
