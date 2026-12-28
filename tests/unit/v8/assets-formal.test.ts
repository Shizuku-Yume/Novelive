import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { openPackage } from '@novelive/format/package/codec'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	type CreatorRuntime,
	createCreatorRuntime,
} from '../../../packages/creator/src/app/host'
import type {
	BibleAssetDto,
	Command,
	CommandInput,
	CommandOutput,
	ContentRef,
	CreatorFrame,
} from '../../../packages/creator/src/contract'
import { createArtDirectTool } from '../../../packages/creator/src/crew/tools/art/direct'
import { wornLooks } from '../../../packages/creator/src/crew/tools/art/figures'
import { compileArtPrompt } from '../../../packages/creator/src/crew/tools/art/prompt'
import { findOrCreateAssetSessions } from '../../../packages/creator/src/crew/workflow/asset-pool'
import { adoptApprovedCandidate } from '../../../packages/creator/src/crew/workflow/asset-pool/adoption'
import { fallbackToPlaceholder } from '../../../packages/creator/src/crew/workflow/asset-pool/placeholder'
import {
	assetBrief,
	directBrief,
} from '../../../packages/creator/src/crew/workflow/steps/brief'
import {
	collectPendingChapterAssets,
	collectPendingInitialVisualTasks,
} from '../../../packages/creator/src/crew/workflow/steps/helpers'
import {
	createAssetCandidateGroup,
	DomainProject,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain'
import { initialOutfits } from '../../../packages/creator/src/domain/gates'
import { publishChapter } from '../../../packages/creator/src/domain/publication'
import {
	exportProject,
	previewExport,
} from '../../../packages/creator/src/share/project'
import { imageSmokeConfig } from '../../fixtures/image-models/smoke-config'
import { createTestCipher } from '../../fixtures/test-cipher'
import { requireFormalWrite } from '../../fixtures/v8-k6'
import {
	scope,
	series,
	volume,
	work,
	workA,
	workB,
} from '../../fixtures/work-packages/series'

const { volumeId } = scope
const day = 'courtyard/day'
const night = 'courtyard/night'
const coat = 'rin/coat'
const chapterId = 'ch-1'
const signal = new AbortController().signal
let root: string
let project: DomainProject
let runtime: CreatorRuntime
let frames: CreatorFrame[]

function call<K extends Command>(name: K, input: CommandInput<K>) {
	return runtime.registry.run(name, input, signal) as Promise<CommandOutput<K>>
}

function png(color: string) {
	return sharp({
		create: { width: 32, height: 24, channels: 4, background: color },
	})
		.png()
		.toBuffer()
}

function hash(bytes: Uint8Array) {
	return createHash('sha256').update(bytes).digest('hex')
}

async function recordedImage() {
	// 以仓库录制的图片响应作为真实候选输入，走配置、SDK、回放和缓存交付。
	await call('config.update', {
		models: {
			image: imageSmokeConfig('https://relay.invalid', 'offline-placeholder'),
		},
	})
	const { generate } = await call('model.testImage', {})
	if (!generate.ok) throw new Error(generate.error.message)
	return readFile(join(runtime.cacheDir, generate.path))
}

function replace(
	workId: string,
	assetId: string,
	image: Buffer,
	targetRevision: number,
) {
	return call('bibleAssets.replaceUpload', {
		workId,
		assetId,
		targetRevision,
		kind: assetId === coat ? 'character' : 'location',
		anchorId: assetId === coat ? 'rin' : 'courtyard',
		dataBase64: image.toString('base64'),
	}).then(requireFormalWrite)
}

function readGroup(groupId: string) {
	return call('bibleAssets.candidateGroup', { workId: workA, groupId })
}

async function readAsset(assetId: string, workId = workA) {
	const result = await call('bibleAssets.get', { workId, assetId })
	if (!result.asset) throw new Error('没有读取到指定素材。')
	return { ...result, asset: result.asset }
}

function changes() {
	return frames.flatMap((frame) =>
		frame.type === 'event' && frame.envelope.event.type === 'asset.changed'
			? [frame.envelope.event.payload]
			: [],
	)
}

async function imageChanges(sessionId: string) {
	const { entries } = await call('session.get', { workId: workA, sessionId })
	return entries.flatMap(({ card }) =>
		card?.change?.kind === 'image' ? [card.change] : [],
	)
}

async function smallImageSnapshot(bytes: Uint8Array) {
	// 32×24 小图无需缩放，卡片内容应来自当时的正式文件，不是可变路径。
	const preview = await sharp(bytes).webp().toBuffer()
	return `data:image/webp;base64,${preview.toString('base64')}`
}

async function checkFormal(asset: BibleAssetDto, expected: Buffer) {
	const bytes = await project.readFile(asset.filePath)
	expect((await sharp(bytes).metadata()).format).toBe('webp')
	expect(hash(bytes)).toBe(hash(expected))
	expect(asset.currentContent).toMatchObject({
		contentId: hash(bytes),
		path: asset.filePath,
	})
	const registered = await project.read(projectFiles.assetRegistry(scope))
	expect(
		registered.entries.find((entry) => entry.id === asset.assetId),
	).toMatchObject({
		id: asset.assetId,
		path: asset.filePath,
		status: 'drawn',
		type: asset.kind,
	})
	const player = await call('production.resolveAsset', {
		workId: asset.workId,
		assetId: asset.assetId,
	})
	if (!player) throw new Error('播放器未解析已采用的素材')
	expect(hash(await readFile(join(runtime.cacheDir, player.cachePath)))).toBe(
		hash(bytes),
	)
}

function variant(
	groupId: string,
	baseRef: ContentRef,
	imageData: Buffer,
	styleRef: ContentRef | null = null,
) {
	return registerPainterCandidate(project, {
		workId: workA,
		volumeId,
		assetId: night,
		kind: 'variant',
		baseAssetId: day,
		groupId,
		baseRef,
		styleRef,
		imageData,
		inspectionSummary: '画面符合要求',
	})
}

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', 'strict')
	vi.stubEnv('NL_CASSETTE_DIR', 'tests/fixtures/cassettes')
	root = await mkdtemp(join(tmpdir(), 'novelive-formal-assets-'))
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	project = await DomainProject.create(join(root, 'project'), {
		...series,
		formatVersion,
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		...volume,
		formatVersion,
	})
	for (const workId of [workA, workB]) {
		await project.write(projectFiles.work(volumeId, workId), {
			...work,
			formatVersion,
			workId,
			chapterIds: [chapterId],
		})
		const chapter = { volumeId, workId, chapterId }
		await project.write(projectFiles.chapter(chapter), {
			formatVersion,
			chapterId,
			title: '庭院',
			sceneIds: ['12345678'],
			paragraphIds: ['p0001'],
			cg: [],
		})
		await project.writeFile(
			projectFiles.scene(chapter, '12345678'),
			'scene 庭院\nsource p0001-p0001\n\n: 暮色落下。 #aaaa\n',
		)
		project.store.upsertWork({ volumeId, workId, title: work.title })
		project.store.upsertChapter({
			...chapter,
			title: '庭院',
			seq: 1,
			status: 'pending',
			published: false,
		})
		await writeFile(join(dataDir, 'projects', workId), project.root)
	}
	frames = []
	runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: (frame) => frames.push(frame),
	})
})

afterEach(async () => {
	await runtime.shutdown()
	project.close()
	await rm(root, { recursive: true, force: true })
	vi.unstubAllEnvs()
})

it('只在事件里披盖的衣物不排立绘，旧候选和前卷的图也不抵掉常服', async () => {
	const file = projectFiles.character({ level: 'series' }, 'rin')
	const person = {
		id: 'rin',
		name: '凛',
		aliases: [],
		status: 'confirmed' as const,
		major: true,
	}
	const wrap = { id: 'wrap', description: '灰色毛毯', eventOnly: true }
	const coat = { id: 'coat', description: '盘腿坐下时也穿的常服' }
	const chapter = project.store.getChapter(workA, chapterId)
	if (!chapter) throw new Error('缺少首章')
	const register = (look: string, initialVisual: boolean) =>
		project.store.upsertAsset({
			workId: workA,
			assetId: `rin/${look}/neutral`,
			kind: 'character',
			scopeLevel: 'work',
			scopeId: workA,
			filePath: `assets/rin/${look}.webp`,
			status: initialVisual ? 'stale' : 'drawn',
			metadata: { initialVisual },
		})
	await project.write(file, {
		formatVersion,
		entries: [{ ...person, costumes: [wrap] }],
	})
	register('wrap', true)
	register('default', true)
	expect(initialOutfits(project, workA)).toEqual({ outfits: [], missing: [] })
	expect(collectPendingInitialVisualTasks(project, workA, true)).toEqual([])
	expect(
		await collectPendingChapterAssets(project, workA, chapter, true),
	).toEqual([])
	await project.write(file, {
		formatVersion,
		entries: [{ ...person, costumes: [wrap, coat] }],
	})
	register('wrap', false)
	expect(initialOutfits(project, workA).missing).toMatchObject([
		{ characterId: 'rin', outfitId: 'coat' },
	])
	register('coat', false)
	expect(initialOutfits(project, workA)).toEqual({ outfits: [], missing: [] })
})

it('事件图可以改穿事件造型，不借舞台换装或另画一套立绘', async () => {
	const ref = { workId: workA, volumeId, chapterId }
	await project.write(projectFiles.character(scope, 'rin'), {
		formatVersion,
		entries: [
			{
				id: 'rin',
				name: '凛',
				aliases: [],
				status: 'confirmed',
				costumes: [
					{ id: 'coat', description: '深蓝色常服' },
					{ id: 'wrap', description: '灰色毛毯', eventOnly: true },
				],
			},
		],
	})
	expect(await directBrief(project, ref)).toContain('wrap（仅用于事件插画）')
	const { session } = await call('session.open', {
		workId: workA,
		role: 'director',
		anchorKind: 'chapter',
		anchorId: chapterId,
	})
	const tool = createArtDirectTool({
		project,
		workId: workA,
		volumeId,
		role: 'director',
		sessionId: session.sessionId,
	})
	const sceneId = '12345678'
	const summary = '先站在院子里，后来卧床。'
	const bad = await tool.execute('portrait', {
		chapterId,
		summary,
		scenes: [
			{
				sceneId,
				directives: [{ op: 'show', atLineId: '', asset: 'rin/wrap/neutral' }],
			},
		],
	})
	expect(bad.isError).toBe(true)
	// 旧事件立绘与新常服的简述相同，不能据此把常服自动合并到事件造型。
	project.store.upsertAsset({
		workId: workA,
		assetId: 'rin/wrap/neutral',
		kind: 'character',
		scopeLevel: 'work',
		scopeId: workA,
		filePath: 'assets/rin/wrap.webp',
		status: 'stale',
		metadata: { description: '凛的造型' },
	})
	const result = await tool.execute('event', {
		chapterId,
		summary,
		scenes: [
			{
				sceneId,
				directives: [
					{ op: 'show', atLineId: '', asset: 'rin/coat/neutral' },
					{ op: 'cg', atLineId: 'aaaa', asset: 'cg-rest' },
				],
				newAssets: [
					{
						id: 'rin/coat/neutral',
						kind: 'character',
						name: '常服',
						description: '凛的造型',
					},
					{
						id: 'cg-rest',
						kind: 'cg',
						name: '休息',
						description: '凛在床上休息。',
						characters: ['rin'],
						outfits: { rin: 'wrap' },
					},
				],
			},
		],
	})
	expect(result.isError).toBeFalsy()
	const chapter = project.store.getChapter(workA, chapterId)
	if (!chapter) throw new Error('缺少首章')
	const tasks = await collectPendingChapterAssets(project, workA, chapter, true)
	expect(tasks.map((task) => task.assetId).sort()).toEqual([
		'cg-rest',
		'rin/coat/neutral',
	])
	const cg = tasks.find((task) => task.assetId === 'cg-rest')
	if (!cg) throw new Error('没有事件图')
	const brief = await assetBrief(project, ref, cg)
	expect(brief).toContain('灰色毛毯')
	expect(brief).not.toContain('深蓝色常服')
	const { entries } = await project.read(projectFiles.character(scope, 'rin'))
	const prompt = compileArtPrompt({
		kind: 'cg',
		style: '水彩',
		description: '凛在床上休息。',
		slots: { subject: '凛', pose: '卧床', mood: '安静' },
		references: [
			{ role: 'style', path: 'style.webp', label: 'style reference' },
			{ role: 'identity', path: 'coat.webp', label: '凛 design reference' },
		],
		characters: entries,
		worn: wornLooks(cg.metadata, entries),
	})
	expect(prompt).toContain('In this scene 凛 wears: 灰色毛毯')
	expect(prompt).toContain(
		'face, hair, eye color and build from their own design reference',
	)
	expect(prompt).toContain('overrides that person’s reference for clothing')
	expect(prompt).not.toContain(
		'colors and outfit of their own design reference',
	)
	expect(prompt).not.toContain(
		'Clothing and accessories follow each design reference',
	)
})

describe('正式素材与参考资料', () => {
	it('C23：逐图核对派发依据与选择，另一目标明确放弃后才关闭候选组', async () => {
		const style = projectFiles.style(scope)
		await project.write(style, {
			formatVersion,
			entries: [{ id: 'style', status: 'confirmed', description: '水彩庭院' }],
		})
		const styleRef = {
			path: style.path,
			contentId: hash(await project.readFile(style.path)),
		}
		const { currentContent: baseRef } = await replace(
			workA,
			day,
			await png('blue'),
			0,
		)
		const { sessions } = await call('session.list', {
			workId: workA,
			role: 'painter',
			anchorKind: 'location',
			anchorId: 'courtyard',
		})
		expect(sessions).toHaveLength(1)
		expect(await imageChanges(sessions[0].sessionId)).toEqual([
			{
				kind: 'image',
				before: null,
				after: await smallImageSnapshot(await project.readFile(baseRef.path)),
			},
		])
		const groupId = createAssetCandidateGroup(project, workA, [night, coat])
		const selected = await variant(
			groupId,
			baseRef,
			await recordedImage(),
			styleRef,
		)
		const alternative = await variant(
			groupId,
			baseRef,
			await png('red'),
			styleRef,
		)
		const portrait = await registerPainterCandidate(project, {
			workId: workA,
			volumeId,
			assetId: coat,
			kind: 'character',
			groupId,
			styleRef,
			baseRef: null,
			imageData: await png('green'),
		})
		await project.write(style, {
			formatVersion,
			entries: [
				{ id: 'style', status: 'confirmed', description: '更换后的水墨风' },
			],
		})
		expect(hash(await project.readFile(style.path))).not.toBe(
			styleRef.contentId,
		)
		await expect(
			call('bibleAssets.candidateGroup', { workId: workB, groupId }),
		).rejects.toMatchObject({ code: 'not_found' })
		const candidateId = selected.candidate.candidateId
		const original = await project.readFile(selected.candidate.filePath)
		const staged = () =>
			Promise.all(
				[selected, alternative, portrait].map(({ candidate }) =>
					project.exists(candidate.filePath),
				),
			)
		expect(await staged()).toEqual([true, true, true])
		expect(await readGroup(groupId)).toMatchObject({
			workId: workA,
			groupId,
			state: 'pending',
			targets: [
				{
					assetId: night,
					decision: 'pending',
					candidates: [
						{
							candidateId,
							targetRevision: selected.asset.revision,
							state: 'pending',
							styleRef,
							baseRef,
						},
						{
							candidateId: alternative.candidate.candidateId,
							state: 'pending',
							styleRef,
							baseRef,
						},
					],
				},
				{
					assetId: coat,
					decision: 'pending',
					candidates: [
						{
							candidateId: portrait.candidate.candidateId,
							state: 'pending',
							styleRef,
							baseRef: null,
						},
					],
				},
			],
		})
		expect(
			await call('production.resolveAsset', { workId: workA, assetId: night }),
		).toBeNull()
		await expect(
			call('bibleAssets.adoptCandidate', {
				workId: workA,
				assetId: coat,
				targetRevision: portrait.asset.revision,
				candidateId,
			}),
		).rejects.toMatchObject({ code: 'not_found' })
		expect((await readAsset(night)).candidateGroupIds).toEqual([groupId])
		const adoption = {
			workId: workA,
			assetId: night,
			targetRevision: selected.asset.revision,
			candidateId,
		}
		await expect(
			call('bibleAssets.adoptCandidate', {
				...adoption,
				targetRevision: adoption.targetRevision + 1,
			}),
		).rejects.toMatchObject({ code: 'invalid_state' })
		const result = await call('bibleAssets.adoptCandidate', adoption).then(
			requireFormalWrite,
		)
		expect(result.asset).toMatchObject({
			assetId: night,
			status: 'drawn',
			baseAssetId: day,
			revision: selected.asset.revision + 1,
			currentContent: result.currentContent,
		})
		await checkFormal(result.asset, original)
		expect(await staged()).toEqual([true, true, true])
		expect(changes().filter((event) => event.assetId === night)).toEqual([
			expect.objectContaining({
				workId: workA,
				reason: 'adopted',
				revision: result.asset.revision,
			}),
		])
		expect(await readGroup(groupId)).toMatchObject({
			state: 'pending',
			targets: [
				{ assetId: night, decision: 'adopted' },
				{ assetId: coat, decision: 'pending' },
			],
		})
		expect((await readAsset(night)).candidateGroupIds).toEqual([groupId])
		expect((await readAsset(coat)).candidateGroupIds).toEqual([groupId])
		const closed = await call('bibleAssets.abandonCandidate', {
			workId: workA,
			groupId,
			assetId: coat,
		})
		expect(closed).toMatchObject({
			state: 'closed',
			targets: [
				{
					assetId: night,
					decision: 'adopted',
					candidates: [
						{ candidateId, state: 'adopted', baseRef, styleRef },
						{
							candidateId: alternative.candidate.candidateId,
							state: 'rejected',
							baseRef,
							styleRef,
						},
					],
				},
				{
					assetId: coat,
					decision: 'abandoned',
					candidates: [
						{
							candidateId: portrait.candidate.candidateId,
							state: 'rejected',
							baseRef: null,
							styleRef,
						},
					],
				},
			],
		})
		await expect(
			call('bibleAssets.adoptCandidate', {
				...adoption,
				candidateId: alternative.candidate.candidateId,
			}),
		).rejects.toMatchObject({ code: 'invalid_state' })
		expect(await readGroup(groupId)).toEqual(closed)
		expect(await staged()).toEqual([true, true, true])
		expect(hash(await project.readFile(result.asset.filePath))).toBe(
			hash(original),
		)
		const skipped = await readAsset(coat)
		expect(skipped.asset.currentContent).toBeNull()
		expect(skipped.candidateGroupIds).toEqual([groupId])
		expect(
			await call('production.resolveAsset', { workId: workA, assetId: coat }),
		).toBeNull()
	})

	it('C23：先放弃一个目标，监修采用另一个后结组，晚到的同目标候选不能覆盖它', async () => {
		const groupId = createAssetCandidateGroup(project, workA, [day, coat])
		const otherGroup = createAssetCandidateGroup(project, workA, [coat])
		const task = {
			assetId: coat,
			characterId: 'rin',
			kind: 'character' as const,
		}
		const { painterSession } = await findOrCreateAssetSessions(
			project,
			workA,
			task,
		)
		const target = {
			workId: workA,
			volumeId,
			...task,
			sessionId: painterSession.sessionId,
			styleRef: null,
			baseRef: null,
		}
		const selected = await registerPainterCandidate(project, {
			...target,
			groupId,
			imageData: await png('violet'),
		})
		const late = await registerPainterCandidate(project, {
			...target,
			groupId: otherGroup,
			imageData: await png('coral'),
		})
		expect(
			await call('bibleAssets.abandonCandidate', {
				workId: workA,
				groupId,
				assetId: day,
			}),
		).toMatchObject({
			state: 'pending',
			targets: [
				{ assetId: day, decision: 'abandoned' },
				{ assetId: coat, decision: 'pending' },
			],
		})
		const approved = {
			project,
			workId: workA,
			volumeId,
			groupId,
			task,
			dbKind: task.kind,
			versionId: selected.candidate.candidateId,
			sourcePath: selected.candidate.filePath,
			painterSession,
			promptSummary: '外套立绘',
			inspectionSummary: '角色和服饰符合设定',
		}
		const bytes = await project.readFile(approved.sourcePath)
		const adopted = await adoptApprovedCandidate(approved)
		expect(adopted).toMatchObject({
			status: 'drawn',
			revision: selected.asset.revision + 1,
		})
		expect(await readGroup(groupId)).toMatchObject({
			state: 'closed',
			targets: [
				{ assetId: day, decision: 'abandoned' },
				{ assetId: coat, decision: 'adopted' },
			],
		})
		const active = await readAsset(coat)
		expect(active.candidateGroupIds).toEqual(
			expect.arrayContaining([otherGroup, selected.candidate.groupId]),
		)
		expect(await project.exists(selected.candidate.filePath)).toBe(true)
		expect(await project.exists(late.candidate.filePath)).toBe(true)
		expect(active.asset.currentContent).toEqual(adopted?.currentContent)
		await checkFormal(active.asset, bytes)
		await expect(
			call('bibleAssets.adoptCandidate', {
				workId: workA,
				assetId: coat,
				candidateId: late.candidate.candidateId,
				targetRevision: late.candidate.targetRevision,
			}),
		).rejects.toMatchObject({ code: 'invalid_state' })
		expect(await readAsset(coat)).toEqual(active)
		expect(await imageChanges(painterSession.sessionId)).toEqual([
			{
				kind: 'image',
				before: null,
				after: await smallImageSnapshot(bytes),
			},
		])
	})

	it('S37、B13、R:612：换基准图后拒绝旧差分，参考资料不改变正式图、过期或发布', async () => {
		const base = await replace(workA, day, await png('blue'), 0)
		const firstGroup = createAssetCandidateGroup(project, workA, [night])
		const first = await variant(
			firstGroup,
			base.currentContent,
			await png('navy'),
		)
		const original = await call('bibleAssets.adoptCandidate', {
			workId: workA,
			assetId: night,
			candidateId: first.candidate.candidateId,
			targetRevision: first.asset.revision,
		}).then(requireFormalWrite)
		const ref = { workId: workA, volumeId, chapterId }
		await project.writeFile(
			projectFiles.scene(ref, '12345678'),
			'scene 庭院\nsource p0001-p0001\n\n@bg courtyard/day\n: 日光斜照。 #1111\n@bg courtyard/night\n: 暮色落下。 #aaaa\n',
		)
		const { publication } = await publishChapter(project, ref, 'production')
		expect(publication).toMatchObject({
			playable: true,
			placeholderIds: [],
			missingRefs: [],
		})
		expect(await readGroup(firstGroup)).toMatchObject({
			state: 'closed',
			targets: [{ decision: 'adopted' }],
		})
		const groupId = createAssetCandidateGroup(project, workA, [night])
		const old = await variant(groupId, base.currentContent, await png('purple'))
		const replacement = await replace(
			workA,
			day,
			await png('gold'),
			base.asset.revision,
		)
		expect(replacement.staleDependentAssetIds).toEqual([night])
		const stale = await readAsset(night)
		const registryBefore = await project.readFile(
			projectFiles.assetRegistry(scope).path,
		)
		expect(stale.asset).toMatchObject({
			status: 'stale',
			baseAssetId: day,
			currentContent: original.currentContent,
			revision: original.asset.revision + 1,
		})
		const events = changes()
		const target = {
			workId: workA,
			assetId: night,
			targetRevision: stale.asset.revision,
		}
		await expect(
			call('bibleAssets.adoptCandidate', {
				...target,
				targetRevision: old.candidate.targetRevision,
				candidateId: old.candidate.candidateId,
			}),
		).rejects.toMatchObject({
			code: 'invalid_state',
			message: expect.stringContaining('基准图'),
		})
		expect(await readGroup(groupId)).toMatchObject({
			state: 'pending',
			targets: [
				{
					assetId: night,
					decision: 'pending',
					candidates: [
						{
							candidateId: old.candidate.candidateId,
							baseRef: base.currentContent,
							state: 'pending',
						},
					],
				},
			],
		})
		const upload = {
			...target,
			filename: '夜景参考.png',
			dataBase64: (await png('orange')).toString('base64'),
		}
		await expect(
			call('bibleAssets.uploadReference', {
				...upload,
				targetRevision: old.candidate.targetRevision,
			}),
		).rejects.toMatchObject({ code: 'invalid_state' })
		expect(await readAsset(night)).toEqual(stale)
		const { reference } = await call('bibleAssets.uploadReference', upload)
		expect(reference).toMatchObject({
			filename: '夜景参考.png',
			cachePath: expect.stringMatching(/\.webp$/),
		})
		await expect(
			call('bibleAssets.adoptCandidate', {
				...target,
				candidateId: reference.referenceId,
			}),
		).rejects.toMatchObject({ code: 'not_found' })
		expect(await readAsset(night)).toEqual({
			asset: stale.asset,
			uses: stale.uses,
			variants: [],
			relations: [],
			nextCursor: null,
			candidateGroupIds: expect.arrayContaining([groupId]),
			references: [reference],
		})
		expect((await readAsset(day)).asset.currentContent).toEqual(
			replacement.currentContent,
		)
		expect(
			await project.readFile(projectFiles.assetRegistry(scope).path),
		).toEqual(registryBefore)
		expect(changes()).toEqual(events)
		const player = await call('production.playerChapter', {
			workId: workA,
			chapterId,
		})
		expect(player.registry.entries.map((entry) => entry.id).sort()).toEqual([
			day,
			night,
		])
		const active = player.registry.entries.find((entry) => entry.id === night)
		if (!active) throw new Error('可玩章缺少正式的夜景变体')
		expect(hash(await readFile(join(runtime.cacheDir, active.path)))).toBe(
			original.currentContent.contentId,
		)
		const destination = join(root, 'book.novelive')
		const preview = await previewExport({
			projectRoot: project.root,
			scope,
			includeSource: true,
		})
		expect(preview.warnings).toContainEqual(
			expect.objectContaining({
				reason: 'stale',
				workId: workA,
				assetId: night,
				chapterId,
			}),
		)
		await exportProject({ manifestId: preview.manifestId, destination })
		using archive = await openPackage(destination)
		// 新版包既保留已发布的日/夜两张，也保留替换后的正式日景；绝不携带候选或参考图。
		const paths = [...archive.entries()].filter((name) =>
			/\.(png|webp)$/.test(name),
		)
		expect(paths).toContain(replacement.asset.filePath)
		expect(
			(
				await Promise.all(
					paths.map(async (path) =>
						hash(await buffer(await archive.openEntry(path))),
					),
				)
			).sort(),
		).toEqual(
			[
				base.currentContent.contentId,
				original.currentContent.contentId,
				replacement.currentContent.contentId,
			].sort(),
		)
	})

	it('B08、S35、R:600：文件读取期间切换到同名对象，人物参考只上传到原作品', async () => {
		const chosen = {
			workId: workA,
			assetId: coat,
			filename: '立绘参考.png',
			targetRevision: 0,
		}
		const file = join(root, chosen.filename)
		await writeFile(file, await png('green'))
		await using reading = await open(file, 'r')
		const header = Buffer.alloc(8)
		expect((await reading.read(header)).bytesRead).toBe(header.length)
		const other = await replace(workB, coat, await png('azure'), 0)
		const image = Buffer.concat([header, await reading.readFile()])
		const { reference } = await call('bibleAssets.uploadReference', {
			...chosen,
			dataBase64: image.toString('base64'),
		})
		if (!reference.cachePath) throw new Error('人物参考图缺少预览')
		expect(await readFile(join(runtime.cacheDir, reference.cachePath))).toEqual(
			await sharp(image).webp({ quality: 90 }).toBuffer(),
		)
		expect(
			await call('bibleAssets.listReferences', {
				workId: workA,
				assetId: coat,
			}),
		).toEqual({ references: [reference] })
		expect(
			await call('bibleAssets.listReferences', { workId: workA, assetId: day }),
		).toEqual({ references: [] })
		expect(await readAsset(coat, workB)).toEqual({
			asset: other.asset,
			uses: [],
			variants: [],
			relations: [],
			nextCursor: null,
			candidateGroupIds: [],
			references: [],
		})
		expect((await call('bibleAssets.list', { workId: workA })).assets).toEqual(
			[],
		)
		expect(
			await call('production.resolveAsset', { workId: workA, assetId: coat }),
		).toBeNull()
		expect(
			changes().map((event) => [event.workId, event.assetId, event.reason]),
		).toEqual([[workB, coat, 'uploaded']])
	})

	it('占位补图与手动换图写入相同正式通道，过期的上传选择不能覆盖新图', async () => {
		const task = {
			assetId: day,
			locationId: 'courtyard',
			kind: 'location' as const,
		}
		const { painterSession } = await findOrCreateAssetSessions(
			project,
			workA,
			task,
		)
		await fallbackToPlaceholder({
			project,
			workId: workA,
			volumeId,
			task,
			painterSession,
			assetLabel: '庭院',
			attempts: 1,
			reason: '原图生成失败',
		})
		const placeholder = (await readAsset(day)).asset
		expect(placeholder.status).toBe('placeholder')
		const { sessionId } = painterSession
		const initial = await imageChanges(sessionId)
		expect(initial).toEqual([
			{
				kind: 'image',
				before: null,
				after: expect.stringMatching(/^data:image\/webp;base64,/),
			},
		])
		const preview = Buffer.from(initial[0].after.split(',')[1], 'base64')
		const info = await sharp(preview).metadata()
		expect(info.format).toBe('webp')
		expect(info.width).toBeLessThanOrEqual(240)
		expect(info.height).toBeLessThanOrEqual(160)
		const image = await png('teal')
		const replacement = await replace(workA, day, image, placeholder.revision)
		expect(replacement.asset).toMatchObject({
			status: 'drawn',
			revision: placeholder.revision + 1,
		})
		await checkFormal(
			replacement.asset,
			await sharp(image).webp({ quality: 90 }).toBuffer(),
		)
		const previous = await smallImageSnapshot(
			await project.readFile(replacement.asset.filePath),
		)
		const cards = await imageChanges(sessionId)
		expect(cards).toEqual([
			...initial,
			{ kind: 'image', before: initial[0].after, after: previous },
		])
		const nextImage = await png('olive')
		const final = await replace(
			workA,
			day,
			nextImage,
			replacement.asset.revision,
		)
		expect(final.asset.revision).toBe(replacement.asset.revision + 1)
		expect(final.currentContent.contentId).not.toBe(
			replacement.currentContent.contentId,
		)
		await expect(
			replace(workA, day, image, replacement.asset.revision),
		).rejects.toMatchObject({ code: 'invalid_state' })
		expect((await readAsset(day)).asset).toEqual(final.asset)
		await checkFormal(
			final.asset,
			await sharp(nextImage).webp({ quality: 90 }).toBuffer(),
		)
		expect(await imageChanges(sessionId)).toEqual([
			...cards,
			{
				kind: 'image',
				before: previous,
				after: await smallImageSnapshot(
					await project.readFile(final.asset.filePath),
				),
			},
		])
		expect(changes().map((event) => [event.reason, event.revision])).toEqual([
			['uploaded', replacement.asset.revision],
			['uploaded', final.asset.revision],
		])
	})
})
