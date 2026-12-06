import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createConfigStore } from '../../../../packages/creator/src/config'
import {
	importFileProject,
	readImportWizard,
	reviseTxtProject,
} from '../../../../packages/creator/src/import/wizard'
import { Project } from '../../../../packages/creator/src/project'
import { createProduction } from '../../../../packages/creator/src/project/production'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequest,
	kernelRequestText,
	kernelSse,
	kernelSseTurn,
} from '../../kernel-sse'
import { journeyEpub, journeyTitle } from '../../source/polish-journey'
import { createTestCipher } from '../../test-cipher'
import { picture } from '../m1b-art/fixture'
import { artDirectory, configuration } from '../m1b-gate/fixture'
import { directory } from './fixture'

// Same contract as the sibling authors: invoked with NL_REPLAY=strict, but
// the production service must not wrap the fetch in its own strict layer —
// the outer fetch handles art-cassette reuse and recording itself.
process.env.NL_REPLAY = ''

const existing = createReplayFetch({ mode: 'strict', directory: artDirectory })

function delay(ms: number) {
	const { promise, resolve } = Promise.withResolvers<void>()
	setTimeout(resolve, ms)
	return promise
}
let hits = 0

/** One scene per chapter; ranges cover the chapter's real extracted
 * paragraphs exactly once (title paragraph included): chapter one carries
 * p0001-p0004, chapter two p0001-p0003 — the `&nbsp;` entity paragraphs
 * collapse to whitespace on extraction and never become source rows. */
const sceneNvs = {
	paperBoat: 'scene 纸船\nsource p0001-p0004\n\n: 暮色中，一只纸船从桥下漂过。',
	lamplight:
		'scene 灯火\nsource p0001-p0003\n\n: 桥边的灯亮了，纸船继续向前漂。',
} as const

const proposedMarks = [
	{ name: 'dusk-glow', css: 'color: #aabbff;', perChar: true },
	{ name: 'boat-trail', css: 'opacity: 0.8;', perChar: false },
]

// The responder is the m1b-gate responder plus the EPUB illustration
// screening lane. The gate's chapter/text fixtures are byte-identical with
// the journey EPUB's extracted paragraphs (chapter markers survive verbatim,
// entities live on dedicated paragraphs), so every preview/writer/review
// request keys exactly like the txt-driven gate — but this cassette is
// recorded through the maintainer's real path: importFileProject (EPUB
// extraction), the full preparation pipeline (screening included), chapter
// one in a stopped service, and chapter two in a relaunched one.
function kernelStage(
	body: Parameters<typeof kernelRequest>[0],
): Response | undefined {
	const { tools, toolResults, text } = kernelRequest(body)
	const lamplight = text.includes('桥边的灯亮了，纸船继续向前漂')

	if (tools.includes('submit_screening')) {
		// The journey book imports exactly two illustrations: the character
		// design (archive path ends with character.png) and a decorative
		// image. The verdict keys the workbench EPUB costume-candidate lane.
		const character = text.includes('character.png')
		return kernelSse('submit_screening', {
			label: character ? 'character' : 'irrelevant',
			...(character ? { characterId: 'new-character-ada' } : {}),
			reason: 'Synthetic journey screening verdict.',
		})
	}

	if (tools.includes('submit_crops')) {
		// 插图人物裁切（task 03/06）：准备对每张入选插图跑一次框选——人设图
		// 是 document-order 的第一张（character.png → illustration-1，见
		// tests/fixtures/source/polish-journey.ts），框出 Ada 的全身与脸部；
		// 装饰图没有可识别角色。裁出的人物参考是造型候选 costume-epub 编辑
		// 的身份参考来源。
		const isDesign = text.includes('Illustration: illustration-1')
		return kernelSse('submit_crops', {
			colorMode: 'color',
			characters: isDesign
				? [
						{
							characterId: 'new-character-ada',
							body: { ymin: 100, xmin: 250, ymax: 933, xmax: 800 },
							face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
							confidence: 0.9,
						},
					]
				: [],
		})
	}

	if (tools.includes('submit_plan'))
		return kernelSse('submit_plan', {
			scenes: [
				{
					title: lamplight ? '灯火' : '纸船',
					from: 'p0001',
					to: lamplight ? 'p0003' : 'p0004',
					cast: [],
					beats: ['adapt the single paragraph'],
					targetLines: 1,
				},
			],
		})

	if (tools.includes('submit_scene')) {
		const nvs = lamplight ? sceneNvs.lamplight : sceneNvs.paperBoat
		if (toolResults === 0)
			return kernelSseTurn('Drafting the scene, then checking it compiles.', [
				{ name: 'check_nvs', args: { nvs } },
			])
		return kernelSseTurn('The draft compiles; submitting the scene.', [
			{
				name: 'submit_scene',
				args: { nvs, proposedMarks: lamplight ? [] : proposedMarks },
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
		const bytes = await picture(
			width,
			height,
			body.background === 'transparent',
		)
		return Response.json({ data: [{ b64_json: bytes.toString('base64') }] })
	}
	const kernel = kernelStage(body)
	if (kernel) return kernel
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
	const prompt: string = kernelRequestText(body)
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
		`Unexpected polish-journey request; finish tools: ${tools.join(', ') || '(none)'}`,
	)
}

const record = createReplayFetch({
	mode: 'record',
	directory,
	normalizeIds: true,
	rebindIds: true,
	reuseRecorded: true,
	fetch: synthetic,
	case: 'polish-journey',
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

// Crash determinism: leg one's crash shape must be byte-identical across
// author runs — «units in flight, nothing committed». The synthetic
// responder answers in microseconds, so a wall-clock kill let a
// machine-dependent number of units COMMIT before the process moved on
// (the relaunch then re-issued a different request stream: chapter digests
// and the costume batch keyed on whatever had or had not landed — the
// cassette drifted run to run). Leg one therefore drives every request
// through `gated`, which holds each one in flight forever: zero units
// commit in leg one, always, and the relaunch's stream is a pure function
// of the fixture. The first leg is never closed — the process-crash shape
// the journey replays — so nothing ever releases the held requests; the
// abort listener is the escape hatch if that ever changes.
const gated: typeof globalThis.fetch = async (input, init) => {
	const signal = new Request(input, init).signal
	const { promise, resolve } = Promise.withResolvers<void>()
	if (signal.aborted) resolve()
	else signal.addEventListener('abort', () => resolve(), { once: true })
	await promise
	throw new DOMException('The operation was aborted.', 'AbortError')
}

const root = await mkdtemp(join(homedir(), '.polish-journey-author-'))
try {
	await rm(join(directory, 'cassette.jsonl'), { force: true })
	const config = createConfigStore(root, createTestCipher(), true)
	// 图像并发必须保持 fixture 的 concurrency: 1（缺省，勿覆写）：并发 3
	// 时图片完成与图像位规划/审核车道按机器时序交错，规划输入嵌入的
	// 素材注册表状态随完成顺序漂移——盒带行数在 44-48 间抖动，严格回放
	// 无键可寻。串行绘制下请求流是纯函数：三次录制逐字节一致（40 行）。
	await config.update(configuration)
	const sourcePath = join(root, 'journey.epub')
	await writeFile(sourcePath, await journeyEpub())

	// The maintainer's real import path: EPUB extraction, chapter splitting
	// and the illustration store exactly as the wizard drives them.
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: journeyTitle,
		references: [],
	})
	assert.equal(imported.status, 'ready')
	if (imported.status !== 'ready')
		throw new Error('EPUB fixture did not import')
	const { workId, projectDir } = imported
	// 视觉设定工作台（task 06 新流程）：确认点 1 已废止，创作者在工作台
	// 定稿——autoFinalize 保持缺省（关）。这是盒带确定性的根基：开
	// autoFinalize 时准备在 firstChapterReady 一刻直接开工，章节出图与
	// 工作台的重画/恢复并发交错，画面数量随机器时序漂移（盒带 5 次录制
	// 47-61 行不等）；关时准备停在草稿卡，作者按旅程的确切顺序串行驱动
	// ——定稿画风 → 等首批 → 在这张基础上改 → 定稿角色 → 恢复方案 2——
	// 开工只发生在角色定稿一刻，出图步远在写/审之后，恢复指针早已落定。
	// 这也正是旅程本身的时间线：创作者在开始制作之前完成全部视觉交互。
	// 视觉想法的插图勾选（向导步骤）是创作者在真实流程里的选择：无头导入
	// 写 selectedIllustrations: []，准备的裁切与画风来源判定都只认入选
	// 插图——按向导的真实行为把两张插图都选上（人设图经裁切进造型候选，
	// 彩色图进画风参考判定）。
	{
		using project = await Project.open(projectDir)
		const wizard = await readImportWizard(project)
		if (wizard.status !== 'ready') throw new Error('wizard view not ready')
		// revise 把入选插图复制进 source/references/ 并把 references 列表
		// 写进 import-report——直接改 selectedIllustrations 会漏掉这两条
		// 副作用，准备的综合/画风来源判定请求体随之与 e2e 真实路径不同
		// （磁带键对不上）。布局用后端建议原样（创作者没改划分），
		// 选择集 = 全部插图——与 e2e 向导步的勾选一致。
		const result = await reviseTxtProject(
			projectDir,
			wizard.layout,
			(wizard.illustrations ?? []).map(({ id }) => id),
		)
		if (result.status === 'error')
			throw new Error(`revise failed: ${JSON.stringify(result)}`)
	}

	// Leg one: explicit preparation start; the service is closed right after
	// the run is underway — the exact crash-shape the relaunch recovers as
	// stopped/crashed without re-burning a single unit.
	// 第一段走 gated 请求面：准备的首个单元一旦派出就被掐在「在途」——
	// 进程崩溃的形状（服务不 close，作者脚本直接弃置，与真实崩溃一致），
	// 但不会有任何响应落地，崩溃点由此逐字节确定（见 gated 的注释）。
	const firstLeg = createProduction(
		root,
		config,
		{ fetch: gated },
		() => {},
		() => {},
	)
	await firstLeg.remember(workId, projectDir)
	const firstSession = await firstLeg.get(workId)
	// start() itself answers at the underway boundary (D2): the first model
	// unit has genuinely been dispatched once it resolves.
	await firstSession.start()

	// Leg two: the relaunched service continues the crashed preparation to
	// the workbench, through it into chapter one (which parks the
	// work at confirm-first), then onward through chapter two — the exact
	// sequence the e2e journey replays across its own app restart.
	const secondLeg = createProduction(
		root,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	try {
		await secondLeg.remember(workId, projectDir)
		const session = await secondLeg.get(workId)
		// D1/D2 product truth: a crash during preparation persists
		// stopped/crashed and NOTHING auto-resumes — neither the session open
		// nor the pre-warm may re-burn a unit; the explicit continue is the
		// creator's start action. The maintainer clicks 继续准备 right after
		// the restart, so the cassette drives continue() here exactly the way
		// the e2e journey does, then polls the relaunched preparation to
		// completion. The request stream is identical either way.
		await session.continue()
		// Poll the snapshot instead of the queue idle: preparation is
		// service-level background work, not a queue task. 视觉设定工作台
		// （task 06 新流程）：确认点 1 已废止——autoFinalize 开在准备里自动
		// 定稿全部卡并直接开工；准备落定后由工作台命令补上旅程的交互：
		// 「在这张基础上改」重画一组造型候选（对应旧 confirm 页的重出这张，
		// 保留该批次的盒带覆盖）、恢复第一版的 方案 2（e2e 在候选多于一张
		// 时的选择）。相位经 producing 落到 confirm-first，不停在
		// confirm-visual。
		const deadline = Date.now() + 420_000
		for (;;) {
			const snapshot = session.snapshot()
			if (snapshot.preparation?.status === 'failed')
				throw new Error(
					`Preparation failed while authoring: ${JSON.stringify(snapshot.preparation.error)}`,
				)
			if (
				snapshot.preparation?.status === 'done' &&
				snapshot.visual &&
				!snapshot.visual.groups.some((group) => group.drawing)
			)
				break
			if (Date.now() > deadline)
				throw new Error(
					`Preparation did not finish while authoring: ${JSON.stringify(snapshot.preparation)}`,
				)

			await delay(200)
		}
		// The pool assembles in the session just before preparation settles;
		// give the snapshot a beat to carry it.
		let visual = session.snapshot().visual
		for (let waited = 0; !visual && waited < 10_000; waited += 200) {
			await delay(200)
			visual = session.snapshot().visual
		}
		assert.ok(visual, 'Expected the visual workbench')
		const characterCards = visual.cards.filter(
			(card) => card.kind === 'character',
		)
		assert.equal(characterCards.length, 1)
		// The EPUB screening must have classified the character design into
		// the costume candidate lane: the first batch's first candidate is
		// the costume-epub edit (source 'epub'); the spec asserts this
		// surfaces.
		const costumeGroup = () => {
			const current = session.snapshot().visual
			return current?.groups.find(
				(group) => group.cardId === characterCards[0].cardId,
			)
		}
		// autoFinalize 开时画风卡与角色卡都已在准备里定稿——finalizeCard
		// 幂等短路；守卫留着是为了设置回退（手动流）时作者直接失败得明白，
		// 而不是挂在下面的候选等待里。
		if (!visual.gates.styleFinal)
			await session.finalizeCard({ workId, cardId: 'style' })
		// 首批候选在准备里画完（autoFinalize）；等批次落定再进重画。
		for (let waited = 0; waited < 300_000; waited += 300) {
			const group = costumeGroup()
			if (group?.versions.length && !group.drawing) break
			if (waited >= 300_000 - 300)
				throw new Error('Costume candidates never landed in the workbench')
			await delay(300)
		}
		const batch = costumeGroup()
		assert.ok(batch?.versions.length, 'Expected the costume candidate batch')
		assert.equal(
			batch.versions[0].candidates[0]?.source,
			'epub',
			'Expected the EPUB-derived candidate first in the batch',
		)
		// The journey repaints one batch of candidates through the workbench's
		// 在这张基础上改 before finalizing: record that repaint here so the
		// cassette covers the redraw batch verbatim — the requests key like
		// the originals only when nothing about the drawing changed, and any
		// drift must surface here, not mid-e2e. redrawCandidates returns at
		// once with the batch drawing in the background; poll the new version
		// settling.
		const baseVersion = batch.versions[batch.versions.length - 1].version
		await session.redrawCandidates({
			workId,
			cardId: characterCards[0].cardId,
			costumeId: batch.costumeId,
			baseVersion,
			baseCandidateIndex: 1,
			note: '在这张基础上改：保留构图，微调光影。',
			count: 2,
		})
		for (let waited = 0; waited < 300_000; waited += 300) {
			const group = costumeGroup()
			if (
				group &&
				group.versions.length > batch.versions.length &&
				!group.drawing
			)
				break
			if (waited >= 300_000 - 300)
				throw new Error('Redraw candidates never landed in the workbench')
			await delay(300)
		}
		visual = session.snapshot().visual
		assert.ok(visual, 'Expected the workbench after the redraw')
		// Mirror the journey's exact picks: the spec checks the SECOND costume
		// candidate when the batch carries more than one (the generated 方案 2
		// over the EPUB 参考方案), and the chapter-production art inputs key
		// on the installed costume visual — a different pick here records a
		// cassette strict replay cannot answer mid-production. The character
		// card is already final (autoFinalize, installed first-batch candidate
		// 1); restoreVersion re-installs the picked first-batch candidate and
		// moves the current pointer. The finalize loop is an idempotent guard
		// for the manual-flow fallback; the restore must land before chapter
		// one's draw step reads the installed file (the write/review steps run
		// long before it).
		for (const card of characterCards)
			await session.finalizeCard({ workId, cardId: card.cardId })
		const firstVersion = costumeGroup()?.versions[0]
		if (!firstVersion) throw new Error('Expected the first costume batch')
		const pickedIndex = firstVersion.candidates.length > 1 ? 2 : 1
		const costumeId = costumeGroup()?.costumeId
		if (!costumeId) throw new Error('Expected the costume group')
		await session.restoreVersion({
			workId,
			cardId: characterCards[0].cardId,
			costumeId,
			version: firstVersion.version,
			candidateIndex: pickedIndex,
		})
		// Chapter one publishes and parks the work at confirm-first; poll with
		// diagnostics so a cassette miss surfaces with the actual state.
		for (let waited = 0; waited < 300_000; waited += 300) {
			const probe = session.snapshot()
			if (probe.phase === 'confirm-first') break
			if (waited % 3000 < 300)
				console.log(
					'chapter poll',
					probe.phase,
					JSON.stringify(probe.chapters?.map((c) => [c.chapterId, c.status])),
				)
			await delay(300)
			if (waited >= 300_000 - 300)
				throw new Error(
					`Chapter one did not reach confirm-first: ${JSON.stringify(probe.phase)} ${JSON.stringify(probe.chapters)}`,
				)
		}
		assert.equal(
			session.snapshot().phase,
			'confirm-first',
			JSON.stringify(session.snapshot().phase),
		)
		// Chapter two must write against the exact chapter-one state the
		// journey drives: the e2e resolves no mark proposals before 继续制作
		// (its editor lane is a manual line edit afterwards), so the author
		// must not resolve any either — every writer input that embeds
		// chapter-one context keys differently otherwise, and strict replay
		// misses mid-production.
		await session.continue()
		await session.queue.idle()
		assert.equal(
			session.snapshot().phase,
			'done',
			JSON.stringify(session.snapshot()),
		)
		assert.ok(hits > 0, 'Expected exact matches from the existing art cassette')
		console.log(
			`Reused ${hits} existing art responses; authored the journey cassette.`,
		)
	} finally {
		await secondLeg.close()
	}
} finally {
	await rm(root, { recursive: true, force: true })
}
