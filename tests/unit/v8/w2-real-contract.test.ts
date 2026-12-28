import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type Chapter,
	type Character,
	formatVersion,
	type Location,
	projectFiles,
	type Series,
	type Style,
	type Volume,
	type Work,
} from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, assert, describe, expect, it, vi } from 'vitest'
import {
	type ArtImageEngine,
	checkStepExecutor,
	createArtTools,
	createPresetWorkflowSteps,
	createScriptTools,
	createWriterChapterDraftHook,
	evaluateWorkflowPlan,
	reviewGate,
	runStyleVisualInspection,
	runStyleVisualPaint,
	type StepExecutionContext,
} from '../../../packages/creator/src/crew'
import {
	ConcurrentAssetPool,
	collectPendingChapterAssets,
	findOrCreateAssetSessions,
} from '../../../packages/creator/src/crew/workflow'
import {
	adoptFormalAssetCandidate,
	createAttempt,
	DomainProject,
	duringAttempt,
	getAttempt,
	listAssetCandidates,
	readSceneScript,
	replaceAssetWithLocalUpload,
	resolveInheritedAssetRegistry,
	saveSceneScript,
	uploadAssetReference,
} from '../../../packages/creator/src/domain'
import { listItems } from '../../../packages/creator/src/domain/items'
import { publishChapter } from '../../../packages/creator/src/domain/publication'
import {
	createBatch,
	preview,
	queueTargets,
} from '../../../packages/creator/src/domain/rework'
import { resolveImageCapabilities } from '../../../packages/creator/src/models/image/size'
import {
	bindDecision,
	noChapterModel,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import {
	artTransport,
	chapterId,
	plan,
	start,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import {
	bo,
	firstChapterCast,
	offlineOutfitTurn,
} from '../../fixtures/v8-w2/outfits'
import { acceptVisual } from '../../fixtures/v8-w2/recording'

const SERIES_ID = 'series-real-contract'
const VOLUME_ID = 'vol01'
const WORK_ID = 'a88f688b-58b9-4dfb-9765-84e364254832'
const CHAPTER_ID = 'ch0001'
const SCENE_ID = '0001abcd'

const tempRoots: string[] = []
const openedProjects: DomainProject[] = []

afterEach(async () => {
	while (openedProjects.length > 0) {
		openedProjects.pop()?.close()
	}
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop()
		if (dir) await rm(dir, { recursive: true, force: true })
	}
})

function readVersionId(result: { details?: unknown }): string {
	if (
		result.details &&
		typeof result.details === 'object' &&
		'versionId' in result.details &&
		typeof result.details.versionId === 'string'
	) {
		return result.details.versionId
	}
	throw new Error('Expected string versionId in tool result details')
}

function readFirstText(result: { content: readonly unknown[] }): string {
	const first = result.content[0]
	if (
		first &&
		typeof first === 'object' &&
		'text' in first &&
		typeof first.text === 'string'
	) {
		return first.text
	}
	throw new Error('Expected text block in tool result content')
}

async function makeOpaquePng(width = 320, height = 180): Promise<Buffer> {
	return sharp({
		create: {
			width,
			height,
			channels: 4,
			background: { r: 120, g: 140, b: 170, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
}

async function makeTransparentSpritePng(
	width = 256,
	height = 384,
): Promise<Buffer> {
	const subject = await sharp({
		create: {
			width: Math.floor(width * 0.45),
			height: Math.floor(height * 0.72),
			channels: 4,
			background: { r: 190, g: 70, b: 60, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
	return sharp({
		create: {
			width,
			height,
			channels: 4,
			background: { r: 0, g: 0, b: 0, alpha: 0 },
		},
	})
		.composite([
			{
				input: subject,
				left: Math.floor(width * 0.27),
				top: height - Math.floor(height * 0.72),
			},
		])
		.png()
		.toBuffer()
}

async function createFixtureProject(tag: string): Promise<DomainProject> {
	const root = await mkdtemp(join(tmpdir(), `v8-48-real-${tag}-`))
	tempRoots.push(root)
	const seriesDoc: Series = {
		formatVersion,
		seriesId: SERIES_ID,
		title: '纸鸢渡',
		volumeIds: [VOLUME_ID],
	}
	const project = await DomainProject.create(join(root, 'project'), seriesDoc)
	openedProjects.push(project)
	const volumeDoc: Volume = {
		formatVersion,
		volumeId: VOLUME_ID,
		title: '第 1 卷',
		workIds: [WORK_ID],
	}
	const workDoc: Work = {
		formatVersion,
		workId: WORK_ID,
		title: '纸鸢渡',
		chapterIds: [CHAPTER_ID],
		version: 1,
		minReaderVersion: formatVersion,
		appVersion: '0.1.0',
		language: 'zh-CN',
		settings: {
			adaptation: 'balanced',
			stagingDensity: 'standard',
			requirements: '',
			rules: [],
			chapterRules: {},
			fidelityReview: true,
			styleReview: true,
			autoFinalize: false,
			confirmFirstChapter: true,
			customMarks: {},
			outputResolution: '2K',
		},
	}
	const chapterDoc: Chapter = {
		formatVersion,
		chapterId: CHAPTER_ID,
		title: '第一章 风起',
		sceneIds: [SCENE_ID],
		paragraphIds: ['p0001', 'p0002'],
		cg: [],
	}
	const characters: Character[] = [
		{
			id: 'jiang_xiaoman',
			status: 'confirmed',
			name: '江小满',
			aliases: ['小满'],
			identity: '学徒',
			personality: '专注倔强',
			appearance: {
				description: '齐耳短发，脑后系靛蓝布带',
				anchorFeatures: ['齐耳短发', '靛蓝布带'],
				keyColors: { hair: '深黑', eyes: '深褐', clothing: '靛蓝粗布短衫' },
			},
		},
	]
	const locations: Location[] = [
		{
			id: 'cangbo_workshop',
			status: 'confirmed',
			name: '苍伯的纸鸢作坊',
			description: '满墙未点睛的鸢面与竹篾工作台',
		},
	]
	const style: Style = {
		id: 'style_volume1',
		status: 'confirmed',
		description: '抒情写实的乡土幻想基调，主色朱红与靛蓝',
	}

	// series.json already written by DomainProject.create
	await project.write(projectFiles.volume(VOLUME_ID), volumeDoc)
	await project.write(projectFiles.work(VOLUME_ID, WORK_ID), workDoc)
	await project.write(
		projectFiles.chapter({
			volumeId: VOLUME_ID,
			workId: WORK_ID,
			chapterId: CHAPTER_ID,
		}),
		chapterDoc,
	)
	const workScope = {
		level: 'work',
		volumeId: VOLUME_ID,
		workId: WORK_ID,
	} as const
	await project.write(projectFiles.character(workScope, 'jiang_xiaoman'), {
		formatVersion,
		entries: characters,
	})
	await project.write(projectFiles.location(workScope, 'cangbo_workshop'), {
		formatVersion,
		entries: locations,
	})
	await project.write(projectFiles.style(workScope), {
		formatVersion,
		entries: [style],
	})

	project.store.upsertWork({
		workId: WORK_ID,
		volumeId: VOLUME_ID,
		title: '纸鸢渡',
		status: 'running',
	})
	project.store.upsertChapter({
		workId: WORK_ID,
		volumeId: VOLUME_ID,
		chapterId: CHAPTER_ID,
		title: '第一章 风起',
		seq: 1,
		status: 'directing',
		revision: 1,
	})
	return project
}

function makeTools(
	project: DomainProject,
	role: 'painter' | 'art_supervisor' | 'director',
	sessionId: string,
	imageEngine?: ArtImageEngine,
) {
	const list = createArtTools({
		project,
		workId: WORK_ID,
		volumeId: VOLUME_ID,
		role,
		sessionId,
		imageEngine,
		targetDimensions: {
			portrait: { width: 256, height: 384 },
			landscape: { width: 320, height: 180 },
		},
	})
	const byName = new Map(list.map((t) => [t.name, t]))
	return {
		exec: async (name: string, args: Record<string, unknown>) => {
			const tool = byName.get(name)
			if (!tool) throw new Error(`missing tool ${name}`)
			return tool.execute(`call-${name}`, args as never)
		},
	}
}

const PASS_SCORES = {
	identity: 0.9,
	anchors: 0.9,
	description: 0.9,
	style: 0.9,
	artifacts: 0.95,
}
const PASS_STYLE_ITEMS = {
	lineWeight: { pass: true, reason: '线宽一致' },
	skin: { pass: true, reason: '肤色自然' },
	shadowDepth: { pass: true, reason: '暗部层次清晰' },
	fragmentTexture: { pass: true, reason: '无杂乱碎纹' },
}

describe('Task 48 real-run contract fixes', () => {
	it('art_paint rejects bare/invalid assetIds before invoking imageEngine so malformed portraits never reach reviewGate', async () => {
		const project = await createFixtureProject('invalid-ids')
		const painterSession = project.store.createSession({
			workId: WORK_ID,
			role: 'painter',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '原画师 · 美术定调',
			origin: 'pipeline',
		})
		let renderCalls = 0
		const engine: ArtImageEngine = {
			async renderImage({ transparent }) {
				renderCalls += 1
				return {
					bytes: transparent
						? await makeTransparentSpritePng()
						: await makeOpaquePng(),
					mimeType: 'image/png',
				}
			},
		}
		const painter = makeTools(
			project,
			'painter',
			painterSession.sessionId,
			engine,
		)

		const badCases = [
			{ assetId: 'jiang_xiaoman_base', kind: 'character' },
			{ assetId: 'cangbo_workshop_day', kind: 'location' },
			{ assetId: 'ch0001_cg_bamboo_tube', kind: 'cg', chapterId: CHAPTER_ID },
			{
				assetId: 'jiang_xiaoman/default/neutral',
				kind: 'character',
				characterId: 'other_char',
			},
		]

		for (const bad of badCases) {
			const res = await painter.exec('art_paint', {
				...bad,
				subject: '江小满在作坊中站立',
				pose: '正面自然站立',
				mood: '温暖静谧',
			})
			expect(res.isError, `expected error for ${bad.assetId}`).toBe(true)
		}
		expect(renderCalls).toBe(0)
		expect(project.store.listAssets(WORK_ID)).toHaveLength(0)

		// 一部作品只有一张主视觉：编号写成别的也落在同一份素材上。
		const visual = await painter.exec('art_paint', {
			assetId: 'main-visual',
			kind: 'main-visual',
			subject: '江小满在作坊中站立',
			pose: '正面自然站立',
			mood: '温暖静谧',
		})
		expect(visual.isError).not.toBe(true)
		expect(project.store.listAssets(WORK_ID).map((a) => a.assetId)).toEqual([
			'main_visual',
		])
	})

	it('art_paint derives characterId/outfitId/locationId metadata when omitted, adopts cleanly, registers in assets.json, and passes visual reviewGate', async () => {
		const project = await createFixtureProject('derive-ownership')
		const painterSession = project.store.createSession({
			workId: WORK_ID,
			role: 'painter',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '原画师 · 美术定调',
			origin: 'pipeline',
		})
		const supervisorSession = project.store.createSession({
			workId: WORK_ID,
			role: 'art_supervisor',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '美术总监 · 美术定调',
			origin: 'pipeline',
			linkedSessionId: painterSession.sessionId,
		})
		const engine: ArtImageEngine = {
			async renderImage({ transparent }) {
				return {
					bytes: transparent
						? await makeTransparentSpritePng()
						: await makeOpaquePng(),
					mimeType: 'image/png',
				}
			},
		}
		const painter = makeTools(
			project,
			'painter',
			painterSession.sessionId,
			engine,
		)
		const supervisor = makeTools(
			project,
			'art_supervisor',
			supervisorSession.sessionId,
		)

		// 1. Paint & adopt main_visual first
		const stylePaint = await painter.exec('art_paint', {
			assetId: 'main_visual',
			kind: 'main-visual',
			subject: '暮色栖风镇与红鲤主鸢',
			pose: 'none',
			mood: '温暖而物哀的暮色',
		})
		expect(stylePaint.isError).toBeFalsy()
		const styleVer = readVersionId(stylePaint)
		const styleInspect = await supervisor.exec('art_inspect', {
			assetId: 'main_visual',
			versionId: styleVer,
			verdict: 'pass',
			scores: PASS_SCORES,
			styleItems: PASS_STYLE_ITEMS,
			failedChecks: [],
			feedback: '画风定调通过',
		})
		expect(styleInspect.isError).toBeFalsy()

		// 2. Paint character and location WITHOUT explicit characterId/outfitId/locationId
		const charPaint = await painter.exec('art_paint', {
			assetId: 'jiang_xiaoman/default/neutral',
			kind: 'character',
			subject: '江小满穿靛蓝粗布短衫',
			pose: '正面自然站立',
			camera: 'fixed',
			lighting: 'fixed',
			mood: '专注沉静',
		})
		expect(charPaint.isError).toBeFalsy()
		const charAsset = project.store.getAsset(
			WORK_ID,
			'jiang_xiaoman/default/neutral',
		)
		expect(charAsset?.metadata.characterId).toBe('jiang_xiaoman')
		expect(charAsset?.metadata.outfitId).toBe('default')

		const locPaint = await painter.exec('art_paint', {
			assetId: 'cangbo_workshop/day',
			kind: 'location',
			subject: '苍伯的纸鸢作坊日景',
			pose: 'none',
			mood: '明朗静谧',
		})
		expect(locPaint.isError).toBeFalsy()
		const locAsset = project.store.getAsset(WORK_ID, 'cangbo_workshop/day')
		expect(locAsset?.metadata.locationId).toBe('cangbo_workshop')

		// 3. Adopt both from style-anchored supervisor session (must not throw missing anchor)
		const charVer = readVersionId(charPaint)
		const locVer = readVersionId(locPaint)
		expect(
			(
				await supervisor.exec('art_inspect', {
					assetId: 'jiang_xiaoman/default/neutral',
					versionId: charVer,
					verdict: 'pass',
					scores: PASS_SCORES,
					styleItems: PASS_STYLE_ITEMS,
					failedChecks: [],
					feedback: '立绘通过',
				})
			).isError,
		).toBeFalsy()
		expect(
			(
				await supervisor.exec('art_inspect', {
					assetId: 'cangbo_workshop/day',
					versionId: locVer,
					verdict: 'pass',
					scores: PASS_SCORES,
					styleItems: PASS_STYLE_ITEMS,
					failedChecks: [],
					feedback: '场景通过',
				})
			).isError,
		).toBeFalsy()

		const { registry } = await resolveInheritedAssetRegistry(project, {
			level: 'work',
			volumeId: VOLUME_ID,
			workId: WORK_ID,
		})
		expect(registry.entries.map((e) => e.id)).toEqual(
			expect.arrayContaining([
				'jiang_xiaoman/default/neutral',
				'cangbo_workshop/day',
			]),
		)

		// 4. Visual reviewGate evaluates outfits without throwing '待审立绘缺少角色或造型归属。'
		const plan = evaluateWorkflowPlan(project, {
			workId: WORK_ID,
			volumeId: VOLUME_ID,
		})
		expect(() =>
			reviewGate(
				{ project, emit: () => {} },
				WORK_ID,
				plan,
				'first_chapter_visual',
				'first_chapter_visual',
			),
		).not.toThrow()
	})

	it('art_paint requires valid chapterId for CG (explicit or from chapter session) and persists it so art_inspect adoption succeeds', async () => {
		const project = await createFixtureProject('cg-chapter-owner')
		const stylePainter = project.store.createSession({
			workId: WORK_ID,
			role: 'painter',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '原画师 · 美术定调',
			origin: 'pipeline',
		})
		const styleSupervisor = project.store.createSession({
			workId: WORK_ID,
			role: 'art_supervisor',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '美术总监 · 美术定调',
			origin: 'pipeline',
			linkedSessionId: stylePainter.sessionId,
		})
		const chapterPainter = project.store.createSession({
			workId: WORK_ID,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
			title: '原画师 · 第一章',
			origin: 'pipeline',
		})

		let renderCalls = 0
		const engine: ArtImageEngine = {
			async renderImage() {
				renderCalls += 1
				return { bytes: await makeOpaquePng(), mimeType: 'image/png' }
			},
		}
		const pStyle = makeTools(project, 'painter', stylePainter.sessionId, engine)
		const pChapter = makeTools(
			project,
			'painter',
			chapterPainter.sessionId,
			engine,
		)
		const supervisor = makeTools(
			project,
			'art_supervisor',
			styleSupervisor.sessionId,
		)

		// Missing chapterId from non-chapter session -> rejected BEFORE renderImage
		const missingChapter = await pStyle.exec('art_paint', {
			assetId: 'cg-bamboo-tube',
			kind: 'cg',
			subject: '骆星递出火漆印星竹筒',
			pose: '双手捧出竹筒',
			mood: '郑重悬疑',
		})
		expect(missingChapter.isError).toBe(true)
		expect(renderCalls).toBe(0)

		// Nonexistent chapterId -> rejected BEFORE renderImage
		const unknownChapter = await pStyle.exec('art_paint', {
			assetId: 'cg-bamboo-tube',
			kind: 'cg',
			chapterId: 'ch9999',
			subject: '骆星递出火漆印星竹筒',
			pose: '双手捧出竹筒',
			mood: '郑重悬疑',
		})
		expect(unknownChapter.isError).toBe(true)
		expect(renderCalls).toBe(0)

		// Explicit chapterId -> succeeds, persists metadata.chapterId, and adopts cleanly
		const explicitCg = await pStyle.exec('art_paint', {
			assetId: 'cg-bamboo-tube',
			kind: 'cg',
			chapterId: CHAPTER_ID,
			subject: '骆星递出火漆印星竹筒',
			pose: '双手捧出竹筒',
			mood: '郑重悬疑',
		})
		expect(explicitCg.isError).toBeFalsy()
		expect(
			project.store.getAsset(WORK_ID, 'cg-bamboo-tube')?.metadata.chapterId,
		).toBe(CHAPTER_ID)
		const cgVer = readVersionId(explicitCg)
		const adoptRes = await supervisor.exec('art_inspect', {
			assetId: 'cg-bamboo-tube',
			versionId: cgVer,
			verdict: 'pass',
			scores: PASS_SCORES,
			styleItems: PASS_STYLE_ITEMS,
			failedChecks: [],
			feedback: '首章 CG 通过',
		})
		expect(adoptRes.isError).toBeFalsy()
		expect(project.store.getAsset(WORK_ID, 'cg-bamboo-tube')?.status).toBe(
			'drawn',
		)

		// Chapter-anchored session without explicit chapterId -> auto-derives chapterId
		const sessionCg = await pChapter.exec('art_paint', {
			assetId: 'cg-night-trial',
			kind: 'cg',
			subject: '夜试红鲤主鸢',
			pose: '放飞纸鸢',
			mood: '夜风微凉',
		})
		expect(sessionCg.isError).toBeFalsy()
		expect(
			project.store.getAsset(WORK_ID, 'cg-night-trial')?.metadata.chapterId,
		).toBe(CHAPTER_ID)
	})

	it('assets_read surfaces pending candidates in list and supports list_candidates without assetId; art_inspect returns structured error on stale style', async () => {
		const project = await createFixtureProject('assets-read-inspect')
		const painterSession = project.store.createSession({
			workId: WORK_ID,
			role: 'painter',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '原画师 · 美术定调',
			origin: 'pipeline',
		})
		const supervisorSession = project.store.createSession({
			workId: WORK_ID,
			role: 'art_supervisor',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '美术总监 · 美术定调',
			origin: 'pipeline',
			linkedSessionId: painterSession.sessionId,
		})
		const engine: ArtImageEngine = {
			async renderImage({ transparent }) {
				return {
					bytes: transparent
						? await makeTransparentSpritePng()
						: await makeOpaquePng(),
					mimeType: 'image/png',
				}
			},
		}
		const painter = makeTools(
			project,
			'painter',
			painterSession.sessionId,
			engine,
		)
		const supervisor = makeTools(
			project,
			'art_supervisor',
			supervisorSession.sessionId,
		)

		const styleRes = await painter.exec('art_paint', {
			assetId: 'main_visual',
			kind: 'main-visual',
			subject: '暮色山脊与纸鸢',
			pose: 'none',
			mood: '抒情静谧',
		})
		const charRes = await painter.exec('art_paint', {
			assetId: 'jiang_xiaoman/default/neutral',
			kind: 'character',
			subject: '江小满',
			pose: '正面站姿',
			mood: '沉静',
		})
		const styleVer = readVersionId(styleRes)
		const charVer = readVersionId(charRes)

		// assets_read(list) must clearly show pending candidates instead of only '待绘制'
		const listRes = await supervisor.exec('assets_read', { action: 'list' })
		expect(listRes.isError).toBeFalsy()
		const listText = readFirstText(listRes)
		expect(listText).toContain('待审候选 1 张')

		// assets_read(list_candidates) without assetId returns all pending candidates
		const allCands = await supervisor.exec('assets_read', {
			action: 'list_candidates',
		})
		expect(allCands.isError).toBeFalsy()
		const candText = readFirstText(allCands)
		expect(candText).toContain(styleVer)
		expect(candText).toContain(charVer)

		// Adopt style -> char candidate painted before style is now stale.
		// art_inspect should return structured artError with Chinese reason instead of throwing.
		await supervisor.exec('art_inspect', {
			assetId: 'main_visual',
			versionId: styleVer,
			verdict: 'pass',
			scores: PASS_SCORES,
			styleItems: PASS_STYLE_ITEMS,
			failedChecks: [],
			feedback: '主视觉通过',
		})
		const staleInspect = await supervisor.exec('art_inspect', {
			assetId: 'jiang_xiaoman/default/neutral',
			versionId: charVer,
			verdict: 'pass',
			scores: PASS_SCORES,
			styleItems: PASS_STYLE_ITEMS,
			failedChecks: [],
			feedback: '拟通过',
		})
		expect(staleInspect.isError).toBe(true)
		expect(readFirstText(staleInspect)).toContain('正式画风已变')
	})

	it('runStyleVisualPaint scopes prompt to main_visual without leaking workId, and runStyleVisualInspection attaches main_visual image', async () => {
		const project = await createFixtureProject('style-step-prompts')
		const prompts: Array<{
			role: string
			text: string
			images?: unknown[]
		}> = []
		const fakeCtx = {
			project,
			runtime: {} as StepExecutionContext['runtime'],
			options: {},
			emit: () => {},
			runRoleTurn: async (
				input: Parameters<StepExecutionContext['runRoleTurn']>[0],
			) => {
				prompts.push({
					role: input.session.role,
					text:
						typeof input.prompt === 'string' ? input.prompt : input.prompt.text,
					images:
						typeof input.prompt === 'string' ? undefined : input.prompt.images,
				})
				if (input.session.role === 'painter') {
					const painter = makeTools(
						project,
						'painter',
						input.session.sessionId,
						{
							async renderImage() {
								return { bytes: await makeOpaquePng(), mimeType: 'image/png' }
							},
						},
					)
					await painter.exec('art_paint', {
						assetId: 'main_visual',
						kind: 'main-visual',
						subject: '暮色山脊与纸鸢',
						pose: 'none',
						mood: '抒情静谧',
					})
				}
				return { reused: false, session: input.session }
			},
		} as unknown as StepExecutionContext

		const plan = evaluateWorkflowPlan(project, {
			workId: WORK_ID,
			volumeId: VOLUME_ID,
		})
		const painted = await runStyleVisualPaint(fakeCtx, {
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			workTitle: '纸鸢渡',
			plan,
		})
		await runStyleVisualInspection(fakeCtx, {
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			workTitle: '纸鸢渡',
			plan,
			painterSessionId: painted.painterSessionId,
			painterInputHash: painted.painterInputHash,
		})

		expect(prompts).toHaveLength(2)
		expect(prompts[0].text).toContain('首章视觉定调')
		expect(prompts[0].text).toContain('main_visual')
		expect(prompts[0].text).not.toContain(WORK_ID)
		expect(prompts[1].text).toContain('首章视觉定调')
		expect(prompts[1].text).not.toContain(WORK_ID)
		expect(prompts[1].images?.length).toBe(1)
	})

	it('art_direct derives missing characterId/outfitId/locationId for planned assets and normalizes #xxxx atLineId', async () => {
		const project = await createFixtureProject('direct-contract')
		const ref = { volumeId: VOLUME_ID, workId: WORK_ID, chapterId: CHAPTER_ID }
		await saveSceneScript(project, {
			ref,
			sceneId: SCENE_ID,
			source: [
				'scene 作坊风起',
				'source p0001-p0002',
				'',
				': 秋风掠过屋檐，纸鸢轻响。 #0001',
				'jiang_xiaoman: “师父，风起了。” #0002',
			].join('\n'),
			actor: 'writer',
		})

		const directorSession = project.store.createSession({
			workId: WORK_ID,
			role: 'director',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
			title: '导演 · 第一章',
			origin: 'pipeline',
		})
		const director = makeTools(project, 'director', directorSession.sessionId)

		const res = await director.exec('art_direct', {
			chapterId: CHAPTER_ID,
			summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
			scenes: [
				{
					sceneId: SCENE_ID,
					directives: [
						{ atLineId: '', op: 'bg', asset: 'cangbo_workshop/day' },
						{
							atLineId: '#0001',
							op: 'show',
							asset: 'jiang_xiaoman/default/neutral',
							slot: 'center',
						},
						{
							atLineId: '0001',
							op: 'shadow',
							target: 'jiang_xiaoman',
							mode: 'on',
						},
						{
							atLineId: '0002',
							op: 'shadow',
							target: 'jiang_xiaoman',
							mode: 'off',
						},
					],
					newAssets: [
						{
							id: 'cangbo_workshop/day',
							kind: 'location',
							name: '纸鸢作坊日景',
							description: '纸鸢作坊日景',
						},
						{
							id: 'cangbo_workshop/dusk',
							kind: 'variant',
							name: '纸鸢作坊暮色',
							description: '纸鸢作坊暮色',
						},
						{
							id: 'jiang_xiaoman/default/neutral',
							kind: 'character',
							name: '江小满常服立绘',
							description: '江小满常服立绘',
						},
					],
				},
			],
		})
		expect(res.isError).toBeFalsy()

		const updated = await readSceneScript(project, ref, SCENE_ID)
		expect(updated.source).toContain(
			'@show jiang_xiaoman/default/neutral center\n@shadow jiang_xiaoman on\n: 秋风',
		)
		expect(updated.source).toContain(
			'@shadow jiang_xiaoman off\njiang_xiaoman:',
		)

		const charAsset = project.store.getAsset(
			WORK_ID,
			'jiang_xiaoman/default/neutral',
		)
		expect(charAsset?.metadata.characterId).toBe('jiang_xiaoman')
		expect(charAsset?.metadata.outfitId).toBe('default')

		const locAsset = project.store.getAsset(WORK_ID, 'cangbo_workshop/day')
		expect(locAsset?.metadata.locationId).toBe('cangbo_workshop')

		const varAsset = project.store.getAsset(WORK_ID, 'cangbo_workshop/dusk')
		expect(varAsset?.metadata.locationId).toBe('cangbo_workshop')
		expect(varAsset?.baseAssetId).toBe('cangbo_workshop/day')

		// Downstream chapter_paint session resolution must succeed without missing anchor errors
		const chapter = project.store.getChapter(WORK_ID, CHAPTER_ID)
		if (!chapter) throw new Error('expected fixture chapter')
		const tasks = await collectPendingChapterAssets(
			project,
			WORK_ID,
			chapter,
			false,
		)
		expect(tasks.map((task) => task.assetId).sort()).toEqual([
			'cangbo_workshop/day',
			'jiang_xiaoman/default/neutral',
		])
		for (const task of tasks) {
			const sessions = await findOrCreateAssetSessions(project, WORK_ID, task)
			expect(sessions.anchor.anchorId).toBeTruthy()
		}
	})

	it('改稿后按跨场换装解析简写，别章登记的立绘和姿势底图只派一次', async () => {
		const project = await createFixtureProject('costume-demand')
		const ref = { volumeId: VOLUME_ID, workId: WORK_ID, chapterId: CHAPTER_ID }
		const chapter = project.store.getChapter(WORK_ID, CHAPTER_ID)
		assert(chapter)
		const shirt = 'jiang_xiaoman/default/neutral'
		const coat = 'jiang_xiaoman/coat/neutral'
		const smile = 'jiang_xiaoman/coat/smile'
		const pose = 'jiang_xiaoman/coat/raised'
		const previous = 'jiang_xiaoman/default/raised'
		for (const [assetId, baseAssetId] of [
			[shirt],
			[coat],
			[smile, coat],
			[pose, smile],
			[previous, shirt],
		]) {
			project.store.upsertAsset({
				workId: WORK_ID,
				assetId,
				kind: baseAssetId ? 'expression' : 'character',
				baseAssetId,
				scopeId: WORK_ID,
				scopeLevel: 'work',
				filePath: `assets/${assetId}.webp`,
				metadata: {
					planned: true,
					chapterId: assetId === previous ? CHAPTER_ID : 'ch0002',
				},
			})
		}
		const dress = (costume: string, entrance = shirt) =>
			saveSceneScript(project, {
				ref,
				sceneId: SCENE_ID,
				actor: 'creator',
				source: `scene 作坊\nsource p0001-p0001\n\n@show ${entrance} left\n${costume}: 起风了。 #0001\n@hide jiang_xiaoman`,
			})
		await dress('')
		await saveSceneScript(project, {
			ref,
			sceneId: '0002abcd',
			actor: 'creator',
			source:
				'scene 抬起手\nsource p0002-p0002\n\n@face jiang_xiaoman/raised\n: 等等。 #0002',
		})
		const tasks = () =>
			collectPendingChapterAssets(project, WORK_ID, chapter, true)
		expect((await tasks()).map((task) => task.assetId).sort()).toEqual(
			[shirt, previous].sort(),
		)
		// 发布会把第二场重新登台的简写展开成旧衣服的 show。只改前场也要重新解析。
		expect((await publishChapter(project, ref, 'production')).changed).toBe(
			true,
		)
		await dress('', coat)
		expect((await tasks()).map((task) => task.assetId).sort()).toEqual(
			[coat, smile, pose].sort(),
		)
		await dress('@costume jiang_xiaoman/coat\n')
		const current = await tasks()
		expect(current.map((task) => task.assetId).sort()).toEqual(
			[shirt, coat, smile, pose].sort(),
		)
		expect(current.every((task) => task.chapterId === CHAPTER_ID)).toBe(true)
		expect(project.store.getAsset(WORK_ID, pose)?.metadata.chapterId).toBe(
			'ch0002',
		)
	})

	it('撤下分镜后保留已确认重画和独立委托，不把待确认的提议当作委托', async () => {
		const project = await createFixtureProject('repaint-demand')
		const chapter = project.store.getChapter(WORK_ID, CHAPTER_ID)
		assert(chapter)
		const planned = 'cg-bridge'
		const manual = 'cg-river'
		for (const assetId of [planned, manual])
			project.store.upsertAsset({
				workId: WORK_ID,
				assetId,
				kind: 'cg',
				scopeId: WORK_ID,
				scopeLevel: 'work',
				filePath: `assets/${assetId}.webp`,
				metadata: { chapterId: CHAPTER_ID, planned: assetId === planned },
			})
		const save = (cue: string) =>
			saveSceneScript(project, {
				ref: chapter,
				sceneId: SCENE_ID,
				actor: 'creator',
				source: `scene 河畔\nsource p0001-p0002\n\n${cue}: 水声。 #0001`,
			})
		await save(`@cg ${planned}\n`)
		const reason = '保留桥上的风筝'
		const batch = () =>
			createBatch(
				project,
				preview(project, {
					workId: WORK_ID,
					targets: [CHAPTER_ID],
					actionKind: 'repaint',
					reason,
				}),
			)
		batch()
		await save('')
		const tasks = () =>
			collectPendingChapterAssets(project, WORK_ID, chapter, true)
		expect((await tasks()).map((task) => task.assetId)).toEqual([manual])
		await save(`@cg ${planned}\n`)
		queueTargets(project, WORK_ID, batch())
		await save('')
		const confirmed = await tasks()
		expect(confirmed.map((task) => task.assetId).sort()).toEqual([
			planned,
			manual,
		])
		expect(
			confirmed.find((task) => task.assetId === planned)?.promptSummary,
		).toContain(reason)
	})

	it.each([false, true])(
		'多章重画各自派单，共享图先在别章绘制时保留要求（旧批次：%s）',
		async (legacy) => {
			const project = await createFixtureProject('repaint-chapters')
			const first = project.store.getChapter(WORK_ID, CHAPTER_ID)
			assert(first)
			const [second, third] = ['ch0002', 'ch0003'].map((chapterId, index) =>
				project.store.upsertChapter({
					...first,
					chapterId,
					seq: index + 2,
					title: `第${index + 2}章`,
				}),
			)
			const source = await project.read(projectFiles.chapter(first))
			for (const ref of [second, third])
				await project.write(projectFiles.chapter(ref), {
					...source,
					chapterId: ref.chapterId,
				})
			const bridge = 'cg-bridge'
			const river = 'cg-river'
			const shared = 'cg-sky'
			for (const assetId of [bridge, river, shared])
				project.store.upsertAsset({
					workId: WORK_ID,
					assetId,
					kind: 'cg',
					scopeId: WORK_ID,
					scopeLevel: 'work',
					filePath: `assets/${assetId}.webp`,
					// 新批次按确认时使用它的章节冻结，即使登记归属和实际使用刚好相反。
					metadata: {
						planned: true,
						chapterId: (legacy ? assetId === river : assetId === bridge)
							? second.chapterId
							: first.chapterId,
					},
				})
			const save = (ref: typeof second, assetId: string) =>
				saveSceneScript(project, {
					ref,
					sceneId: SCENE_ID,
					actor: 'creator',
					source: `scene 河畔\nsource p0001-p0002\n\n@cg ${assetId}\n: 河畔。 #0001\n@cg ${shared}\n: 天色。 #0002`,
				})
			await save(first, bridge)
			await save(second, river)
			await save(third, shared)
			const reason = '夜空改成深蓝色'
			const plan = preview(project, {
				workId: WORK_ID,
				targets: [first.chapterId, second.chapterId],
				actionKind: 'repaint',
				reason,
			})
			expect(plan.usageRef.images).toBe(3)
			if (legacy)
				for (const target of plan.frozenTargets) delete target.repaintIds
			queueTargets(project, WORK_ID, createBatch(project, plan))
			// 从本章撤下的图仍是本章的确认委托，不能连同另一章的图一起派发。
			await save(first, shared)
			for (const [ref, expected] of [
				[first, [bridge, shared]],
				[second, [river, shared]],
				[third, [shared]],
			] as const) {
				const tasks = await collectPendingChapterAssets(
					project,
					WORK_ID,
					ref,
					false,
				)
				expect(tasks.map((task) => task.assetId).sort()).toEqual(
					[...expected].sort(),
				)
				expect(
					tasks.find((task) => task.assetId === shared)?.promptSummary,
				).toContain(reason)
			}
		},
	)

	it('adopts a location with a planned base despite painter kind and base drift', async () => {
		const project = await createFixtureProject('location-gate')
		const day = 'cangbo_workshop/day'
		const gate = 'cangbo_workshop/gate'
		const ref = { volumeId: VOLUME_ID, workId: WORK_ID, chapterId: CHAPTER_ID }
		const save = (background: string) =>
			saveSceneScript(project, {
				ref,
				sceneId: SCENE_ID,
				source: `scene 作坊\nsource p0001-p0002\n\n@bg ${background}\n: 风起了。 #0001`,
				actor: 'creator',
			})
		const dusk = 'cangbo_workshop/dusk'
		await save(dusk)
		const session = project.store.createSession({
			workId: WORK_ID,
			role: 'director',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
			title: '导演 · 第一章',
			origin: 'pipeline',
		})
		const director = makeTools(project, 'director', session.sessionId)
		const planned = await director.exec('art_direct', {
			chapterId: CHAPTER_ID,
			summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
			scenes: [
				{
					sceneId: SCENE_ID,
					directives: [],
					newAssets: [
						{
							id: dusk,
							kind: 'variant',
							base: day,
							name: '暮色',
							description: '作坊暮色',
						},
						{
							id: gate,
							kind: 'location',
							base: day,
							name: '作坊大门',
							description: '作坊大门',
						},
						{
							id: day,
							kind: 'location',
							base: day,
							name: '作坊日景',
							description: '作坊日景',
						},
					],
				},
			],
		})
		expect(planned.isError).toBeFalsy()
		const plannedDay = project.store.getAsset(WORK_ID, day)
		expect(plannedDay?.kind).toBe('location')
		expect(plannedDay?.baseAssetId ?? null).toBeNull()
		await save(gate)
		const chapter = project.store.getChapter(WORK_ID, CHAPTER_ID)
		if (!chapter) throw new Error('expected fixture chapter')
		const tasks = await collectPendingChapterAssets(
			project,
			WORK_ID,
			chapter,
			false,
		)
		expect(tasks.find((t) => t.assetId === gate)).toMatchObject({
			kind: 'variant',
			baseAssetId: day,
		})
		const renderedBases: Buffer[] = []
		const engine: ArtImageEngine = {
			async renderImage({ references }) {
				for (const ref of references)
					if (ref.role === 'base') renderedBases.push(ref.bytes)
				return { bytes: await makeOpaquePng(), mimeType: 'image/png' }
			},
		}
		const batch = await new ConcurrentAssetPool(2).runBatch(tasks, {
			project,
			workId: WORK_ID,
			maxRetries: 0,
			async paintAsset({ task, painterSession }) {
				const painter = makeTools(
					project,
					'painter',
					painterSession.sessionId,
					engine,
				)
				const { assetId } = task
				const painted = await painter.exec('art_paint', {
					assetId,
					kind: 'location',
					baseAssetId: assetId === gate ? 'cangbo_workshop/dusk' : day,
					subject: task.promptSummary,
					pose: '正面全景',
					mood: '明朗静谧',
				})
				const versionId = readVersionId(painted)
				const [candidate] = listAssetCandidates(project, WORK_ID, assetId)
				return { ok: true, versionId, filePath: candidate.filePath }
			},
			async inspectAsset({ task, versionId, supervisorSession }) {
				const supervisor = makeTools(
					project,
					'art_supervisor',
					supervisorSession.sessionId,
				)
				const inspected = await supervisor.exec('art_inspect', {
					assetId: task.assetId,
					versionId,
					verdict: 'pass',
					scores: PASS_SCORES,
					styleItems: PASS_STYLE_ITEMS,
					failedChecks: [],
					feedback: '场景通过',
				})
				return inspected.isError
					? { approved: false, feedback: readFirstText(inspected) }
					: { approved: true }
			},
		})
		expect(batch.startedOrder).toEqual([day, gate])
		expect(project.store.getAsset(WORK_ID, dusk)?.status).toBe('pending')
		await save(dusk)
		const revised = await collectPendingChapterAssets(
			project,
			WORK_ID,
			chapter,
			false,
		)
		expect(revised.map((task) => task.assetId)).toEqual([dusk])
		expect(project.store.getAsset(WORK_ID, gate)?.status).toBe('drawn')
		expect(batch.approvedAssetIds).toEqual(expect.arrayContaining([day, gate]))
		const base = project.store.getAsset(WORK_ID, day)
		if (!base?.currentContent) throw new Error('expected adopted day')
		expect(renderedBases).toEqual([await project.readFile(base.filePath)])
		expect(listAssetCandidates(project, WORK_ID, gate)).toMatchObject([
			{
				state: 'adopted',
				baseAssetId: day,
				baseRef: { contentId: base.currentContent.contentId },
			},
		])
	})

	it('first_chapter_visual retries main_visual with supervisor rejection feedback and distinct inputHashes, then opens style gate on pass', async () => {
		const project = await createFixtureProject('style-reject-rework')
		const turns: Array<{
			role: string
			text: string
			inputHash?: string
			imageCount: number
		}> = []
		let painterCall = 0
		let supervisorCall = 0
		const engine: ArtImageEngine = {
			async renderImage() {
				return { bytes: await makeOpaquePng(), mimeType: 'image/png' }
			},
		}
		const fakeCtx = {
			project,
			runtime: {} as StepExecutionContext['runtime'],
			options: {},
			emit: () => {},
			runRoleTurn: async (
				input: Parameters<StepExecutionContext['runRoleTurn']>[0],
			) => {
				const text =
					typeof input.prompt === 'string' ? input.prompt : input.prompt.text
				const images =
					typeof input.prompt === 'string' ? undefined : input.prompt.images
				turns.push({
					role: input.session.role,
					text,
					inputHash: input.inputHash,
					imageCount: images?.length ?? 0,
				})
				if (input.session.role === 'painter') {
					painterCall += 1
					const painter = makeTools(
						project,
						'painter',
						input.session.sessionId,
						engine,
					)
					const painted = await painter.exec('art_paint', {
						assetId: 'main_visual',
						kind: 'main-visual',
						subject:
							painterCall === 1
								? '暮色望风台与红鲤主鸢（初版）'
								: '暮色望风台与齐耳短发江小满、红鲤主鸢（修正版）',
						pose: 'none',
						mood: '抒情静谧',
					})
					project.store.appendSessionEntry({
						sessionId: input.session.sessionId,
						kind: 'tool',
						actor: 'painter',
						content: {
							message: {
								role: 'toolResult',
								toolName: 'art_paint',
								isError: painted.isError === true,
								details: painted.details,
								content: painted.content,
							},
						},
					})
				} else if (input.session.role === 'art_supervisor') {
					supervisorCall += 1
					const supervisor = makeTools(
						project,
						'art_supervisor',
						input.session.sessionId,
					)
					const latestCandidate = listAssetCandidates(
						project,
						WORK_ID,
						'main_visual',
					)
						.filter((c) => c.state === 'pending')
						.at(-1)
					if (!latestCandidate) throw new Error('expected pending main_visual')
					const inspected =
						supervisorCall === 1
							? await supervisor.exec('art_inspect', {
									assetId: 'main_visual',
									versionId: latestCandidate.candidateId,
									verdict: 'reject',
									scores: { ...PASS_SCORES, anchors: 0.4 },
									styleItems: PASS_STYLE_ITEMS,
									failedChecks: ['anchors'],
									feedback:
										'江小满设定为齐耳短发扎靛蓝布带，候选图画成长辫，请改为齐耳短发并体现十指青黛色。',
								})
							: await supervisor.exec('art_inspect', {
									assetId: 'main_visual',
									versionId: latestCandidate.candidateId,
									verdict: 'pass',
									scores: PASS_SCORES,
									styleItems: PASS_STYLE_ITEMS,
									failedChecks: [],
									feedback: '修正后锚点与画风全部达标。',
								})
					project.store.appendSessionEntry({
						sessionId: input.session.sessionId,
						kind: 'tool',
						actor: 'art_supervisor',
						content: {
							message: {
								role: 'toolResult',
								toolName: 'art_inspect',
								isError: inspected.isError === true,
								details: inspected.details,
								content: inspected.content,
							},
						},
					})
				}
				return { reused: false, session: input.session }
			},
		} as unknown as StepExecutionContext

		const result = await checkStepExecutor.execute(fakeCtx, {
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			workTitle: '纸鸢渡',
			stepId: 'first_chapter_visual',
		})

		expect(painterCall).toBe(2)
		expect(supervisorCall).toBe(2)
		expect(result.needsAttention).toBeFalsy()
		expect(result.haltOutcome?.status).toBe('waiting_confirm')
		expect(project.store.getAsset(WORK_ID, 'main_visual')?.status).toBe('drawn')

		const painterTurns = turns.filter((t) => t.role === 'painter')
		const supervisorTurns = turns.filter((t) => t.role === 'art_supervisor')
		expect(painterTurns[1].text).toContain('齐耳短发')
		expect(painterTurns[1].inputHash).not.toBe(painterTurns[0].inputHash)
		expect(supervisorTurns[1].inputHash).not.toBe(supervisorTurns[0].inputHash)
		expect(supervisorTurns[0].imageCount).toBe(1)
		expect(supervisorTurns[1].imageCount).toBe(1)
	})

	it.each(['manual', 'auto'] as const)(
		'画风样张退满次数：%s 时交创作者选或报故障',
		async (gate) => {
			const project = await createFixtureProject(
				'style-retry-exhausted-' + gate,
			)
			const customSteps = createPresetWorkflowSteps('default').map((step) =>
				step.stepId === 'first_chapter_visual'
					? { ...step, gate, maxRetries: 1 }
					: step,
			)
			project.store.upsertWorkflowPlan({
				workId: WORK_ID,
				scopeKind: 'work',
				scopeId: WORK_ID,
				steps: customSteps,
				updatedBy: 'user',
			})

			let painterCall = 0
			let supervisorCall = 0
			const supervisorImageCounts: number[] = []
			const engine: ArtImageEngine = {
				async renderImage() {
					return { bytes: await makeOpaquePng(), mimeType: 'image/png' }
				},
			}
			const fakeCtx = {
				project,
				runtime: {} as StepExecutionContext['runtime'],
				options: {},
				emit: () => {},
				runRoleTurn: async (
					input: Parameters<StepExecutionContext['runRoleTurn']>[0],
				) => {
					const images =
						typeof input.prompt === 'string' ? undefined : input.prompt.images
					if (input.session.role === 'painter') {
						painterCall += 1
						const painter = makeTools(
							project,
							'painter',
							input.session.sessionId,
							engine,
						)
						// Attempt 1 paints 2 candidates to verify supervisor receives all uninspected candidates
						const count = painterCall === 1 ? 2 : 1
						for (let i = 0; i < count; i++) {
							const painted = await painter.exec('art_paint', {
								assetId: 'main_visual',
								kind: 'main-visual',
								subject: `暮色主视觉尝试 ${painterCall}-${i + 1}`,
								pose: 'none',
								mood: '抒情静谧',
							})
							project.store.appendSessionEntry({
								sessionId: input.session.sessionId,
								kind: 'tool',
								actor: 'painter',
								content: {
									message: {
										role: 'toolResult',
										toolName: 'art_paint',
										isError: painted.isError === true,
										details: painted.details,
										content: painted.content,
									},
								},
							})
						}
					} else if (input.session.role === 'art_supervisor') {
						supervisorCall += 1
						supervisorImageCounts.push(images?.length ?? 0)
						const supervisor = makeTools(
							project,
							'art_supervisor',
							input.session.sessionId,
						)
						const pendings = listAssetCandidates(
							project,
							WORK_ID,
							'main_visual',
						).filter((c) => c.state === 'pending')
						for (const cand of pendings) {
							const inspected = await supervisor.exec('art_inspect', {
								assetId: 'main_visual',
								versionId: cand.candidateId,
								verdict: 'reject',
								scores: { ...PASS_SCORES, anchors: 0.35 },
								styleItems: PASS_STYLE_ITEMS,
								failedChecks: ['anchors'],
								feedback: `第 ${supervisorCall} 轮仍缺少齐耳短发与青黛色手指锚点。`,
							})
							project.store.appendSessionEntry({
								sessionId: input.session.sessionId,
								kind: 'tool',
								actor: 'art_supervisor',
								content: {
									message: {
										role: 'toolResult',
										toolName: 'art_inspect',
										isError: inspected.isError === true,
										details: inspected.details,
										content: inspected.content,
									},
								},
							})
						}
					}
					return { reused: false, session: input.session }
				},
			} as unknown as StepExecutionContext

			const result = await checkStepExecutor.execute(fakeCtx, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				workTitle: '纸鸢渡',
				stepId: 'first_chapter_visual',
			})

			// maxRetries: 1 => 1 initial + 1 retry = 2 attempts
			expect(painterCall).toBe(2)
			expect(supervisorCall).toBe(2)
			expect(supervisorImageCounts).toEqual([2, 1])
			if (gate === 'manual') {
				expect(result.haltOutcome?.status).toBe('waiting_confirm')
				const candidates = listAssetCandidates(project, WORK_ID, 'main_visual')
				expect(candidates.map((c) => c.state)).toEqual(Array(3).fill('pending'))
				expect(candidates[2].inspectionSummary).toContain(
					'第 2 轮仍缺少齐耳短发',
				)
				return
			}
			expect(result.needsAttention).toBe(true)
			expect(result.haltOutcome?.status).toBe('needs_attention')
			expect(result.haltOutcome?.detail).toContain('第 2 轮仍缺少齐耳短发')
			expect(project.store.getWork(WORK_ID)?.status).toBe('needs_attention')

			const { items: openItems } = listItems(project, {
				workId: WORK_ID,
				status: 'open',
			})
			expect(
				openItems.some(
					(item) =>
						item.sourceKind === 'asset_failure' &&
						item.target.id === 'main_visual' &&
						item.reason.includes('第 2 轮仍缺少齐耳短发'),
				),
			).toBe(true)
		},
	)

	it('writer plain-text NVS auto-assigns #xxxx line IDs on save so script_read_chapter & art_direct anchor directly', async () => {
		const project = await createFixtureProject('writer-line-ids')
		const ref = { volumeId: VOLUME_ID, workId: WORK_ID, chapterId: CHAPTER_ID }
		const savedSceneIds: string[] = []
		const finishTurn = createWriterChapterDraftHook({
			project,
			ref,
			knownCharacterIds: new Set(['jiang_xiaoman']),
			paragraphIds: ['p0001', 'p0002'],
			onSteerFix: () => {},
			onSaved(saved) {
				savedSceneIds.push(...saved.sceneIds)
			},
		})

		const plainDraft = [
			'scene 风镇',
			'source p0001-p0002',
			'',
			': 人们把写给远方的信封进竹筒，系在纸鸢的尾巴上。',
			'jiang_xiaoman: “师父，风起了。”',
		].join('\n')

		const decision = await finishTurn({
			message: {
				role: 'assistant',
				content: [{ type: 'text', text: plainDraft }],
				api: 'openai-completions',
				provider: 'custom',
				model: 'test',
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: 'stop',
				timestamp: Date.now(),
			},
			toolResults: [],
			context: { messages: [] },
			newMessages: [],
		})
		expect(decision).toEqual({ action: 'end' })
		expect(savedSceneIds).toHaveLength(1)
		const sceneId = savedSceneIds[0]

		// 1. script_read_chapter returns every dialogue/narration line with a 4-hex #xxxx anchor
		const directorSession = project.store.createSession({
			workId: WORK_ID,
			role: 'director',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
			title: '导演 · 第一章',
			origin: 'pipeline',
		})
		const scriptTools = createScriptTools({
			project,
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			role: 'director',
			sessionId: directorSession.sessionId,
		})
		const readTool = scriptTools.find((t) => t.name === 'script_read_chapter')
		if (!readTool) throw new Error('missing script_read_chapter')
		const readRes = await readTool.execute('call-read', {
			chapterId: CHAPTER_ID,
		} as never)
		expect(readRes.isError).toBeFalsy()
		const readText = readFirstText(readRes)
		const lineIds = Array.from(
			readText.matchAll(/#([0-9a-f]{4})\b/g),
			(m) => m[1],
		)
		expect(lineIds).toHaveLength(2)
		expect(new Set(lineIds).size).toBe(2)

		const director = makeTools(project, 'director', directorSession.sessionId)
		// 2. Valid auto-assigned #xxxx anchor succeeds in art_direct
		const goodDirect = await director.exec('art_direct', {
			chapterId: CHAPTER_ID,
			summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
			scenes: [
				{
					sceneId,
					directives: [
						{ atLineId: '', op: 'bg', asset: 'cangbo_workshop/day' },
						{
							atLineId: `#${lineIds[0]}`,
							op: 'show',
							asset: 'jiang_xiaoman/default/neutral',
							slot: 'center',
						},
					],
					newAssets: [
						{
							id: 'cangbo_workshop/day',
							kind: 'location',
							name: '纸鸢作坊日景',
							description: '纸鸢作坊日景',
						},
						{
							id: 'jiang_xiaoman/default/neutral',
							kind: 'character',
							name: '江小满常服立绘',
							description: '江小满常服立绘',
						},
					],
				},
			],
		})
		expect(goodDirect.isError).toBeFalsy()
		const updated = await readSceneScript(project, ref, sceneId)
		expect(updated.source).toContain('@show jiang_xiaoman/default/neutral')
		expect(updated.source).toContain(`#${lineIds[0]}`)
		expect(updated.source).toContain(`#${lineIds[1]}`)
	})
})

describe('71 首章主要角色造型', () => {
	it('监修前中断：重启后验收原候选，不能再发一次出图请求', async () => {
		let entered: PromiseWithResolvers<void>,
			release: PromiseWithResolvers<void>,
			images: string[]
		await replayScenario(
			async (h, p) => {
				await plan(h, p, { paint: false, inspect: true })
				const assetId = 'bo/default/neutral'
				await p.write(projectFiles.character({ level: 'series' }, 'bo'), {
					formatVersion,
					entries: [bo],
				})
				await h.call('crew.start', { workId })
				await entered.promise
				const stop = h.call('crew.stop', { workId })
				try {
					await expect
						.poll(
							() =>
								p.database
									.prepare('SELECT manual_stop FROM work WHERE work_id=?')
									.get(workId)?.manual_stop,
						)
						.toBe(1)
				} finally {
					release.resolve()
				}
				await stop
				const initial = listAssetCandidates(p, workId, assetId)
				expect(initial).toMatchObject([
					{ state: 'pending', inspectionSummary: null },
				])
				await h.restart()
				await h.call('crew.resume', { workId })
				await h.idle()
				expect(p.store.getChapter(workId, chapterId)?.published).toBe(true)
				expect(listAssetCandidates(p, workId, assetId)).toMatchObject([
					{ candidateId: initial[0].candidateId, state: 'adopted' },
				])
				expect(images).toHaveLength(1)
			},
			(p, _, mode) => {
				entered = Promise.withResolvers<void>()
				release = Promise.withResolvers<void>()
				const transport = artTransport(p, mode, () => 'draw', undefined, true)
				images = transport.requests
				return {
					imageEngine: transport.imageEngine,
					offlineTurn: offlineOutfitTurn,
					beforeModel: async (_, role) => {
						if (role === 'art_supervisor') {
							entered.resolve()
							await release.promise
						}
					},
				}
			},
		)
	})

	it.each([false, true])(
		'造型同次多图：只验收首图，创作者仍能选用同次未验收候选（监修退满：%s）',
		async (reject) => {
			await replayScenario(
				async (h, p) => {
					await plan(h, p, { paint: false, inspect: true })
					await h.call('workflow.update', {
						workId,
						scopeKind: 'work',
						steps: [
							...noChapterModel,
							{
								stepId: 'outline',
								role: 'archivist',
								enabled: true,
								gate: 'auto',
							},
							{
								stepId: 'first_chapter_visual',
								role: 'painter',
								enabled: true,
								gate: 'auto',
								maxRetries: 1,
								confirmCharacters: true,
							},
						],
					})
					await p.write(projectFiles.character({ level: 'series' }, 'bo'), {
						formatVersion,
						entries: [bo],
					})
					await start(h)
					const item = await h.item()
					const view = await h.call('canvas.get', {
						workId,
						itemId: item.itemId,
					})
					const part = view.requiredParts?.find((p) => p.partId === item.partId)
					const inspection = reject ? 'failed' : 'passed'
					expect(part).toMatchObject({ status: 'ready', inspection })
					expect(part?.candidates).toHaveLength(reject ? 4 : 2)
					const pick = part?.candidates.at(-1)
					const primary = part?.candidates.at(-2)
					assert(pick && primary && item.decisionRef)
					expect(primary.inspection).toBe(inspection)
					if (reject) expect(primary.note).toContain('发色偏浅')
					expect(pick.inspection).toBe('pending')
					expect(pick.note).toBeUndefined()
					expect(pick.cachePath).toBeTruthy()
					await h.call(
						'session.proposal.resolve',
						bindDecision(item.decisionRef, {
							assetId: pick.assetId,
							candidateId: pick.candidateId,
							styleRef: part?.styleRef,
						}),
					)
					await h.idle()
					const candidates = listAssetCandidates(p, workId, pick.assetId)
					expect(candidates.filter((c) => c.state === 'adopted')).toMatchObject(
						[{ candidateId: pick.candidateId, inspectionSummary: null }],
					)
					expect(
						p.database
							.prepare(
								"SELECT candidate_id FROM asset_attempt WHERE asset_id=? AND status='adopted'",
							)
							.all(pick.assetId),
					).toEqual([{ candidate_id: primary.candidateId }])
				},
				(p, _, mode) => {
					const { imageEngine } = artTransport(
						p,
						mode,
						() => 'draw',
						undefined,
						true,
					)
					return {
						imageEngine: {
							...imageEngine,
							async renderImage(req) {
								const result = await imageEngine.renderImage(req)
								return {
									...result,
									additionalImages: [
										await sharp(result.bytes)
											.negate({ alpha: false })
											.png()
											.toBuffer(),
									],
								}
							},
						},
						offlineTurn(n, raw) {
							const check = JSON.stringify(
								JSON.parse(raw).messages.at(-1),
							).match(/验收资产「([^」]+)」的候选版本「([^」]+)」/)
							return reject && check
								? kernelSse('art_inspect', {
										assetId: check[1],
										versionId: check[2],
										verdict: 'reject',
										scores: { ...PASS_SCORES, anchors: 0.3 },
										styleItems: PASS_STYLE_ITEMS,
										failedChecks: ['anchors'],
										feedback: '发色偏浅，请加深。',
									})
								: offlineOutfitTurn(n, raw)
						},
					}
				},
			)
		},
	)

	it.each([
		{ scenario: '技术检查退过的图不送监修，自动重画一张', always: false },
		{ scenario: '技术检查一直不过，也把画好的图交给创作者选', always: true },
	])('$scenario', async ({ always }) => {
		await replayScenario(
			async (h, p) => {
				await plan(h, p, { paint: false, inspect: true })
				await h.call('workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						...noChapterModel,
						{
							stepId: 'outline',
							role: 'archivist',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'first_chapter_visual',
							role: 'painter',
							enabled: true,
							gate: 'auto',
							maxRetries: 1,
							confirmCharacters: true,
						},
					],
				})
				await p.write(projectFiles.character({ level: 'series' }, 'bo'), {
					formatVersion,
					entries: [bo],
				})
				await start(h)
				const item = await h.item()
				const view = await h.call('canvas.get', { workId, itemId: item.itemId })
				const part = view.requiredParts?.find((p) => p.partId === item.partId)
				expect(part).toMatchObject({
					status: 'ready',
					inspection: always ? 'failed' : 'passed',
				})
				expect(part?.candidates).toHaveLength(always ? 2 : 1)
			},
			() => {
				let drawn = 0
				return {
					imageEngine: {
						async renderImage({ width, height }) {
							const cropped = always || drawn === 0
							drawn += 1
							const input = {
								create: {
									width: Math.floor(width / 2),
									height: Math.floor(height * 0.8),
									channels: 4 as const,
									background: '#598db7',
								},
							}
							const bytes = await sharp({
								create: {
									width,
									height,
									channels: 4,
									background: '#00000000',
								},
							})
								.composite([{ input, gravity: cropped ? 'north' : 'south' }])
								.png()
								.toBuffer()
							return { bytes, mimeType: 'image/png' }
						},
					},
					offlineTurn: offlineOutfitTurn,
				}
			},
		)
	})

	it.each([
		{ scenario: '逐项人工选择，重启不重画', manual: true, cast: true },
		{ scenario: '全自动仍生产、监修和采用', manual: false, cast: true },
		{ scenario: '没有首章主要角色，直接继续', manual: true, cast: false },
		{ scenario: '空设定集无造型任务', manual: true, cast: false, empty: true },
		{
			scenario: '主要角色只有事件造型，不等立绘确认',
			manual: true,
			cast: false,
			seated: true,
		},
	])('$scenario', async ({ manual, cast, empty, seated }) => {
		let images: string[]
		await replayScenario(
			async (h, p) => {
				await plan(h, p, { paint: false, inspect: true })
				if (manual)
					await h.call('workflow.update', {
						workId,
						scopeKind: 'work',
						steps: [
							...noChapterModel,
							{
								stepId: 'outline',
								role: 'archivist',
								enabled: true,
								gate: 'auto',
							},
							{
								stepId: 'first_chapter_visual',
								role: 'painter',
								enabled: true,
								gate: 'auto',
								confirmCharacters: true,
							},
							{
								stepId: 'ch1_playtest',
								role: 'producer',
								enabled: true,
								gate: 'auto',
							},
						],
					})
				const scope = { level: 'work', volumeId, workId } as const
				if (seated)
					await p.write(projectFiles.character(scope, 'guest'), {
						formatVersion,
						entries: [
							{
								id: 'guest',
								name: '来客',
								major: true,
								aliases: [],
								status: 'confirmed',
								costumes: [
									{ id: 'wrap', description: '旧毯', eventOnly: true },
								],
							},
						],
					})
				for (const person of empty ? [] : firstChapterCast(cast))
					await p.write(projectFiles.character(scope, person.id), {
						formatVersion,
						entries: [person],
					})
				const writes = vi.spyOn(DomainProject.prototype, 'writeFile')
				try {
					await start(h)
					if (cast) {
						const snapshots = writes.mock.calls.filter(([path]) =>
							path.includes('/inputs/image-style/'),
						)
						expect(snapshots).toHaveLength(1)
					}
				} finally {
					writes.mockRestore()
				}
				const ids = cast
					? [
							'bo/default/neutral',
							'xiaoman/coat/neutral',
							'xiaoman/shirt/neutral',
						]
					: []
				const portraits = () =>
					p.store.listAssets(workId, { kind: 'character' })
				expect(
					portraits()
						.map((a) => a.assetId)
						.sort(),
				).toEqual(ids)
				expect(images).toHaveLength(ids.length)
				if (manual && cast) {
					const gate = await h.item()
					const view = await h.call('canvas.get', {
						workId,
						itemId: gate.itemId,
					})
					const parts =
						view.requiredParts?.filter((p) => p.kind === 'outfit') ?? []
					expect(new Set(parts.map((p) => p.proposalId)).size).toBe(ids.length)
					expect(parts.map((p) => p.target.id).sort()).toEqual(ids)
					expect(
						p.database
							.prepare(
								"SELECT status FROM asset_attempt WHERE usage='choose_outfit'",
							)
							.all(),
					).toEqual(ids.map(() => ({ status: 'candidate' })))
					for (const part of parts) {
						expect(part.status).toBe('ready')
						expect(part.inspection).toBe('passed')
						expect(part.candidates).toHaveLength(1)
					}
					expect(
						portraits().every(
							(a) => a.status === 'pending' && !a.currentContent,
						),
					).toBe(true)
					for (const [index, id] of ids.entries()) {
						expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
						await h.call('crew.overview', { workId })
						const next = await h.item()
						const part = await acceptVisual(h.call, next)
						expect(part.target.id).toBe(id)
						await h.idle()
						expect(portraits().filter((a) => a.currentContent)).toHaveLength(
							index + 1,
						)
						if (index === 0) await h.restart()
					}
				}
				expect(p.store.getChapter(workId, chapterId)?.published).toBe(true)
				expect((await h.call('crew.items', { workId })).actionableCount).toBe(0)
				expect(
					p.database.prepare('SELECT status FROM asset_attempt').all(),
				).toEqual(ids.map(() => ({ status: 'adopted' })))
				const style = p.store.getAsset(workId, 'main_visual')?.currentContent
				expect(style).toBeTruthy()
				for (const asset of portraits()) {
					expect(asset.status).toBe('drawn')
					expect(asset.metadata.styleRef).toEqual(style)
					expect(listAssetCandidates(p, workId, asset.assetId)).toMatchObject([
						{ state: 'adopted', styleRef: style },
					])
				}
				expect(images).toHaveLength(ids.length)
			},
			(p, _, mode) => {
				const transport = artTransport(p, mode, () => 'draw', undefined, true)
				images = transport.requests
				return {
					imageEngine: transport.imageEngine,
					offlineTurn: offlineOutfitTurn,
				}
			},
		)
	})
})

it.each([false, true])(
	'跨造型基准图按绘制前的内容校验，绘制时换图=%s',
	async (changed) => {
		const project = await createFixtureProject('outfit-reference')
		const session = project.store.createSession({
			workId: WORK_ID,
			role: 'painter',
			anchorKind: 'style',
			anchorId: WORK_ID,
			title: '造型参考',
			origin: 'pipeline',
		})
		const baseAssetId = 'jiang_xiaoman/default/neutral'
		const assetId = 'jiang_xiaoman/coat/neutral'
		const scope = { workId: WORK_ID, volumeId: VOLUME_ID }
		const replace = async (width: number) =>
			replaceAssetWithLocalUpload(project, {
				...scope,
				kind: 'character',
				assetId: baseAssetId,
				targetRevision:
					project.store.getAsset(WORK_ID, baseAssetId)?.revision ?? 0,
				metadata: { characterId: 'jiang_xiaoman', outfitId: 'default' },
				imageData: await makeTransparentSpritePng(width),
			})
		const base = await replace(256)
		const bytes = await project.readFile(base.currentContent.path)
		const { referenceLimit } = resolveImageCapabilities(
			undefined,
			'gemini-2.5-flash-image',
		)
		expect(referenceLimit).toBe(3)
		const styles = [1, 2, 3].map((i) => ({
			path: `references/style-${i}.png`,
			description: `画风${i}`,
			assetType: 'sprite' as const,
		}))
		for (const ref of styles)
			await project.writeFile(ref.path, await makeOpaquePng())
		await project.write(projectFiles.style({ level: 'work', ...scope }), {
			formatVersion,
			entries: [
				{
					id: 'style_volume1',
					status: 'confirmed',
					description: '水彩',
					references: styles,
				},
			],
		})
		let received = false
		let roles: string[] = []
		let compiled = ''
		const painter = makeTools(project, 'painter', session.sessionId, {
			async getReferenceLimit() {
				return referenceLimit
			},
			async renderImage({ references, prompt }) {
				roles = references.map((r) => r.role)
				compiled = prompt
				received = references
					.slice(0, referenceLimit)
					.some((r) => r.role === 'identity' && bytes.equals(r.bytes))
				if (changed) await replace(260)
				return {
					bytes: await makeTransparentSpritePng(),
					mimeType: 'image/png',
				}
			},
		})
		const result = await painter.exec('art_paint', {
			assetId,
			baseAssetId,
			kind: 'character',
			subject: '江小满穿冬衣',
			pose: '正面站立',
			mood: '平静',
		})
		expect(result.isError, readFirstText(result)).toBeFalsy()
		const [candidate] = listAssetCandidates(project, WORK_ID, assetId)
		expect(candidate.baseAssetId).toBe(baseAssetId)
		expect(candidate.baseRef?.contentId).toBe(base.currentContent.contentId)
		expect(received).toBe(true)
		expect(roles).toEqual(['style', 'style', 'identity'])
		expect(compiled).toContain(
			`Image 3 is the ${baseAssetId} identity reference`,
		)
		const dir = `volumes/${VOLUME_ID}/works/${WORK_ID}/inputs/image-style`
		const files = await readdir(join(project.root, dir))
		expect(files).toHaveLength(1)
		const snapshot = JSON.parse(
			(await project.readFile(`${dir}/${files[0]}`)).toString('utf8'),
		)
		expect(
			snapshot.references.map((r: { source: string }) => r.source),
		).toEqual(styles.slice(0, 2).map((r) => r.path))
		if (!candidate.baseRef) throw new Error('缺少参考快照')
		expect((await project.readFile(candidate.baseRef.path)).equals(bytes)).toBe(
			true,
		)
		const adopt = adoptFormalAssetCandidate(project, {
			...scope,
			assetId,
			candidateId: readVersionId(result),
		})
		if (changed) await expect(adopt).rejects.toThrow(/基准图已变/)
		else
			await expect(adopt).resolves.toMatchObject({
				asset: { assetId, status: 'drawn' },
			})
	},
)

it('跨造型重画指定候选时基准与候选优先于画风占位，必选超限在发请求前失败', async () => {
	const project = await createFixtureProject('outfit-candidate-priority')
	const session = project.store.createSession({
		workId: WORK_ID,
		role: 'painter',
		anchorKind: 'style',
		anchorId: WORK_ID,
		title: '造型参考',
		origin: 'pipeline',
	})
	const baseAssetId = 'jiang_xiaoman/default/neutral'
	const assetId = 'jiang_xiaoman/coat/neutral'
	const scope = { workId: WORK_ID, volumeId: VOLUME_ID }
	const base = await replaceAssetWithLocalUpload(project, {
		...scope,
		kind: 'character',
		assetId: baseAssetId,
		targetRevision: project.store.getAsset(WORK_ID, baseAssetId)?.revision ?? 0,
		metadata: { characterId: 'jiang_xiaoman', outfitId: 'default' },
		imageData: await makeTransparentSpritePng(256),
	})
	const baseBytes = await project.readFile(base.currentContent.path)
	const { referenceLimit } = resolveImageCapabilities(
		undefined,
		'gemini-2.5-flash-image',
	)
	expect(referenceLimit).toBe(3)
	const styles = [1, 2, 3].map((i) => ({
		path: `references/style-${i}.png`,
		description: `画风${i}`,
		assetType: 'sprite' as const,
	}))
	for (const ref of styles)
		await project.writeFile(ref.path, await makeOpaquePng())
	await project.write(projectFiles.style({ level: 'work', ...scope }), {
		formatVersion,
		entries: [
			{
				id: 'style_volume1',
				status: 'confirmed',
				description: '水彩',
				references: styles,
			},
		],
	})
	const sent: { path: string; role: string; bytes: Buffer }[][] = []
	const prompts: string[] = []
	const painter = makeTools(project, 'painter', session.sessionId, {
		async getReferenceLimit() {
			return referenceLimit
		},
		async renderImage({ references, prompt }) {
			sent.push(references.map((r) => ({ ...r })))
			prompts.push(prompt)
			return {
				bytes: await makeTransparentSpritePng(),
				mimeType: 'image/png',
			}
		},
	})
	const paintArgs = {
		assetId,
		baseAssetId,
		kind: 'character',
		subject: '江小满穿冬衣',
		pose: '正面站立',
		mood: '平静',
	}
	const first = await painter.exec('art_paint', paintArgs)
	expect(first.isError, readFirstText(first)).toBeFalsy()
	const [selected] = listAssetCandidates(project, WORK_ID, assetId)
	const frozenInput = {
		assetId,
		baseAssetId,
		sourceCandidateId: selected.candidateId,
		description: '按指定候选重画',
		usage: 'redraw',
		planRevision: 'test',
		upstreamResultRefs: [],
	}
	const attempt = createAttempt(project, {
		workId: WORK_ID,
		assetId,
		sessionId: session.sessionId,
		input: frozenInput,
	})
	const result = await duringAttempt(
		project,
		attempt,
		new AbortController(),
		() => painter.exec('art_paint', paintArgs),
	)
	expect(result.isError, readFirstText(result)).toBeFalsy()
	// 必选基准与选定候选占满后只剩一个画风位；实际送绘的候选路径与基准字节一致。
	const last = sent.at(-1) ?? []
	expect(last.map((r) => r.role)).toEqual(['style', 'identity', 'identity'])
	expect(last[0].path).toBe(styles[0].path)
	expect(last.some((r) => r.path === selected.filePath)).toBe(true)
	expect(last.some((r) => baseBytes.equals(r.bytes))).toBe(true)
	expect(prompts.at(-1)).toContain('Image 3 is the 选中的原候选')
	// 尝试冻结的快照即实际送绘的画风参考，只剩第一张。
	const snapshotRef = getAttempt(project, WORK_ID, attempt.attemptId).input
		.styleSnapshotRef
	if (!snapshotRef) throw new Error('缺少画风快照')
	const snapshot = JSON.parse(
		(await project.readFile(snapshotRef.path)).toString('utf8'),
	)
	expect(snapshot.references.map((r: { source: string }) => r.source)).toEqual([
		styles[0].path,
	])
	// 指定参考附件使必选超出上限时，不得发出图片请求。
	const imageData = await makeOpaquePng()
	const refs = await Promise.all(
		['face-a.png', 'body-a.png'].map((filename) =>
			uploadAssetReference(project, {
				...scope,
				assetId,
				filename,
				imageData,
				targetRevision: project.store.getAsset(WORK_ID, assetId)?.revision ?? 0,
			}),
		),
	)
	await expect(
		duringAttempt(
			project,
			createAttempt(project, {
				workId: WORK_ID,
				assetId,
				sessionId: session.sessionId,
				input: {
					...frozenInput,
					referenceIds: refs.map((r) => r.referenceId),
				},
			}),
			new AbortController(),
			() => painter.exec('art_paint', paintArgs),
		),
	).rejects.toThrow(/参考上限/)
	expect(sent).toHaveLength(2)
})
