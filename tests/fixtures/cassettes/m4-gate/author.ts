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
import { entitySlug } from '../../../../packages/creator/src/synthesis/cluster'
import { projectFiles } from '../../../../packages/format/src/model'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequest,
	kernelSse,
	kernelSseTurn,
} from '../../kernel-sse'
import { createTestCipher } from '../../test-cipher'
import { picture } from '../m1b-art/fixture'
import { writeScreeningEpub } from './books'
import {
	configuration,
	directory,
	first,
	joined,
	other,
	screeningDirectory,
	screeningReason,
} from './fixture'

process.env.NL_REPLAY = ''
const screening = process.argv.includes('--epub')
const gateRoomId = `new-location-${entitySlug('河岸')}`
const target = screening ? screeningDirectory : directory

// Authored synthetic responses only: this fetch never delegates to a network.
const synthetic: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	assert.equal(new URL(request.url).origin, 'https://relay.invalid')
	const body = request.headers.get('content-type')?.startsWith('multipart/')
		? Object.fromEntries(await request.formData())
		: await request.json()
	if (new URL(request.url).pathname.includes('/images/')) {
		const [width, height] = String(body.size).split('x').map(Number)
		return Response.json({
			data: [
				{
					b64_json: (
						await picture(width, height, body.background === 'transparent')
					).toString('base64'),
				},
			],
			usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
		})
	}
	// Kernel-era screening, writer/review, and synthesis requests declare their
	// finish tool on the request body.
	const kernel = kernelRequest(body)
	if (kernel.tools.includes('submit_screening')) {
		const isScene = kernel.text.includes('Archive path: scene.png')
		return kernelSse('submit_screening', {
			label: isScene ? 'character' : 'irrelevant',
			...(isScene ? { characterId: 'new-character-ada' } : {}),
			reason: screeningReason,
		})
	}
	// 插图人物裁切（task 03 插图裁切 / task 06 工作台的 EPUB 身份参考来源）：
	// 准备阶段对每张入选插图跑一次框选。人设图（scene.png 筛选判为
	// character 的那张）框出 Ada 的全身与脸部；无关插图没有可识别角色。
	// 请求文本里带 Illustration: <id>——illustration-1 是书里的第一张
	// （scene.png，见 books.ts 的 spine 顺序）。
	if (kernel.tools.includes('submit_crops')) {
		const isDesign = kernel.text.includes('Illustration: illustration-1')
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
	if (kernel.tools.includes('submit_plan'))
		return kernelSse('submit_plan', {
			scenes: [
				{
					title: 'Scene',
					from: 'p0001',
					to: screening ? 'p0005' : 'p0001',
					cast: [],
					beats: ['adapt the single paragraph'],
					targetLines: 1,
				},
			],
		})
	if (kernel.tools.includes('submit_scene')) {
		const nvs = `scene 启程\nsource ${screening ? 'p0001-p0005' : 'p0001-p0001'}\n\n: 一只纸船驶向灯火。`
		if (kernel.toolResults === 0) {
			const probe = kernelSseTurn('Drafting the scene, then checking it.', [
				{ name: 'check_nvs', args: { nvs } },
			])
			// The scheduling-window gate measures a slow writer turn: the '山路'
			// chapter's first scene.write answer carries a long SSE comment
			// preamble before the tool call frames.
			if (kernel.text.includes('旅人走过山路'))
				return new Response(
					`: synthetic scheduling window\n\n${await probe.text()}`,
					{ headers: probe.headers },
				)
			return probe
		}
		return kernelSseTurn('The draft compiles; submitting the scene.', [
			{ name: 'submit_scene', args: { nvs, proposedMarks: [] } },
		])
	}
	if (kernel.tools.includes('submit_review')) {
		if (kernel.toolResults === 0)
			return kernelSseTurn('Checking the chapter context before judging.', [
				{ name: 'read_preview', args: {} },
			])
		return kernelSseTurn('The adaptation covers the source faithfully.', [
			{ name: 'submit_review', args: { issues: [] } },
		])
	}
	if (kernel.tools.includes('submit_style_review'))
		return kernelSse('submit_style_review', { issues: [] })
	if (kernel.tools.includes('submit_ledger'))
		return kernelSse('submit_ledger', {
			facts: [],
			injuries: [],
			openThreads: [],
		})
	if (
		body.tools?.some(
			(tool: { function: { name: string } }) =>
				tool.function.name === 'submit_staging',
		)
	) {
		const alreadyDeclared =
			kernel.text.includes('Chapter 2') ||
			kernel.text.includes('第二章') ||
			kernel.text.includes('第三章')
		return kernelSse('submit_staging', {
			directives: [
				{ afterLineId: '', op: 'bg', args: { asset: `${gateRoomId}/day` } },
			],
			newAssets: alreadyDeclared
				? []
				: [
						{
							id: `${gateRoomId}/day`,
							kind: 'location',
							description: '安静的河岸',
							reason: '首次出现',
						},
					],
			merges: {},
		})
	}
	// Kernel-era painter slots and visual audit answer through finish tools.
	if (
		body.tools?.some(
			(tool: { function: { name: string } }) =>
				tool.function.name === 'submit_image_slots',
		)
	)
		return kernelSse('submit_image_slots', {
			subject: '安静的河岸，远处一点灯火。',
			pose: 'empty',
			camera: 'wide',
			lighting: 'dusk light',
			mood: 'quiet',
		})
	if (
		body.tools?.some(
			(tool: { function: { name: string } }) =>
				tool.function.name === 'submit_visual_audit',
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
			summary: '纸船启程。',
			characters: screening
				? [
						{
							name: 'Ada',
							aliases: [],
							description: '黑发、蓝眼',
							evidence: ['p0001', 'p0002', 'p0003', 'p0004', 'p0005'],
						},
					]
				: [],
			locations: screening
				? []
				: [
						{
							name: '河岸',
							aliases: [],
							description: '安静的河岸',
							evidence: ['p0001'],
						},
					],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	if (isDigestRequest(body))
		return kernelSse('submit_digest', { summary: '纸船继续前行。' })
	if (kernel.tools.includes('submit_disambiguation'))
		return kernelSse('submit_disambiguation', {
			verdict: 'merge',
			canonicalName: 'Ada',
			reason: 'Same entity',
			evidence: [],
		})
	if (kernel.tools.includes('submit_importance_verdicts')) {
		const section = kernel.text.split('Borderline candidates:\n')[1] ?? ''
		const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map((m) => m[1])
		return kernelSse('submit_importance_verdicts', {
			verdicts: ids.map((id) => ({ id, keep: true, reason: 'gate fixture' })),
		})
	}
	if (kernel.tools.includes('submit_entity_card')) {
		const name = /^Entity: (.+) \(/m.exec(kernel.text)?.[1] ?? ''
		if (name === 'Ada')
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: '黑发、蓝眼的少女。',
				evidence: [{ chapterId: 'ch0001', paragraphId: 'p0001' }],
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
		const chapterId =
			/^Appears in chapters:\s*([\w-]+)/m.exec(kernel.text)?.[1] ?? 'ch0001'
		if (name === '河岸')
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: '安静的河岸',
				evidence: [{ chapterId, paragraphId: 'p0001' }],
				relations: [],
			})
		return kernelSse('submit_entity_card', {
			aliases: [],
			description: `${name || 'Entity'}。`,
			evidence: [{ chapterId, paragraphId: 'p0001' }],
			relations: [],
		})
	}
	if (kernel.tools.includes('submit_volume_arcs'))
		return kernelSse('submit_volume_arcs', {
			arcs: [],
			timeline: [],
			foreshadowing: [],
			glossary: [],
		})
	throw new Error(
		`Unexpected m4-gate request; finish tools: ${kernel.tools.join(', ') || '(none)'}`,
	)
}

const root = await mkdtemp(join(homedir(), '.m4-gate-author-'))
try {
	const config = createConfigStore(root, createTestCipher(), true)
	await config.update(configuration)
	await rm(join(target, 'cassette.jsonl'), { force: true })
	const record = createReplayFetch({
		mode: 'record',
		directory: target,
		normalizeIds: true,
		rebindIds: true,
		reuseRecorded: true,
		fetch: synthetic,
		case: 'm4-gate',
		tags: ['synthetic', 'no-provider'],
	})
	const production = createProduction(
		root,
		config,
		{ fetch: record },
		() => {},
		() => {},
	)
	try {
		if (screening) {
			const sourcePath = await writeScreeningEpub(root)
			const imported = await importFileProject({
				sourcePath,
				title: 'epub-screening',
				folder: root,
				references: [],
			})
			assert.equal(imported.status, 'ready')
			await production.remember(imported.workId, imported.projectDir)
			// 视觉想法的插图勾选（向导第 2 步）是创作者在真实流程里的选择：
			// 无头导入写 selectedIllustrations: []，准备的裁切与画风来源都只认
			// 入选插图——这里按向导的真实行为把两张插图都选上（人设图经裁切
			// 进造型候选，彩色图进画风参考判定）。
			// revise 把入选插图复制进 source/references/ 并把 references 列表
			// 写进 import-report——直接改 selectedIllustrations 会漏掉这两条
			// 副作用，准备的综合/画风来源判定请求体随之与 e2e 真实路径不同
			// （磁带键对不上）。布局用后端建议原样，选择集 = 全部插图。
			{
				using project = await Project.open(imported.projectDir)
				const wizard = await readImportWizard(project)
				if (wizard.status !== 'ready') throw new Error('wizard view not ready')
				const result = await reviseTxtProject(
					imported.projectDir,
					wizard.layout,
					(wizard.illustrations ?? []).map(({ id }) => id),
				)
				if (result.status === 'error')
					throw new Error(`revise failed: ${JSON.stringify(result)}`)
			}
			{
				using project = await Project.open(imported.projectDir)
				const series = await project.read(projectFiles.series)
				const file = projectFiles.work(series.volumeIds[0], imported.workId)
				const work = await project.read(file)
				await project.write(file, {
					...work,
					settings: { ...work.settings, autoFinalize: true },
				})
			}
			const session = await production.get(imported.workId)
			// D2 explicit start, same contract as the production units below:
			// opening the session only opens the lazy session, so the screening
			// preparation begins with the explicit start command and runs as
			// service-level background work. 视觉设定工作台（task 06 新流程）：
			// 确认点 1 已废止——开 autoFinalize 让准备自动定稿，保留盒带
			// 原本「一气呵成」的时间线；设置必须在 start 之前写好。
			await session.start()
			// autoFinalize 开：准备在内部定稿画风卡（原作彩色插图为画风参考，
			// source.kind 'illustration'）并自动开工。等准备落定且造型候选批次
			// 出完，断言新工作台形状——EPUB 人设经裁切进入造型候选批次，第一版
			// 第一张即 costume-epub 编辑（来源 epub）。
			for (let spins = 0; ; spins++) {
				const snapshot = session.snapshot()
				const preparation = snapshot.preparation
				if (preparation?.status === 'failed')
					throw new Error(
						`Preparation failed while authoring: ${JSON.stringify(preparation.error)}`,
					)
				if (
					preparation?.status === 'done' &&
					snapshot.visual &&
					!snapshot.visual.groups.some((group) => group.drawing)
				)
					break
				assert.ok(
					spins < 3000,
					`Preparation never settled: ${JSON.stringify(preparation)}`,
				)
				const { promise, resolve } = Promise.withResolvers<void>()
				setTimeout(resolve, 20)
				await promise
			}
			const visual = session.snapshot().visual
			assert.ok(visual, 'Expected the visual workbench snapshot')
			assert.equal(visual.style.sourceKind, 'illustration')
			const characterCard = visual.cards.find(
				(card) => card.kind === 'character',
			)
			assert.ok(characterCard, 'Expected a character card in the workbench')
			const group = visual.groups.find(
				(candidate) => candidate.cardId === characterCard.cardId,
			)
			assert.ok(group, 'Expected the EPUB costume candidate group')
			assert.equal(group.versions[0]?.candidates[0]?.source, 'epub')
			await session.queue.idle()
			assert.notEqual(session.snapshot().phase, 'confirm-visual')
		}
		for (const [title, text] of screening
			? []
			: [
					['纸船', first],
					['山路', other],
				]) {
			const sourcePath = join(root, `${title}.txt`)
			await writeFile(sourcePath, text)
			// 向导参考图：新流程里主视觉不再充当画风参考，系列继承
			// （approvedVisual）只认 confirmed 且带 references 的画风条目——
			// 没有参考图的 TXT 作品永远写不出系列画风，合入的卷会卡在
			// visual-owner 门。创作者在向导里供图：与 e2e 的参考图挑选同一
			// 入口——importFileProject 把图片复制进 source/references/ 并同时
			// 写 references 与 externalReferences（缺了后者，准备阶段画风
			// 参考判定的请求体与 e2e 真实路径不同，磁带键对不上）。
			const referencePath = join(root, `${title}-reference.png`)
			await writeFile(referencePath, await picture(64, 64, false))
			const imported = await importFileProject({
				sourcePath,
				title,
				folder: root,
				encoding: 'utf-8',
				references: [referencePath],
			})
			if (imported.status !== 'ready') throw new Error('Expected ready')
			await production.remember(imported.workId, imported.projectDir)
			// e2e 在向导里打开「自动定稿」开关——开关属于 layout，翻开关使
			// layout 与后端建议不同，开始制作时 import.revise 必跑一次把设置
			// 写进 work.json（IMP-6）。作者侧走同一条 reviseTxtProject 真实
			// 路径：布局取后端建议原样、只翻 autoFinalize——与界面逐字节一致。
			{
				using project = await Project.open(imported.projectDir)
				const wizard = await readImportWizard(project)
				if (wizard.status !== 'ready') throw new Error('wizard view not ready')
				const result = await reviseTxtProject(
					imported.projectDir,
					{ ...wizard.layout, autoFinalize: true },
					(wizard.illustrations ?? [])
						.filter(({ id }) => wizard.selectedIllustrations.includes(id))
						.map(({ id }) => id),
				)
				if (result.status === 'error')
					throw new Error(`revise failed: ${JSON.stringify(result)}`)
			}

			// 视觉设定工作台（task 06 新流程）：确认点 1 已废止，confirmVisual
			// 不存在。开 autoFinalize——视觉属主卷的准备自动定稿画风卡并直接
			// 开工；继承画风的续卷/合卷沿用同一连续时间线。设置必须在 start
			// 之前写好：准备现读作品文件里的 settings。合入的卷在同一工程里
			// 有自己的 work.json，每个作品开工前都要写。
			const autoFinalize = async (workId: string) => {
				using project = await Project.open(imported.projectDir)
				const series = await project.read(projectFiles.series)
				for (const volumeId of series.volumeIds) {
					const volume = await project.read(projectFiles.volume(volumeId))
					if (!volume.workIds.includes(workId)) continue
					const file = projectFiles.work(volumeId, workId)
					const work = await project.read(file)
					await project.write(file, {
						...work,
						settings: { ...work.settings, autoFinalize: true },
					})
					return
				}
				throw new Error(`No volume owns ${workId}`)
			}
			const complete = async (workId: string) => {
				const session = await production.get(workId)
				// D2 显式开始契约：get 只打开惰性会话，准备要显式 start 点燃。
				// 自动定稿的作品不停在 confirm-visual（该相位已随确认点 1 废止）：
				// 准备落定即开工，等相位经 producing 落到 confirm-first；继承
				// 画风的卷同样一路开到 confirm-first。
				await autoFinalize(workId)
				await session.start()
				for (
					let spins = 0;
					session.snapshot().phase !== 'confirm-first' && spins < 6000;
					spins++
				) {
					const preparation = session.snapshot().preparation
					if (preparation?.status === 'failed')
						throw new Error(
							`Preparation failed while authoring: ${JSON.stringify(preparation.error)}`,
						)
					const { promise, resolve } = Promise.withResolvers<void>()
					setTimeout(resolve, 10)
					await promise
				}
				await session.queue.idle()
				assert.equal(
					session.snapshot().phase,
					'confirm-first',
					JSON.stringify(session.snapshot()),
				)
				await session.continue()
				await session.queue.idle()
				assert.equal(
					session.snapshot().phase,
					'done',
					JSON.stringify(session.snapshot()),
				)
			}
			await complete(imported.workId)
			if (title === '纸船') {
				const target = await (
					await import('../../../../packages/creator/src/import/wizard/join')
				).readImportTarget(imported.projectDir)
				const path = join(root, 'joined.md')
				await writeFile(path, joined)
				const appended = await importFileProject({
					sourcePath: path,
					title: '远行',
					folder: root,
					references: [],
					join: { projectDir: imported.projectDir, seriesId: target.seriesId },
				})
				if (appended.status !== 'joined') throw new Error('Expected joined')
				await production.remember(appended.workId, imported.projectDir)
				await complete(appended.workId)
			}
		}
	} finally {
		await production.close()
	}
	console.log(
		'Authored synthetic M4 cassettes for three production units, including normal-model chapter two; no provider calls.',
	)
} finally {
	await rm(root, { recursive: true, force: true })
}
