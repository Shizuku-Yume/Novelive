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
			const session = await production.get(imported.workId)
			// D2 explicit start, same contract as the production units below:
			// opening the session only opens the lazy session, so the screening
			// preparation begins with the explicit start command and runs as
			// service-level background work. 视觉设定工作台（task 06 新流程）：
			// 确认点 1 已废止，autoFinalize 默认关——准备停在草稿卡上烧钱归零，
			// 与创作者在向导里点「开始制作」后的真实时间线一致。
			await session.start()
			// 等准备落定：画风卡与角色卡以草稿注册，造型候选还没画（spec
			// 「画风定稿才画造型候选」——烧钱之前先收创作者意图）。
			for (let spins = 0; ; spins++) {
				const snapshot = session.snapshot()
				const preparation = snapshot.preparation
				if (preparation?.status === 'failed')
					throw new Error(
						`Preparation failed while authoring: ${JSON.stringify(preparation.error)}`,
					)
				if (preparation?.status === 'done') break
				assert.ok(
					spins < 3000,
					`Preparation never settled: ${JSON.stringify(preparation)}`,
				)
				const { promise, resolve } = Promise.withResolvers<void>()
				setTimeout(resolve, 20)
				await promise
			}
			// 手动定稿（e2e 的真实流程）：先定稿画风卡——这一笔触发主视觉绘制
			// 与首批造型候选补画（EPUB 裁入的 costume-epub 与两张批量候选），
			// 命令在两者落定后才返回；候选装齐再定稿 Ada 的角色卡——这次定稿
			// 让放行门首次成立，第一章开工提交。e2e 在开工前还多一轮「用这张」
			// 覆盖：安装只是文件复制，不发模型请求，盒带形状不受影响。
			await session.finalizeCard({ workId: imported.workId, cardId: 'style' })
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
			await session.finalizeCard({
				workId: imported.workId,
				cardId: characterCard.cardId,
			})
			// 与 TXT 单元同一约定：盒带行按请求内容配键，没消费的行在严格
			// 重放里无害——e2e 只跑到第一章开工，这里一路做完到 done，
			// 一条盒带同时服务两侧。
			for (
				let spins = 0;
				session.snapshot().phase !== 'confirm-first' && spins < 6000;
				spins++
			) {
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
			const imported = await importFileProject({
				sourcePath,
				title,
				folder: root,
				encoding: 'utf-8',
			})
			if (imported.status !== 'ready') throw new Error('Expected ready')
			await production.remember(imported.workId, imported.projectDir)
			// TXT 导入不带参考图（e2e 的创作者也没在视觉想法里上传）：画风
			// 条目以纯文字兜底定稿、references 留空——继承只认 confirmed
			// 状态本身（approvedVisual，GAP-2 修复后不再要求参考图），合入
			// 的卷照常放行。主视觉与章节插画的出图请求因此没有参考图输入
			// （images/generations 而非 edits）——这正是 e2e 真实流程发射
			// 的请求形状，盒带必须按它录。

			// 视觉设定工作台（task 06 新流程）：确认点 1 已废止，confirmVisual
			// 不存在。autoFinalize 默认关——属主卷的准备停在草稿卡上，与创作者
			// 在向导里点「开始制作」后的真实时间线一致：e2e 里创作者进工作台
			// 手动定稿画风卡，这一笔触发主视觉绘制（画风条目此刻已 confirmed，
			// 与自动定稿的准备内出图内容不同——盒带必须按手动流程录）。继承
			// 画风的合入卷在准备内部自动定稿（prepareVisual 的 inherited 分支
			// 不看 autoFinalize），无需手动定稿。
			const complete = async (workId: string) => {
				const session = await production.get(workId)
				// D2 显式开始契约：get 只打开惰性会话，准备要显式 start 点燃。
				await session.start()
				// 等准备落定（手动模式：卡停草稿、烧钱归零、章节行未提交）再
				// 决定要不要手动定稿——继承画风的卷在准备里已自动定稿并开工，
				// 它的画风卡根本没注册（finalizeCard 幂等短路，多调无害但会
				// 说谎），只有草稿卡存在时才走创作者的手动定稿。
				for (let spins = 0; ; spins++) {
					const snapshot = session.snapshot()
					const preparation = snapshot.preparation
					if (preparation?.status === 'failed')
						throw new Error(
							`Preparation failed while authoring: ${JSON.stringify(preparation.error)}`,
						)
					if (preparation?.status === 'done') break
					assert.ok(
						spins < 6000,
						`Preparation never settled: ${JSON.stringify(preparation)}`,
					)
					const { promise, resolve } = Promise.withResolvers<void>()
					setTimeout(resolve, 10)
					await promise
				}
				if (
					session
						.snapshot()
						.visual?.cards.some(
							(card) => card.cardId === 'style' && card.status === 'draft',
						)
				)
					await session.finalizeCard({ workId, cardId: 'style' })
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
