import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConfigStore } from '../../../../packages/creator/src/config'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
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
import { artDirectory, configuration } from '../m1b-gate/fixture'
import { driveWorkbenchJourneys } from './drive'
import { directory } from './fixture'

// 与兄弟作者同一条约定：以 NL_REPLAY=strict 调用，但制作服务本身不能再
// 包一层 strict——外层 fetch 自己处理 art 磁带复用与录制。
process.env.NL_REPLAY = ''

const existing = createReplayFetch({ mode: 'strict', directory: artDirectory })

let hits = 0

/** 一章一场；source 段覆盖该章真实提取段恰好一次（标题段在内）：
 * 第一章 p0001-p0005（标题 + 四段正文），第二章 p0001-p0004。 */
const sceneNvs = {
	dock: 'scene 码头\nsource p0001-p0005\n\n: 雾起时，港口的灯一盏盏亮了起来。',
	warehouse:
		'scene 仓库\nsource p0001-p0004\n\n: 仓库深处，只有一盏吊灯还亮着。',
} as const

// The responder is the polish-journey one adapted to the two-character
// workbench book: EPUB illustration screening/crops lane with a multi-person
// design illustration split across both characters, entity cards for Ada AND
// Bob (figure tags included so the e2e's 人物标签 controls have real data),
// then the chapter-production writing/staging lanes. Every verdict is a pure
// function of the request text, so the exact same preparation replaying in
// the e2e's second/third import (same book, fresh workId) key-matches here.
function kernelStage(
	body: Parameters<typeof kernelRequest>[0],
): Response | undefined {
	const { tools, toolResults, text } = kernelRequest(body)
	const warehouse = text.includes('仓库深处，只有一盏吊灯还亮着')

	if (tools.includes('submit_screening')) {
		// 本书导入恰好两张插图：双人的人设图（duo.png）与一张无人物的装饰图。
		// 人设图属于 Ada（推荐标签带角色 id），装饰图 irrelevant。
		const character = text.includes('duo.png')
		return kernelSse('submit_screening', {
			label: character ? 'character' : 'irrelevant',
			...(character ? { characterId: 'new-character-ada' } : {}),
			reason: '合成工作台磁带筛选结论。',
		})
	}

	if (tools.includes('submit_crops')) {
		// 插图人物裁切：duo.png 是 document-order 的第一张（illustration-1），
		// 一张双人图拆给两个角色——Ada（置信度 0.6）与 Bob（0.95），框镜像
		// cropFixtureVerdicts.duo 但 colorMode 报 'color'：彩色插图既供人物
		// 参考也进画风来源判定（黑白只载人）。plain.png（illustration-2）
		// 没有可识别角色，空列表（彩色——不影响，它不进候选因为没有人物）。
		const isDuo = text.includes('Illustration: illustration-1')
		return kernelSse('submit_crops', {
			colorMode: 'color',
			characters: isDuo
				? [
						{
							characterId: 'new-character-ada',
							body: { ymin: 83, xmin: 47, ymax: 958, xmax: 313 },
							face: { ymin: 104, xmin: 78, ymax: 333, xmax: 266 },
							confidence: 0.6,
						},
						{
							characterId: 'new-character-bob',
							body: { ymin: 83, xmin: 609, ymax: 958, xmax: 875 },
							face: { ymin: 104, xmin: 641, ymax: 333, xmax: 828 },
							confidence: 0.95,
						},
					]
				: [],
		})
	}

	if (tools.includes('submit_plan'))
		return kernelSse('submit_plan', {
			scenes: [
				{
					title: warehouse ? '仓库' : '码头',
					from: 'p0001',
					to: warehouse ? 'p0004' : 'p0005',
					cast: [],
					beats: ['adapt the single paragraph'],
					targetLines: 1,
				},
			],
		})

	if (tools.includes('submit_scene')) {
		const nvs = warehouse ? sceneNvs.warehouse : sceneNvs.dock
		if (toolResults === 0)
			return kernelSseTurn('Drafting the scene, then checking it compiles.', [
				{ name: 'check_nvs', args: { nvs } },
			])
		return kernelSseTurn('The draft compiles; submitting the scene.', [
			{ name: 'submit_scene', args: { nvs, proposedMarks: [] } },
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
		const second = kernelRequestText(body).includes('Scene 1 of 1 — 仓库')
		return kernelSse('submit_staging', {
			directives: second
				? [{ afterLineId: '', op: 'bg', args: { asset: 'warehouse/night' } }]
				: [
						{ afterLineId: '', op: 'bg', args: { asset: 'dock/dusk' } },
						{
							afterLineId: '',
							op: 'show',
							args: {
								asset: 'new-character-ada/uniform/neutral',
								slot: 'left',
							},
						},
						{
							afterLineId: '',
							op: 'show',
							args: {
								asset: 'new-character-bob/workwear/neutral',
								slot: 'right',
							},
						},
					],
			newAssets: second
				? [
						{
							id: 'warehouse/night',
							kind: 'location',
							description: '仓库深处，一盏吊灯',
							reason: '首次出现',
						},
					]
				: [
						{
							id: 'dock/dusk',
							kind: 'location',
							description: '雾气里的港口码头',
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
			subject: prompt.includes('仓库') ? '仓库深处的吊灯' : '雾港码头的灯火',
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
	if (isPreviewSegmentRequest(body)) {
		const warehouse = kernelRequestText(body).includes('仓库深处')
		return kernelSse('submit_preview', {
			summary: warehouse
				? '仓库里的货单对不上数目。'
				: '雾港的灯亮起，船早到了。',
			characters: [
				{
					name: 'Ada',
					aliases: [],
					description: '黑发、蓝眼',
					evidence: warehouse
						? ['p0002', 'p0004']
						: ['p0002', 'p0003', 'p0005'],
				},
				{
					name: 'Bob',
					aliases: [],
					description: '高个、肩宽',
					evidence: warehouse ? ['p0002', 'p0003'] : ['p0002', 'p0004'],
				},
			],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
	if (isDigestRequest(body))
		return kernelSse('submit_digest', {
			summary: '雾港的夜里，一批货的数目对不上。',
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
			verdicts: ids.map((id) => ({
				id,
				keep: true,
				reason: 'workbench fixture',
			})),
		})
	}
	if (tools.includes('submit_entity_card')) {
		// 实体卡按提示词里的实体 id 分派（`Entity: <name> (character, id …)`）。
		// Ada 的视觉字段逐字节对齐 m1b-art 的设定集条目（出图提示词里逐字节
		// 一致的部分因此复用既有磁带行）；Bob 是第二张第一章主要角色卡。
		// figure 是 task 01 的人物标签（gender/age），e2e 的人物标签控件读它。
		const bob = text.includes('id new-character-bob')
		return kernelSse('submit_entity_card', {
			aliases: [],
			description: bob ? '高个、肩宽的搬运工。' : '黑发、蓝眼的少女。',
			figure: bob
				? { gender: 'male', age: 'adult' }
				: { gender: 'female', age: 'teen' },
			evidence: bob
				? [
						{ chapterId: 'ch0001', paragraphId: 'p0004' },
						{ chapterId: 'ch0002', paragraphId: 'p0003' },
					]
				: [
						{ chapterId: 'ch0001', paragraphId: 'p0003' },
						{ chapterId: 'ch0002', paragraphId: 'p0004' },
					],
			relations: [],
			visual: bob
				? {
						anchors: ['短寸头', '工装外套'],
						colors: {
							hair: 'brown hair',
							eyes: 'brown eyes',
							outfit: 'tan workwear jacket',
						},
						costumes: [{ id: 'workwear', description: '工装外套' }],
					}
				: {
						anchors: ['黑发', '发卡'],
						colors: {
							hair: 'black hair',
							eyes: 'blue eyes',
							outfit: 'blue uniform',
						},
						costumes: [{ id: 'uniform', description: '蓝色制服' }],
					},
		})
	}
	if (tools.includes('submit_volume_arcs'))
		return kernelSse('submit_volume_arcs', {
			arcs: [],
			timeline: [],
			foreshadowing: [],
			glossary: [],
		})
	throw new Error(
		`Unexpected visual-workbench request; finish tools: ${tools.join(', ') || '(none)'}`,
	)
}

const record = createReplayFetch({
	mode: 'record',
	directory,
	normalizeIds: true,
	rebindIds: true,
	reuseRecorded: true,
	fetch: synthetic,
	case: 'visual-workbench',
	tags: ['synthetic', 'no-provider'],
})
// 调试钩子：NL_AUTHOR_STAGING_DUMP 指向目录时，把每个 submit_staging
// 请求体落盘（两次录制背靠背 diff，定位录制间漂移的字段）。
const stagingDump = process.env.NL_AUTHOR_STAGING_DUMP
let stagingSeq = 0
const fetch: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	if (
		stagingDump &&
		new URL(request.url).pathname.includes('chat/completions')
	) {
		const text = await request
			.clone()
			.text()
			.catch(() => '')
		if (text.includes('submit_staging')) {
			const { writeFile } = await import('node:fs/promises')
			await writeFile(join(stagingDump, `staging-${stagingSeq++}.json`), text)
		}
	}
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

const root = await mkdtemp(join(tmpdir(), 'visual-workbench-author-'))
try {
	await rm(join(directory, 'cassette.jsonl'), { force: true })
	const config = createConfigStore(root, createTestCipher(), true)
	// 图像并发必须保持 fixture 的 concurrency: 1（缺省，勿覆写）：并发下
	// 图片完成与规划/审核车道按机器时序交错，请求流不再是纯函数，
	// 严格回放无键可寻（polish-journey 作者的同一注释钉过这条）。
	await config.update(configuration)
	await driveWorkbenchJourneys({
		root,
		config,
		fetch,
		log: (message) => console.log(message),
	})
	console.log(
		`Reused ${hits} existing art responses; authored the visual-workbench cassette.`,
	)
} finally {
	await rm(root, { recursive: true, force: true })
}
