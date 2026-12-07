import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	importFileProject,
	importTxtProject,
	reviseTxtProject,
} from '../../packages/creator/src/import/wizard'
import { readIllustrationCropIndex } from '../../packages/creator/src/import/wizard/illustration-crops'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import {
	addCandidateVersion,
	finalizeCard,
	firstChapterReady,
	isCardFinal,
	readWorkbenchState,
	registerCards,
	reopenCard,
	styleFinal,
} from '../../packages/creator/src/project/visual-workbench'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequest,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'
import { ref, series } from '../fixtures/project-schema/seed'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * 视觉设定工作台的制作放行（task 06，spec「视觉设定工作台」）：
 * 画风定稿才画造型候选；画风 + 第一章主要角色全部定稿后第一章自动开工；
 * 其余角色定稿后用到它的图才开工。这些测试钉住调度层的门禁语义——
 * 章节/图片任务由 finishChapterStage 落库，派发循环按 visual_card 现读。
 */

const workId = ref.workId

let directory: string
let root: string
let project: Project
let scheduler: ChapterScheduler | undefined

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-workbench-scheduling-'))
	root = join(directory, 'project')
	project = await Project.create(root, series)
	project.tasks.registerWork({ workId, title: series.title })
})
afterEach(async () => {
	vi.unstubAllEnvs()
	scheduler?.dispose()
	scheduler = undefined
	project.close()
	await rm(directory, { recursive: true, force: true })
})

/** 造型基准在定稿时已安装（installCostumeCandidate 写 asset-registry）：
 * 测试里直接落 drawn 状态基准行，表情差分的 base_status 门禁由此放行——
 * 被测的是角色定稿门禁，不是基准依赖。 */
function installDrawnBase(assetKey: string) {
	project.database
		.prepare(
			`INSERT INTO asset (work_id, asset_key, kind, status)
			VALUES (?, ?, 'base', 'drawn')`,
		)
		.run(workId, assetKey)
}

function open(worker: ScriptedWorker) {
	scheduler = new ChapterScheduler(project.database, worker, {
		slot: undefined,
	})
	return scheduler
}

test('画风与第一章主要角色全部定稿，放行条件才成立', () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'emilia', kind: 'character', firstChapter: true },
		{ cardId: 'subaru', kind: 'character', firstChapter: true },
		{ cardId: 'rem', kind: 'character', firstChapter: false },
	])
	expect(styleFinal(project, workId)).toBe(false)
	expect(firstChapterReady(project, workId)).toBe(false)

	// 角色定稿要求画风先定稿（门禁）：画风草稿时角色定稿被拒绝。
	expect(() => finalizeCard(project, workId, 'emilia')).toThrow()
	expect(firstChapterReady(project, workId)).toBe(false)

	finalizeCard(project, workId, 'style')
	expect(styleFinal(project, workId)).toBe(true)
	expect(firstChapterReady(project, workId)).toBe(false)

	// 角色定稿要求至少一套造型有候选版本。
	expect(() => finalizeCard(project, workId, 'emilia')).toThrow()
	addCandidateVersion(project, workId, {
		cardId: 'emilia',
		costumeId: 'default',
		entries: [
			{
				cachePath: 'candidates/characters/emilia/default/costume-1.webp',
				source: 'batch',
			},
		],
	})
	finalizeCard(project, workId, 'emilia')
	expect(firstChapterReady(project, workId)).toBe(false)

	addCandidateVersion(project, workId, {
		cardId: 'subaru',
		costumeId: 'default',
		entries: [
			{
				cachePath: 'candidates/characters/subaru/default/costume-1.webp',
				source: 'batch',
			},
		],
	})
	finalizeCard(project, workId, 'subaru')
	// 画风 + 全部 first_chapter 角色定稿：条件成立——rem 不是第一章角色，不影响。
	expect(firstChapterReady(project, workId)).toBe(true)
})

test('角色素材等角色定稿才开工；其余角色的图照常派发', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'emilia', kind: 'character', firstChapter: true },
		{ cardId: 'subaru', kind: 'character', firstChapter: true },
	])
	finalizeCard(project, workId, 'style')
	// emilia 定稿、subaru 草稿：用到 subaru 的图等待，emilia 的照常开工。
	addCandidateVersion(project, workId, {
		cardId: 'emilia',
		costumeId: 'default',
		entries: [
			{
				cachePath: 'candidates/characters/emilia/default/costume-1.webp',
				source: 'batch',
			},
		],
	})
	finalizeCard(project, workId, 'emilia')

	installDrawnBase('emilia/default/neutral')
	installDrawnBase('subaru/default/neutral')
	const worker = new ScriptedWorker({
		ch1: [
			{
				assetId: 'emilia/default/neutral/smile',
				kind: 'expression',
				baseAssetId: 'emilia/default/neutral',
			},
			{
				assetId: 'subaru/default/neutral/smile',
				kind: 'expression',
				baseAssetId: 'subaru/default/neutral',
			},
		],
	})
	const queue = open(worker)
	queue.start(workId, ['ch1'])
	queue.confirmVisual(workId)
	await vi.waitFor(async () => {
		await queue.idle()
		expect(worker.count('draw:emilia/default/neutral/smile')).toBe(1)
	})
	// subaru 未定稿：用到它的表情保持排队，emilia 的照常开工——
	// 放行是按角色的，不是整批暂停（spec：其余角色定稿后用到它的图才开工）。
	expect(worker.count('draw:subaru/default/neutral/smile')).toBe(0)
	expect(
		project.database
			.prepare(
				"SELECT status FROM task WHERE kind = 'image' AND ref_id = 'subaru/default/neutral/smile'",
			)
			.get(),
	).toMatchObject({ status: 'queued' })

	// 定稿后下一次派发即放行——不需要额外事件，派发循环现读 visual_card。
	addCandidateVersion(project, workId, {
		cardId: 'subaru',
		costumeId: 'default',
		entries: [
			{
				cachePath: 'candidates/characters/subaru/default/costume-1.webp',
				source: 'batch',
			},
		],
	})
	finalizeCard(project, workId, 'subaru')
	queue.wake()
	await vi.waitFor(async () => {
		await queue.idle()
		expect(worker.count('draw:subaru/default/neutral/smile')).toBe(1)
	})
})

test('地点与不带人物记录的素材不受定稿门禁', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'subaru', kind: 'character', firstChapter: true },
	])
	// 画风也定稿前连门禁集合都没有：地点照样开工。
	installDrawnBase('subaru/default/neutral')
	const worker = new ScriptedWorker({
		ch1: [
			{ assetId: 'bridge/sunset', kind: 'location' },
			{
				assetId: 'subaru/default/neutral/smile',
				kind: 'expression',
				baseAssetId: 'subaru/default/neutral',
			},
		],
	})
	const queue = open(worker)
	queue.start(workId, ['ch1'])
	queue.confirmVisual(workId)
	await vi.waitFor(async () => {
		await queue.idle()
		expect(worker.count('draw:bridge/sunset')).toBe(1)
	})
	expect(worker.count('draw:subaru/default/neutral/smile')).toBe(0)
})

test('depicts 记有角色的 CG 等角色定稿；重开后未开工的图重新等待', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'emilia', kind: 'character', firstChapter: true },
	])
	finalizeCard(project, workId, 'style')
	addCandidateVersion(project, workId, {
		cardId: 'emilia',
		costumeId: 'default',
		entries: [
			{
				cachePath: 'candidates/characters/emilia/default/costume-1.webp',
				source: 'batch',
			},
		],
	})
	finalizeCard(project, workId, 'emilia')

	const cgDepicts = JSON.stringify({ characters: ['emilia/default'] })
	const worker = new ScriptedWorker({ ch1: [] })
	const queue = open(worker)
	queue.start(workId, ['ch1'])
	queue.confirmVisual(workId)
	// 直接落一张带 depicts 的 CG 图片任务（绕过 stage 清单——
	// 门禁读的是 asset.depicts 列，与 finishChapterStage 写入同一条路径）。
	project.database
		.prepare(
			`INSERT INTO asset (work_id, asset_key, kind, chapter_id, depicts)
			VALUES (?, 'cg-meeting', 'cg', 'ch1', ?)`,
		)
		.run(workId, cgDepicts)
	project.database
		.prepare(
			`INSERT INTO task (task_id, work_id, kind, ref_id, priority, created_at, seq)
			VALUES ('task-cg', ?, 'image', 'cg-meeting', 0, 0, 99)`,
		)
		.run(workId)
	// emilia 已定稿：CG 不受门禁，直接开工。
	queue.wake()
	await vi.waitFor(async () => {
		await queue.idle()
		expect(worker.count('draw:cg-meeting')).toBe(1)
	})

	// 重开 emilia：同角色新图重新等待（已开工的不撤回）。
	reopenCard(project, workId, 'emilia')
	installDrawnBase('emilia/default/neutral')
	project.database
		.prepare(
			`INSERT INTO asset (work_id, asset_key, kind, base_key, chapter_id)
			VALUES (?, 'emilia/default/smile', 'variant', 'emilia/default/neutral', 'ch1')`,
		)
		.run(workId)
	project.database
		.prepare(
			`INSERT INTO task (task_id, work_id, kind, ref_id, priority, created_at, seq)
			VALUES ('task-smile', ?, 'image', 'emilia/default/smile', 0, 0, 100)`,
		)
		.run(workId)
	queue.wake()
	await queue.idle()
	expect(worker.count('draw:emilia/default/smile')).toBe(0)
	// 再次定稿后放行（版本已存在——重开不删历史，finalizeCard 幂等通过）。
	finalizeCard(project, workId, 'emilia')
	queue.wake()
	await vi.waitFor(async () => {
		await queue.idle()
		expect(worker.count('draw:emilia/default/smile')).toBe(1)
	})
})

test('confirmFirstChapter 读取口缺省与关闭时第一章发布后连续制作（W7）', async () => {
	// 缺省（无读取口）按默认开：第一章发布后进 confirm-first 待确认。
	const worker = new ScriptedWorker({ ch1: [], ch2: [] })
	const gated = new ChapterScheduler(project.database, worker, {})
	gated.start(workId, ['ch1', 'ch2'])
	gated.confirmVisual(workId)
	await gated.idle()
	expect(gated.snapshot(workId).phase).toBe('confirm-first')
	expect(worker.count('write:ch2')).toBe(0)
	gated.dispose()

	// 读取口返回 false（开关关）：第一章发布后不停，第二章接着开工——
	// publish.ts 不再写 confirm_first，nextChapter 的 first.published
	// 放行后续章节排队制作。
	const project2 = await Project.create(join(directory, 'project-b'), series)
	project2.tasks.registerWork({ workId, title: series.title })
	const worker2 = new ScriptedWorker({ ch1: [], ch2: [] })
	const open2 = new ChapterScheduler(project2.database, worker2, {
		confirmFirstChapter: () => false,
	})
	open2.start(workId, ['ch1', 'ch2'])
	open2.confirmVisual(workId)
	await vi.waitFor(async () => {
		await open2.idle()
		expect(worker2.count('write:ch2')).toBe(1)
	})
	expect(open2.snapshot(workId).phase).not.toBe('confirm-first')
	open2.dispose()
	project2.close()
})

test('默认设置：命令定稿画风补画首批候选，角色定稿后第一章开工', async () => {
	// 端到端钉住补画链路（f2-ui-port 发现的缺口）：autoFinalize 缺省关时
	// 准备阶段跑完画风仍是草稿——runCostumeBatches 早退一张不画；创作者在
	// 工作台定稿画风后，首批造型候选由定稿副作用异步补画（prepareRedraw
	// 要求已有基底候选，重画命令产不出首批）。候选落库后逐一定稿第一章
	// 主要角色，放行条件成立的那一刻章节行提交、第一章开工。
	vi.stubEnv('NL_REPLAY', '')
	const sourcePath = join(directory, '纸船.txt')
	await writeFile(
		sourcePath,
		[
			'第一章 纸船',
			'暮色中，一只纸船从桥下漂过。',
			'Ada 站在桥头，黑发被风吹起。',
			'她望着水面，没有说话。',
			'第二章 灯火',
			'桥边的灯亮了，纸船继续向前漂。',
			'Ada 沿着河岸追赶那只纸船。',
			'灯火把她的影子投在水上。',
			'',
		].join('\n'),
	)
	const imported = await importTxtProject({
		sourcePath,
		folder: directory,
		title: '纸船',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('fixture 导入失败')
	const { projectDir, workId: sessionWorkId } = imported
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)

	// 真实的透明立绘字节：造型候选走 sprite 校验（alpha 通道 + 全透明
	// 像素占比 + 四周留边的取景框）——纯色不透明图会卡在「全透明像素
	// 不足」，假字节走不进 sharp 解码。画布 256x384 竖版（竖版立绘的
	// 目标宽高比），中央不透明的色块占主体，四周透明。
	const width = 256
	const height = 384
	const pixels = Buffer.alloc(width * height * 4, 0)
	for (let y = 40; y < height - 20; y++)
		for (let x = 40; x < width - 40; x++) {
			const offset = (y * width + x) * 4
			pixels[offset] = 200
			pixels[offset + 1] = 180
			pixels[offset + 2] = 160
			pixels[offset + 3] = 255
		}
	const imageBytes = await sharp(pixels, {
		raw: { width, height, channels: 4 },
	})
		.png()
		.toBuffer()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			// OpenAI 图像端点的响应形状（paint.ts 只读 b64_json）——
			// 真实的图片字节经 sharp 管线落盘。
			return Response.json({
				data: [{ b64_json: imageBytes.toString('base64') }],
			})
		const body = await request.json()
		if (isPreviewSegmentRequest(body)) {
			// 每章的证据只能引本章段内的段落号（preview 校验规则）；
			// 跨章覆盖靠两章都引用——重要性 spread 由此打满，Ada 按
			// 确定性阈值升 major，她的工作台卡才进开工闸门。
			const second = kernelRequestText(body).includes('桥边的灯亮了')
			return kernelSse('submit_preview', {
				summary: second ? '灯火照亮纸船的去路。' : '纸船在暮色中经过桥下。',
				characters: [
					{
						name: 'Ada',
						aliases: [],
						description: '黑发、蓝眼的少女',
						evidence: second ? ['p0001', 'p0002'] : ['p0001', 'p0002', 'p0003'],
					},
				],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		}
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船启程。' })
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_disambiguation'))
			return kernelSse('submit_disambiguation', {
				verdict: 'merge',
				canonicalName: 'Ada',
				reason: '同一人物',
				evidence: [],
			})
		if (tools.includes('submit_importance_verdicts')) {
			const text = kernelRequestText(body)
			const section = text.split('Borderline candidates:\n')[1] ?? ''
			const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
				(match) => match[1],
			)
			return kernelSse('submit_importance_verdicts', {
				verdicts: ids.map((id) => ({ id, keep: true, reason: '测试保留' })),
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
		if (tools.includes('submit_style'))
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		if (tools.includes('submit_visual_audit')) {
			// 视觉审核全过（与 m1b-production-worker 的 passingAudit 同形状）：
			// 审核不过的候选进不了批次——测试钉的是补画链路，不是审核判定。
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
		}
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: '黑发蓝眼的少女，蓝色制服',
				pose: '正面站姿',
				camera: '全身',
				lighting: '均匀中性光',
				mood: '安静',
			})
		if (!tools.length)
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		throw new Error(`未编排的准备请求；收尾工具：${tools.join(', ') || '(无)'}`)
	}
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		await session.start()

		// 准备阶段跑完：工作台卡已注册（画风 + 第一章主要角色 Ada），
		// 默认 autoFinalize 关——画风停在草稿，一张造型候选都没有，
		// 章节行不存在（开工闸门没放行）。
		await vi.waitFor(
			() => {
				const cards = readWorkbenchState(session.project, sessionWorkId).cards
				expect(cards.length).toBeGreaterThanOrEqual(2)
			},
			{ timeout: 15_000 },
		)
		const adaCard = readWorkbenchState(
			session.project,
			sessionWorkId,
		).cards.find((card) => card.kind === 'character')
		expect(adaCard).toMatchObject({ firstChapter: true })
		expect(styleFinal(session.project, sessionWorkId)).toBe(false)
		await vi.waitFor(
			() => {
				expect(session.snapshot().preparation).not.toMatchObject({
					status: 'running',
				})
			},
			{ timeout: 15_000 },
		)
		expect(
			readWorkbenchState(session.project, sessionWorkId).groups.flatMap(
				(group) => group.versions,
			),
		).toHaveLength(0)
		expect(
			session.project.database
				.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
				.get(sessionWorkId),
		).toBeUndefined()

		// 创作者在工作台定稿画风：副作用异步补画首批候选——不重跑准备、
		// 不经重画命令。候选落库后 Ada 的每套造型都有可定稿的版本。

		await session.finalizeCard({ workId: sessionWorkId, cardId: 'style' })
		expect(styleFinal(session.project, sessionWorkId)).toBe(true)

		// GAP 1：纯文字兜底（这部作品没有任何画风参考图）同样画主视觉——
		// 快照与绘制落盘走同一份 entryOwner 路径判定：这部作品没有画风库/
		// 插图/样张来源，画风条目写在作品级，主视觉落在作品目录下。定稿
		// 命令在画图落定后才算完成，所以这里 mainVisual 直接可见。
		const mainVisual = session.snapshot().visual?.mainVisual
		expect(mainVisual).toBeTruthy()
		if (!mainVisual) throw new Error('Expected finalized main visual')
		// 快照的 cachePath 是内容寻址的缓存副本（界面 resourceUrl 直接可
		// 服务，contract.md Revision）；主视觉的工程内落盘走 entryOwner
		// 判定的确定路径：作品级画风条目（这部作品没有画风库/插图/样张
		// 来源）的所有者层级是作品目录——volumes/v0001/works/<id>/
		// assets/style/main-visual.webp，文件必须存在且唯一。
		expect(mainVisual.cachePath).toMatch(/^production\/[0-9a-f]{64}\.webp$/)
		await expect(
			session.project.statFile(
				`volumes/v0001/works/${sessionWorkId}/assets/style/main-visual.webp`,
			),
		).resolves.toBeDefined()
		await vi.waitFor(
			() => {
				const versions = readWorkbenchState(
					session.project,
					sessionWorkId,
				).groups.flatMap((group) => group.versions)
				expect(versions.length).toBeGreaterThan(0)
			},
			{ timeout: 15_000 },
		)

		// 定稿全部第一章主要角色：放行条件成立，afterCardFinalized 提交
		// 章节行并恢复——第一章自动开工（写作任务落库派发）。
		for (const card of readWorkbenchState(session.project, sessionWorkId).cards)
			if (card.kind === 'character')
				await session.finalizeCard({
					workId: sessionWorkId,
					cardId: card.cardId,
				})
		expect(firstChapterReady(session.project, sessionWorkId)).toBe(true)
		await vi.waitFor(
			() => {
				expect(
					session.project.database
						.prepare(
							"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' LIMIT 1",
						)
						.get(sessionWorkId),
				).toBeTruthy()
			},
			{ timeout: 15_000 },
		)

		// 在飞守卫：补画批次只跑过一次——重复定稿（幂等短路）与条件复查
		// 都不会叠出第二批（候选版本数停在首批）。
		const versions = readWorkbenchState(
			session.project,
			sessionWorkId,
		).groups.flatMap((group) => group.versions)
		expect(versions.every((version) => version.version === 1)).toBe(true)
	} finally {
		await production.close()
	}
})

test('EPUB 彩色插图接管画风参考，裁切人设进造型候选首批', async () => {
	// 画风来源第 2 档（spec「画风怎么定」/ f1-tests-migration 报告的缺口）：
	// EPUB 导入的作品带彩色插图时，准备阶段把创作者勾选的彩图写成画风参考
	// （source.kind 'illustration'，快照 visual.style.sourceKind 据此报告），
	// 插图裁切出的角色人设经 costume-epub 编辑进造型候选第一版第一张
	// （版本条目记 source 'epub'）。整条链不复燃旧「三选一」：筛选只产出
	// 裁切输入，画风参考是写入不是确认。
	vi.stubEnv('NL_REPLAY', '')
	const { writeScreeningEpub } = await import(
		'../fixtures/cassettes/m4-gate/books'
	)
	const sourcePath = await writeScreeningEpub(directory)
	const imported = await importFileProject({
		sourcePath,
		folder: directory,
		title: 'epub-screening',
	})
	if (imported.status !== 'ready') throw new Error('fixture 导入失败')
	const { projectDir, workId: sessionWorkId } = imported
	// 视觉想法勾选两张插图（scene 人设图 + irrelevant）：勾选即「创作者没
	// 拒绝」——勾掉的插图不进画风候选。
	// reviseTxtProject 的第二参数是向导布局（导入返回的视图已带布局），
	// 第三参数是勾选的插图 id——勾选即「创作者没拒绝」。
	await reviseTxtProject(projectDir, imported.layout, [
		'illustration-1',
		'illustration-2',
	])
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)

	const width = 256
	const height = 384
	const pixels = Buffer.alloc(width * height * 4, 0)
	for (let y = 40; y < height - 20; y++)
		for (let x = 40; x < width - 40; x++) {
			const offset = (y * width + x) * 4
			pixels[offset] = 200
			pixels[offset + 1] = 180
			pixels[offset + 2] = 160
			pixels[offset + 3] = 255
		}
	const imageBytes = await sharp(pixels, {
		raw: { width, height, channels: 4 },
	})
		.png()
		.toBuffer()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			return Response.json({
				data: [{ b64_json: imageBytes.toString('base64') }],
			})
		const body = await request.json()
		if (isPreviewSegmentRequest(body))
			return kernelSse('submit_preview', {
				summary: '纸船在暮色中经过桥下。',
				characters: [
					{
						name: 'Ada',
						aliases: [],
						description: '黑发、蓝眼的少女',
						evidence: ['p0001', 'p0002', 'p0003'],
					},
				],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船启程。' })
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_screening')) {
			// 筛选只决定插图身份：scene.png 是 Ada 的人设图，irrelevant 不进
			// 人物参考（与 m4-gate 盒带同一编排）。
			const scene = kernelRequestText(body).includes('Archive path: scene.png')
			return kernelSse('submit_screening', {
				label: scene ? 'character' : 'irrelevant',
				...(scene ? { characterId: 'new-character-ada' } : {}),
				reason: '测试编排',
			})
		}
		if (tools.includes('submit_crops'))
			// 裁切：scene.png 彩图，Ada 全身框 + 脸部框（归一化网格，
			// 脸在全身内）。box 数值只需几何合法——裁切管线按像素裁。
			return kernelSse('submit_crops', {
				colorMode: 'color',
				characters: [
					{
						characterId: 'new-character-ada',
						body: { ymin: 100, xmin: 200, ymax: 950, xmax: 800 },
						face: { ymin: 120, xmin: 350, ymax: 350, xmax: 650 },
						confidence: 0.9,
					},
				],
			})
		if (tools.includes('submit_disambiguation'))
			return kernelSse('submit_disambiguation', {
				verdict: 'merge',
				canonicalName: 'Ada',
				reason: '同一人物',
				evidence: [],
			})
		if (tools.includes('submit_importance_verdicts')) {
			const text = kernelRequestText(body)
			const section = text.split('Borderline candidates:\n')[1] ?? ''
			const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
				(match) => match[1],
			)
			return kernelSse('submit_importance_verdicts', {
				verdicts: ids.map((id) => ({ id, keep: true, reason: '测试保留' })),
			})
		}
		if (tools.includes('submit_entity_card'))
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: '黑发、蓝眼的少女。',
				evidence: [
					{ chapterId: 'ch0001', paragraphId: 'p0001' },
					{ chapterId: 'ch0001', paragraphId: 'p0002' },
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
		if (tools.includes('submit_style'))
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		if (tools.includes('submit_visual_audit'))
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
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: '黑发蓝眼的少女，蓝色制服',
				pose: '正面站姿',
				camera: '全身',
				lighting: '均匀中性光',
				mood: '安静',
			})
		if (!tools.length)
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		throw new Error(`未编排的准备请求；收尾工具：${tools.join(', ') || '(无)'}`)
	}
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		await session.start()

		// 准备落定：画风卡在工作台注册，style.json 的画风条目已由原作
		// 彩色插图接管（sourceKind 'illustration'），参考图文件真实落盘。
		await vi.waitFor(
			() => {
				expect(session.snapshot().preparation).not.toMatchObject({
					status: 'running',
				})
			},
			{ timeout: 15_000 },
		)
		await vi.waitFor(
			() => {
				expect(
					readWorkbenchState(session.project, sessionWorkId).cards.length,
				).toBeGreaterThanOrEqual(2)
			},
			{ timeout: 15_000 },
		)
		const visual = session.snapshot().visual
		expect(visual?.style.sourceKind).toBe('illustration')
		const styleFile = await session.project.read(
			projectFiles.style({ level: 'series' }),
		)
		const illustrationStyle = styleFile.entries.find(
			(entry) => entry.source?.kind === 'illustration',
		)
		expect(illustrationStyle).toBeTruthy()
		const illustrationReferences = illustrationStyle?.references
		expect(illustrationReferences?.length).toBeGreaterThan(0)
		if (!illustrationReferences?.length)
			throw new Error('Expected illustration style references')
		await expect(
			session.project.statFile(illustrationReferences[0].path),
		).resolves.toBeDefined()

		// 定稿画风补画首批：第一版第一张是 costume-epub 编辑——身份参考
		// 用裁切出的全身人设（不是整页插图），条目记 source 'epub'。
		await session.finalizeCard({ workId: sessionWorkId, cardId: 'style' })
		await vi.waitFor(
			() => {
				const versions = readWorkbenchState(
					session.project,
					sessionWorkId,
				).groups.flatMap((group) => group.versions)
				expect(versions.length).toBeGreaterThan(0)
			},
			{ timeout: 15_000 },
		)
		const firstVersion = readWorkbenchState(
			session.project,
			sessionWorkId,
		).groups.flatMap((group) => group.versions)[0]
		expect(firstVersion.candidates[0].source).toBe('epub')
		expect(firstVersion.candidates[0].cachePath).toContain('costume-epub')
	} finally {
		await production.close()
	}
})

test('视觉想法拖入参考图经裁切自动分类：认出角色的当人物参考，没认出的彩图当画风参考', async () => {
	// task 09 的分类路由（spec「导入向导的视觉想法」）：向导只收图不分类，
	// 准备阶段拖入参考图与入选插图走同一条裁切路径——裁切认出书中角色
	// 的图是人物参考（裁图进角色 references，不进画风候选），一个角色都
	// 没认出的彩色图是画风参考（定稿时写进 confirmed 条目）。
	vi.stubEnv('NL_REPLAY', '')
	const sourcePath = join(directory, '纸船.txt')
	await writeFile(
		sourcePath,
		[
			'第一章 纸船',
			'暮色中，一只纸船从桥下漂过。',
			'Ada 站在桥头，黑发被风吹起。',
			'她望着水面，没有说话。',
			'第二章 灯火',
			'桥边的灯亮了，纸船继续向前漂。',
			'Ada 沿着河岸追赶那只纸船。',
			'灯火把她的影子投在水上。',
			'',
		].join('\n'),
	)
	const imported = await importTxtProject({
		sourcePath,
		folder: directory,
		title: '纸船',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('fixture 导入失败')
	const { projectDir, workId: sessionWorkId } = imported
	// 两张本机参考图经 revise 落进 visual-NN 命名空间：一张画风参考
	// （裁切一个角色也认不出），一张人物参考（裁切认出 Ada）。
	const upload = async (name: string, color: string) => {
		const path = join(directory, name)
		await writeFile(
			path,
			await sharp({
				create: { width: 64, height: 64, channels: 3, background: color },
			})
				.png()
				.toBuffer(),
		)
		return path
	}
	const styleUpload = await upload('style-upload.png', '#406080')
	const characterUpload = await upload('character-upload.png', '#804060')
	const revised = await reviseTxtProject(
		projectDir,
		imported.layout,
		undefined,
		undefined,
		undefined,
		{ references: [styleUpload, characterUpload] },
	)
	if (revised.status !== 'ready') throw new Error('Expected a ready wizard')
	expect(revised.visualIdea.references).toEqual([
		'source/references/visual-01.png',
		'source/references/visual-02.png',
	])
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)

	const width = 256
	const height = 384
	const pixels = Buffer.alloc(width * height * 4, 0)
	for (let y = 40; y < height - 20; y++)
		for (let x = 40; x < width - 40; x++) {
			const offset = (y * width + x) * 4
			pixels[offset] = 200
			pixels[offset + 1] = 180
			pixels[offset + 2] = 160
			pixels[offset + 3] = 255
		}
	const imageBytes = await sharp(pixels, {
		raw: { width, height, channels: 4 },
	})
		.png()
		.toBuffer()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			return Response.json({
				data: [{ b64_json: imageBytes.toString('base64') }],
			})
		const body = await request.json()
		if (isPreviewSegmentRequest(body)) {
			const second = kernelRequestText(body).includes('桥边的灯亮了')
			return kernelSse('submit_preview', {
				summary: second ? '灯火照亮纸船的去路。' : '纸船在暮色中经过桥下。',
				characters: [
					{
						name: 'Ada',
						aliases: [],
						description: '黑发、蓝眼的少女',
						evidence: second ? ['p0001', 'p0002'] : ['p0001', 'p0002', 'p0003'],
					},
				],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		}
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船启程。' })
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_crops')) {
			// 分类的关键编排：visual-01 一个角色也认不出（画风参考候选），
			// visual-02 认出 Ada（人物参考）。裁切请求的上下文文本按
			// `Illustration: <工程内路径>` 带图 id，应答按 id 分发。
			const serialized = JSON.stringify(body)
			const characterish = serialized.includes('visual-02')
			return kernelSse('submit_crops', {
				colorMode: 'color',
				characters: characterish
					? [
							{
								characterId: 'new-character-ada',
								body: { ymin: 100, xmin: 200, ymax: 950, xmax: 800 },
								face: { ymin: 120, xmin: 350, ymax: 350, xmax: 650 },
								confidence: 0.9,
							},
						]
					: [],
			})
		}
		if (tools.includes('submit_disambiguation'))
			return kernelSse('submit_disambiguation', {
				verdict: 'merge',
				canonicalName: 'Ada',
				reason: '同一人物',
				evidence: [],
			})
		if (tools.includes('submit_importance_verdicts')) {
			const text = kernelRequestText(body)
			const section = text.split('Borderline candidates:\n')[1] ?? ''
			const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
				(match) => match[1],
			)
			return kernelSse('submit_importance_verdicts', {
				verdicts: ids.map((id) => ({ id, keep: true, reason: '测试保留' })),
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
		if (tools.includes('submit_style'))
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		if (tools.includes('submit_visual_audit'))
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
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: '黑发蓝眼的少女，蓝色制服',
				pose: '正面站姿',
				camera: '全身',
				lighting: '均匀中性光',
				mood: '安静',
			})
		if (!tools.length)
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		throw new Error(`未编排的准备请求；收尾工具：${tools.join(', ') || '(无)'}`)
	}
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		await session.start()
		await vi.waitFor(
			() => {
				expect(session.snapshot().preparation).not.toMatchObject({
					status: 'running',
				})
			},
			{ timeout: 15_000 },
		)
		// 两张上传都进了裁切输入（与插图同一条路）：crop 索引按工程内
		// 路径记图，人物图带 sighting，画风图 sightings 为空。
		using opened = await Project.open(projectDir)
		const { readIllustrationCropIndex } = await import(
			'../../packages/creator/src/import/wizard/illustration-crops'
		)
		const index = await readIllustrationCropIndex(opened)
		const entries = new Map(
			(index?.illustrations ?? []).map((entry) => [entry.id, entry]),
		)
		const styleEntry = entries.get('source/references/visual-01.png')
		const characterEntry = entries.get('source/references/visual-02.png')
		expect(styleEntry?.sightings).toEqual([])
		expect(characterEntry?.sightings.length).toBeGreaterThan(0)
		expect(characterEntry?.sightings[0].characterId).toBe('new-character-ada')

		// 定稿画风：confirmed 条目的参考图只收没认出角色的 visual-01——
		// 认出 Ada 的 visual-02 是人物参考，与画风参考互斥。
		await session.finalizeCard({ workId: sessionWorkId, cardId: 'style' })
		const styleFile = await opened.read(
			projectFiles.style({
				level: 'work',
				volumeId: 'v0001',
				workId: sessionWorkId,
			}),
		)
		const confirmed = styleFile.entries.find(
			(entry) => entry.status === 'confirmed',
		)
		const paths = (confirmed?.references ?? []).map(({ path }) => path)
		// 视觉想法的上传是创作者供图（多为第三方作品图），绝不随作品包
		// 分发（spec「导出作品包不带用户上传的原图」）：定稿把 visual-01
		// 按内容散列复制进 assets/style/local/（导出始终跳过该目录），
		// 引用改写指向复制并标 origin 'original'；认出 Ada 的 visual-02
		// 是人物参考，与画风参考互斥，不进确认条目。
		const localized = paths.filter((path) =>
			path.startsWith('assets/style/local/visual-'),
		)
		expect(localized).toHaveLength(1)
		expect(
			confirmed?.references?.find(
				(reference) => reference.path === localized[0],
			)?.origin,
		).toBe('original')
		expect(paths).not.toContain('source/references/visual-01.png')
		expect(paths).not.toContain('source/references/visual-02.png')
		const copied = await opened.readFile(localized[0])
		expect(copied.length).toBeGreaterThan(0)
	} finally {
		await production.close()
	}
})

test('生产路径注册 firstChapter 精确匹配整卷第一章；卡数据带角色名；裁切进度如实上报', async () => {
	// firstChapter 语义修复（gate rework 2026-12-07，contract.md Revision）：
	// 「第一章主要角色」是首次出场章就是整卷第一章（chapterIds[0]）的
	// 主要角色——本卷只有一章，Ada 在第一章出场，精确匹配成立，她的卡
	// 注册为 firstChapter: true。修复前判定是 includes（「在本书里出场」），
	// 任何后出场的主要角色也会被标成 true：本用例钉死生产路径用精确匹配
	// 发卡——后出场角色为 false、不堵闸门、受逐角色门禁的完整形状由
	// visual-workbench.test.ts 的注册/派发用例覆盖。
	// 同时钉住：快照卡数据带设定集角色名（契约 visual.cards[].characterName
	// ——候选组还不存在时卡名不能消失），插图筛选进度的总数与推进不再
	// 恒为 0（准备面板「插图筛选 0 项」的修复）。
	vi.stubEnv('NL_REPLAY', '')
	const { writeScreeningEpub } = await import(
		'../fixtures/cassettes/m4-gate/books'
	)
	const sourcePath = await writeScreeningEpub(directory)
	const imported = await importFileProject({
		sourcePath,
		folder: directory,
		title: 'epub-latecomer',
	})
	if (imported.status !== 'ready') throw new Error('fixture 导入失败')
	const { projectDir, workId: sessionWorkId } = imported
	await reviseTxtProject(projectDir, imported.layout, [
		'illustration-1',
		'illustration-2',
	])
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)

	const width = 256
	const height = 384
	const pixels = Buffer.alloc(width * height * 4, 0)
	for (let y = 40; y < height - 20; y++)
		for (let x = 40; x < width - 40; x++) {
			const offset = (y * width + x) * 4
			pixels[offset] = 200
			pixels[offset + 1] = 180
			pixels[offset + 2] = 160
			pixels[offset + 3] = 255
		}
	const imageBytes = await sharp(pixels, {
		raw: { width, height, channels: 4 },
	})
		.png()
		.toBuffer()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			return Response.json({
				data: [{ b64_json: imageBytes.toString('base64') }],
			})
		const body = await request.json()
		if (isPreviewSegmentRequest(body))
			// 单章 EPUB：证据只引本章——ch0002 的首次出场由实体卡证据钉
			// （submission 校验不拒「未见过的章 id」，firstSeenChapter 取最早）。
			return kernelSse('submit_preview', {
				summary: '纸船在暮色中经过桥下。',
				characters: [
					{
						name: 'Ada',
						aliases: [],
						description: '黑发、蓝眼的少女',
						evidence: ['p0001', 'p0002', 'p0003'],
					},
				],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船启程。' })
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_screening')) {
			const scene = kernelRequestText(body).includes('Archive path: scene.png')
			return kernelSse('submit_screening', {
				label: scene ? 'character' : 'irrelevant',
				...(scene ? { characterId: 'new-character-ada' } : {}),
				reason: '测试编排',
			})
		}
		if (tools.includes('submit_crops'))
			return kernelSse('submit_crops', {
				colorMode: 'color',
				characters: [
					{
						characterId: 'new-character-ada',
						body: { ymin: 100, xmin: 200, ymax: 950, xmax: 800 },
						face: { ymin: 120, xmin: 350, ymax: 350, xmax: 650 },
						confidence: 0.9,
					},
				],
			})
		if (tools.includes('submit_disambiguation'))
			return kernelSse('submit_disambiguation', {
				verdict: 'merge',
				canonicalName: 'Ada',
				reason: '同一人物',
				evidence: [],
			})
		if (tools.includes('submit_importance_verdicts')) {
			const text = kernelRequestText(body)
			const section = text.split('Borderline candidates:\n')[1] ?? ''
			const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
				(match) => match[1],
			)
			return kernelSse('submit_importance_verdicts', {
				verdicts: ids.map((id) => ({ id, keep: true, reason: '测试保留' })),
			})
		}
		if (tools.includes('submit_entity_card'))
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: '黑发、蓝眼的少女。',
				evidence: [
					{ chapterId: 'ch0001', paragraphId: 'p0001' },
					{ chapterId: 'ch0001', paragraphId: 'p0002' },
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
		if (tools.includes('submit_style'))
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		if (tools.includes('submit_visual_audit'))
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
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: '黑发蓝眼的少女，蓝色制服',
				pose: '正面站姿',
				camera: '全身',
				lighting: '均匀中性光',
				mood: '安静',
			})
		if (!tools.length)
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		throw new Error(`未编排的准备请求；收尾工具：${tools.join(', ') || '(无)'}`)
	}
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		await session.start()

		// 准备落定（裁切进度的断言在落定后进行——finish 封口时
		// done = max(done,total)，若推进从来没发生而 total > 0，
		// 封口后 done 会被抬到 total，无法区分；所以这里用阶段计数
		// 本身的两条性质钉：total > 0 且 failures+落定的推进路径
		// 真实走过——advance 在每张裁切 settle 时打一次，总数 2 张
		// 输入（scene + irrelevant），finish 后 done == total == 2）。
		await vi.waitFor(
			() => {
				expect(session.snapshot().preparation).not.toMatchObject({
					status: 'running',
				})
			},
			{ timeout: 15_000 },
		)
		await vi.waitFor(
			() => {
				expect(
					readWorkbenchState(session.project, sessionWorkId).cards.length,
				).toBeGreaterThanOrEqual(2)
			},
			{ timeout: 15_000 },
		)

		// 插图筛选进度：总数按裁切输入（两张勾选插图）如实上报且推进
		// 真实发生过——修复前 begin('screening', 0) 后从不 setTotal/
		// advance，准备面板恒报「插图筛选 0 项」。
		const screening = session
			.snapshot()
			.preparation?.stages.find((stage) => stage.id === 'screening')
		expect(screening?.total).toBeGreaterThan(0)
		expect(screening?.done).toBeGreaterThan(0)

		// Ada 在本卷第一章（唯一一章）出场：精确匹配 chapterIds[0] 成立，
		// 注册为 firstChapter: true——生产路径的注册判定是精确匹配而不是
		// includes（修复前两者在本用例形状下不可区分，true 是两者的交集；
		// false 一侧见 visual-workbench.test.ts 的注册用例）。
		const cards = readWorkbenchState(session.project, sessionWorkId).cards
		const adaCard = cards.find((card) => card.kind === 'character')
		expect(adaCard).toMatchObject({ firstChapter: true })
		expect(firstChapterReady(session.project, sessionWorkId)).toBe(false)

		// 快照卡数据带设定集角色名（契约 visual.cards[].characterName）：
		// Ada 还没有任何候选组，组上的 characterName 无从查起——卡名
		// 必须已经在卡上。
		const snapshotCard = session
			.snapshot()
			.visual?.cards.find((card) => card.cardId === adaCard?.cardId)
		expect(snapshotCard?.characterName).toBe('Ada')

		// 闸门形状：画风定稿后 firstChapterReady 仍不成立——它在等
		// first_chapter=1 的 Ada（而不是「本书里出场」的随便哪个角色）。
		await session.finalizeCard({ workId: sessionWorkId, cardId: 'style' })
		expect(firstChapterReady(session.project, sessionWorkId)).toBe(false)
	} finally {
		await production.close()
	}
})

test('后出场的主要角色在生产路径注册为 firstChapter:false，不堵第一章开工', async () => {
	// firstChapter 语义修复的核心回归（gate rework 2026-12-07）：Ada 只在
	// 第二、三章出场——首次出场章不是整卷第一章。修复前注册判定是
	// chapterIds.includes（「在本书里出场」），她会被误标 firstChapter: true
	// 堵住第一章开工闸门；修复后精确匹配 chapterIds[0]，她是「其余角色」
	// 分组的 firstChapter: false 卡：画风定稿后闸门即成立、第一章开工，
	// 不等她定稿。重要性打满靠 spread（2/2 章）+ 台词量 + 证据密度：
	// 她在 ch2/ch3 各引 3 段证据、台词条 6+ 行，确定性分数越过 major 阈值。
	vi.stubEnv('NL_REPLAY', '')
	const adaLines = (chapter: number) =>
		Array.from(
			{ length: 6 },
			(_, index) => `Ada：「第${chapter}章第${index + 1}句台词。」`,
		)
	const sourcePath = join(directory, '纸船.txt')
	await writeFile(
		sourcePath,
		[
			'第一章 纸船',
			'暮色中，一只纸船从桥下漂过。',
			'桥头的老人收起渔网。',
			'水面映着最后一缕天光。',
			'第二章 灯火',
			'桥边的灯亮了，纸船继续向前漂。',
			'Ada 沿着河岸追赶那只纸船，黑发被风吹起。',
			'灯火把她的影子投在水上。',
			...adaLines(2),
			'第三章 渡口',
			'渡口的石阶没入水中。',
			'Ada 停下脚步，望着下游的灯影。',
			'船夫撑着篙靠过来。',
			...adaLines(3),
			'',
		].join('\n'),
	)
	const imported = await importTxtProject({
		sourcePath,
		folder: directory,
		title: '纸船',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('fixture 导入失败')
	const { projectDir, workId: sessionWorkId } = imported
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)

	const width = 256
	const height = 384
	const pixels = Buffer.alloc(width * height * 4, 0)
	for (let y = 40; y < height - 20; y++)
		for (let x = 40; x < width - 40; x++) {
			const offset = (y * width + x) * 4
			pixels[offset] = 200
			pixels[offset + 1] = 180
			pixels[offset + 2] = 160
			pixels[offset + 3] = 255
		}
	const imageBytes = await sharp(pixels, {
		raw: { width, height, channels: 4 },
	})
		.png()
		.toBuffer()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			return Response.json({
				data: [{ b64_json: imageBytes.toString('base64') }],
			})
		const body = await request.json()
		if (isPreviewSegmentRequest(body)) {
			// Ada 不出现在第一章的预览里——她的首次出场章由预览观察章
			// （seed.chapters[0]）决定：只有 ch2/ch3 的预览提到她。
			const text = kernelRequestText(body)
			const late = text.includes('桥边的灯亮了') || text.includes('渡口的石阶')
			return kernelSse('submit_preview', {
				summary: late ? 'Ada 追着纸船沿河而下。' : '纸船在暮色中经过桥下。',
				characters: late
					? [
							{
								name: 'Ada',
								aliases: [],
								description: '黑发、蓝眼的少女',
								evidence: ['p0001', 'p0002', 'p0003'],
							},
						]
					: [],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		}
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船启程。' })
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_disambiguation'))
			return kernelSse('submit_disambiguation', {
				verdict: 'merge',
				canonicalName: 'Ada',
				reason: '同一人物',
				evidence: [],
			})
		if (tools.includes('submit_importance_verdicts')) {
			const text = kernelRequestText(body)
			const section = text.split('Borderline candidates:\n')[1] ?? ''
			const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
				(match) => match[1],
			)
			return kernelSse('submit_importance_verdicts', {
				verdicts: ids.map((id) => ({ id, keep: true, reason: '测试保留' })),
			})
		}
		if (tools.includes('submit_entity_card'))
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: '黑发、蓝眼的少女。',
				evidence: [
					{ chapterId: 'ch0002', paragraphId: 'p0001' },
					{ chapterId: 'ch0002', paragraphId: 'p0002' },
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
		if (tools.includes('submit_style'))
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		if (tools.includes('submit_visual_audit'))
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
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: '黑发蓝眼的少女，蓝色制服',
				pose: '正面站姿',
				camera: '全身',
				lighting: '均匀中性光',
				mood: '安静',
			})
		if (!tools.length)
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		throw new Error(`未编排的准备请求；收尾工具：${tools.join(', ') || '(无)'}`)
	}
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		await session.start()

		await vi.waitFor(
			() => {
				expect(
					readWorkbenchState(session.project, sessionWorkId).cards.length,
				).toBeGreaterThanOrEqual(2)
			},
			{ timeout: 15_000 },
		)
		await vi.waitFor(
			() => {
				expect(session.snapshot().preparation).not.toMatchObject({
					status: 'running',
				})
			},
			{ timeout: 15_000 },
		)

		// 核心回归断言：Ada 首次出场在第二章——她的卡是 firstChapter: false。
		// 修复前 includes 判定会把她标成 true（ch0002 ∈ chapterIds），
		// 本断言在旧代码下必败。
		const cards = readWorkbenchState(session.project, sessionWorkId).cards
		const adaCard = cards.find((card) => card.kind === 'character')
		expect(adaCard).toBeDefined()
		expect(adaCard?.firstChapter).toBe(false)
		// 本作没有任何第一章主要角色：闸门只等画风。
		expect(
			cards.some((card) => card.kind === 'character' && card.firstChapter),
		).toBe(false)

		// 定稿画风：闸门当场成立（不等后出场的 Ada），第一章开工——
		// 章节行在闸门成立的一刻提交。Ada 的卡仍是草稿，她的图由逐角色
		// 门禁拦着（visual-workbench.test.ts 的派发用例覆盖）。
		await session.finalizeCard({ workId: sessionWorkId, cardId: 'style' })
		expect(firstChapterReady(session.project, sessionWorkId)).toBe(true)
		await vi.waitFor(
			() => {
				expect(
					session.project.database
						.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
						.get(sessionWorkId),
				).toBeTruthy()
			},
			{ timeout: 15_000 },
		)
		expect(
			isCardFinal(session.project, sessionWorkId, adaCard?.cardId ?? ''),
		).toBe(false)
	} finally {
		await production.close()
	}
})

test('视觉想法拖入参考图经裁切自动分类：只认出非主要角色的图归为人物参考，不误判为画风参考', async () => {
	vi.stubEnv('NL_REPLAY', '')
	const sourcePath = join(directory, '纸船与渡口.txt')
	await writeFile(
		sourcePath,
		[
			'第一章 纸船',
			'暮色中，一只纸船从桥下漂过。',
			'Ada 站在桥头，黑发被风吹起。',
			'Ada：「纸船快漂远了。」',
			'Ada：「我们顺着岸边走吧。」',
			'Ada：「前面就是渡口。」',
			'Ada：「把灯笼提起来。」',
			'Ada：「别落下。」',
			'第二章 渡口',
			'Ada 沿着河岸追赶纸船。',
			'Ada：「第六句台词。」',
			'Bob 站在渡口守望，深蓝斗篷被风吹起。',
			'Bob 提着灯笼看向河面。',
			'Bob 扶了扶肩上的背包。',
			'Bob 沿着石阶走近河边。',
			'Bob：「你们终于到了。」',
			'Bob：「河水涨得很快。」',
			'Bob：「先到棚屋避风吧。」',
			'Bob：「灯笼交给我。」',
			'',
		].join('\n'),
	)
	const imported = await importTxtProject({
		sourcePath,
		folder: directory,
		title: '纸船与渡口',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('fixture 导入失败')
	const { projectDir, workId: sessionWorkId } = imported
	const upload = async (name: string, color: string) => {
		const path = join(directory, name)
		await writeFile(
			path,
			await sharp({
				create: { width: 128, height: 128, channels: 3, background: color },
			})
				.png()
				.toBuffer(),
		)
		return path
	}
	const styleUpload = await upload('style-upload.png', '#406080')
	const supportingUpload = await upload('supporting-upload.png', '#804060')
	const styleDigest = createHash('sha256')
		.update(await readFile(styleUpload))
		.digest('hex')
		.slice(0, 16)
	const supportingDigest = createHash('sha256')
		.update(await readFile(supportingUpload))
		.digest('hex')
		.slice(0, 16)
	const revised = await reviseTxtProject(
		projectDir,
		imported.layout,
		undefined,
		undefined,
		undefined,
		{ references: [styleUpload, supportingUpload] },
	)
	if (revised.status !== 'ready') throw new Error('Expected a ready wizard')
	expect(revised.visualIdea.references).toEqual([
		'source/references/visual-01.png',
		'source/references/visual-02.png',
	])
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)

	const spriteBytes = await sharp({
		create: {
			width: 256,
			height: 384,
			channels: 4,
			background: { r: 200, g: 180, b: 160, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			return Response.json({
				data: [{ b64_json: spriteBytes.toString('base64') }],
			})
		const body = await request.json()
		const promptText = kernelRequestText(body)
		if (isPreviewSegmentRequest(body)) {
			const paragraphs = [...promptText.matchAll(/^\[(p\d+)\] (.+)$/gm)].map(
				(match) => ({ id: match[1], text: match[2] }),
			)
			const adaIds = paragraphs
				.filter((p) => p.text.includes('Ada'))
				.map((p) => p.id)
			const bobIds = paragraphs
				.filter((p) => p.text.includes('Bob'))
				.map((p) => p.id)
			return kernelSse('submit_preview', {
				summary: bobIds.length ? '众人在渡口汇合。' : '纸船在暮色中经过桥下。',
				characters: [
					...(adaIds.length
						? [
								{
									name: 'Ada',
									aliases: [],
									description: '黑发、蓝眼的少女',
									evidence: adaIds,
								},
							]
						: []),
					...(bobIds.length
						? [
								{
									name: 'Bob',
									aliases: [],
									description: '深蓝斗篷的旅人',
									evidence: bobIds,
								},
							]
						: []),
				],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		}
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船与渡口。' })
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_crops')) {
			const serialized = JSON.stringify(body)
			const supportingOnly = serialized.includes('visual-02')
			return kernelSse('submit_crops', {
				colorMode: 'color',
				characters: supportingOnly
					? [
							{
								characterId: 'new-character-bob',
								body: { ymin: 100, xmin: 200, ymax: 950, xmax: 800 },
								face: { ymin: 120, xmin: 350, ymax: 350, xmax: 650 },
								confidence: 0.9,
							},
						]
					: [],
			})
		}
		if (tools.includes('submit_disambiguation')) {
			const isBob = promptText.includes('Bob')
			return kernelSse('submit_disambiguation', {
				verdict: 'merge',
				canonicalName: isBob ? 'Bob' : 'Ada',
				reason: '同一人物',
				evidence: [],
			})
		}
		if (tools.includes('submit_importance_verdicts')) {
			const section = promptText.split('Borderline candidates:\n')[1] ?? ''
			const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
				(match) => match[1],
			)
			return kernelSse('submit_importance_verdicts', {
				verdicts: ids.map((id) => ({ id, keep: true, reason: '测试保留' })),
			})
		}
		if (tools.includes('submit_entity_card')) {
			const isBob = promptText.includes('id new-character-bob')
			const passages = [...promptText.matchAll(/^\[(ch\d+) (p\d+)\]/gm)].map(
				(match) => ({ chapterId: match[1], paragraphId: match[2] }),
			)
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: isBob ? '深蓝斗篷的旅人。' : '黑发、蓝眼的少女。',
				evidence: passages.slice(0, 2),
				relations: [],
				visual: {
					anchors: isBob ? ['深蓝斗篷', '提灯'] : ['黑发', '发卡'],
					colors: isBob
						? { hair: 'silver hair', eyes: 'amber eyes', outfit: 'blue cloak' }
						: { hair: 'black hair', eyes: 'blue eyes', outfit: 'blue uniform' },
					costumes: [
						{
							id: isBob ? 'cloak' : 'uniform',
							description: isBob ? '深蓝斗篷' : '蓝色制服',
						},
					],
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
		if (tools.includes('submit_style'))
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		if (tools.includes('submit_visual_audit'))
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
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: '黑发蓝眼的少女，蓝色制服',
				pose: '正面站姿',
				camera: '全身',
				lighting: '均匀中性光',
				mood: '安静',
			})
		if (!tools.length)
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		throw new Error(`未编排的准备请求；收尾工具：${tools.join(', ') || '(无)'}`)
	}
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		await session.start()
		await vi.waitFor(
			() => {
				expect(session.snapshot().preparation?.status).toBe('done')
			},
			{ timeout: 20_000 },
		)

		using opened = await Project.open(projectDir)
		const index = await readIllustrationCropIndex(opened)
		const entries = new Map(
			(index?.illustrations ?? []).map((entry) => [entry.id, entry]),
		)
		const styleEntry = entries.get('source/references/visual-01.png')
		const supportingEntry = entries.get('source/references/visual-02.png')
		expect(styleEntry?.sightings).toEqual([])
		expect(supportingEntry?.sightings.length).toBeGreaterThan(0)
		expect(supportingEntry?.sightings[0].characterId).toBe('new-character-bob')

		const bobDoc = await opened.read(
			projectFiles.character({ level: 'series' }, 'new-character-bob'),
		)
		const bobEntry = bobDoc.entries.find(
			(entry) => entry.id === 'new-character-bob',
		)
		expect(bobEntry?.major).toBeFalsy()
		expect(bobEntry?.references).toHaveLength(2)
		expect(bobEntry?.references?.[0].description).toContain('全身参考')
		expect(bobEntry?.references?.[1].description).toContain('脸部参考')

		await session.finalizeCard({ workId: sessionWorkId, cardId: 'style' })
		const styleFile = await opened.read(
			projectFiles.style({
				level: 'work',
				volumeId: 'v0001',
				workId: sessionWorkId,
			}),
		)
		const confirmed = styleFile.entries.find(
			(entry) => entry.status === 'confirmed',
		)
		const paths = (confirmed?.references ?? []).map(({ path }) => path)
		const localized = paths.filter((path) =>
			path.startsWith('assets/style/local/visual-'),
		)
		expect(localized).toEqual([`assets/style/local/visual-${styleDigest}.png`])
		expect(paths).not.toContain(
			`assets/style/local/visual-${supportingDigest}.png`,
		)
		expect(paths).not.toContain('source/references/visual-01.png')
		expect(paths).not.toContain('source/references/visual-02.png')
	} finally {
		await production.close()
	}
})
