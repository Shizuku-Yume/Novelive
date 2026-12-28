import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	EventEnvelope,
} from '../../../packages/creator/src/contract'
import { createTestCipher } from '../../fixtures/test-cipher'

async function hostTest(run: (ctx: ReturnType<typeof setup>) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), 'nl-k7-'))
	const host = setup(root)
	try {
		await run(host)
	} finally {
		await host.host.shutdown()
		await rm(root, { recursive: true, force: true })
	}
}
function setup(root: string) {
	const dataDir = join(root, 'app')
	const host = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const events: EventEnvelope['event'][] = []
	host.attachEventSink((frame) => {
		if (frame.type === 'event') events.push(frame.envelope.event)
	})
	const call = <K extends Command>(
		name: K,
		input: CommandInput<K>,
		signal = new AbortController().signal,
	) => host.registry.run(name, input, signal) as Promise<CommandOutput<K>>
	async function create(title = '庭院') {
		const sourcePath = join(root, title + '.txt')
		await writeFile(
			sourcePath,
			'第一章 雨夜\n\n灯下，雨声渐远。\n\n第二章 石桥\n\n风吹过庭院。',
		)
		const book = await call('import.file', {
			sourcePath,
			title,
			folder: root,
			encoding: 'utf-8',
		})
		if (book.status !== 'ready') throw new Error(JSON.stringify(book))
		return book
	}
	return { root, host, call, create, events, dataDir }
}

import { fileURLToPath } from 'node:url'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { collectPendingChapterAssets } from '../../../packages/creator/src/crew/workflow/steps/helpers'
import {
	createAssetCandidateGroup,
	createAttempt,
	failAttempt,
	generatePlaceholderWebp,
	insertAssetCandidate,
	replaceAssetWithLocalUpload,
	writeAssetPlaceholder,
} from '../../../packages/creator/src/domain/assets'
import { resolveInheritedBible } from '../../../packages/creator/src/domain/bible'
import { initialOutfits } from '../../../packages/creator/src/domain/gates'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	publishChapter,
	replaceSceneRefs,
} from '../../../packages/creator/src/domain/publication'
import { saveSceneScript } from '../../../packages/creator/src/domain/script'
import {
	carryEarlierVolumes,
	earlierDigests,
} from '../../../packages/creator/src/domain/series'
import {
	pictureForecast,
	savePictureForecast,
} from '../../../packages/creator/src/domain/usage'
import { createStyleLibraryStore } from '../../../packages/creator/src/style-library'
import {
	bindDecision,
	crewHarness,
	readyOutline,
	setupGate,
} from '../../fixtures/crew-decisions'
import {
	documentXml,
	paragraph,
	syntheticDocx,
} from '../../fixtures/source/docx/synthetic'
import { journeyEpub } from '../../fixtures/source/polish-journey'
import { picture } from '../../fixtures/v8-k6'

const pdf = (name: string) =>
	fileURLToPath(
		new URL('../../fixtures/source/pdf/' + name + '.pdf', import.meta.url),
	)
const body = '第一章 雨夜\n\n灯下，雨声渐远。'
it('图量基线取实际正文；目录相同但篇幅不同、换书及重开后不混用', () =>
	hostTest(async ({ root, call, create }) => {
		const sourcePath = join(root, '微光.txt')
		const inspect = async (text: string) => {
			await writeFile(sourcePath, text)
			const result = await call('import.inspect', {
				sourcePath,
				encoding: 'utf-8',
			})
			if (result.status !== 'ready') throw new Error(result.status)
			return result
		}
		const short = await inspect(body)
		expect(short.imageCount).toBe(0)
		expect(short.pictures.min).toBeGreaterThan(0)
		const long = await inspect(body + '灯下雨声。'.repeat(1200))
		expect(long.pictures.min).toBeGreaterThan(short.pictures.min)
		expect(long.pictures.max).toBeGreaterThan(short.pictures.max)
		const dense = await inspect(body + '“进门。”'.repeat(1200))
		expect(dense.pictures.max).toBeGreaterThan(long.pictures.max)
		const plain = await inspect(body + '人静'.repeat(1200))
		const punctuation = await inspect(body + '人静。'.repeat(1200))
		expect(punctuation.pictures).toEqual(plain.pictures)
		const book = await call('import.file', {
			parseRef: short.parseRef,
			title: '微光',
			folder: root,
		})
		if (book.status !== 'ready') throw new Error(book.status)
		const { workId, projectDir } = book
		const forecast = () => call('crew.pictureForecast', { workId })
		expect(await forecast()).toMatchObject({
			...short.pictures,
			initial: short.pictures,
			drawn: 0,
		})
		const other = await create()
		const input = {
			workId,
			role: 'painter',
			kind: 'image',
			model: 'offline',
			connection: 'local',
		} as const
		{
			using project = await DomainProject.open(projectDir)
			project.store.recordUsage({ ...input, requestKey: 'lost', pending: true })
			project.store.recordUsage({
				...input,
				requestKey: 'batch',
				imageCount: short.pictures.max + 1,
			})
			project.store.recordUsage({
				...input,
				requestKey: 'batch',
				imageCount: 100,
			})
		}
		expect(await forecast()).toMatchObject({
			initial: short.pictures,
			drawn: short.pictures.max + 1,
			overrun: false,
		})
		{
			using project = await DomainProject.open(projectDir)
			project.store.recordUsage({ ...input, requestKey: 'more', imageCount: 5 })
		}
		const actual = (await call('usage.workSpend', { workId })).totals.imageCount
		expect(actual).toBe(short.pictures.max + 6)
		expect(await forecast()).toMatchObject({
			drawn: actual,
			initial: short.pictures,
			overrun: true,
		})
		expect(
			await call('crew.pictureForecast', { workId: other.workId }),
		).toMatchObject({ drawn: 0, overrun: false })
	}))

it('图量：对白后穿插叙述会预留反应表情，跨段复用，导入后与首估一致', () =>
	hostTest(async ({ root, call }) => {
		const sourcePath = join(root, '灯.txt')
		const inspect = async (line: string) => {
			await writeFile(sourcePath, `第一章 灯\n\n${(line + '\n\n').repeat(100)}`)
			const result = await call('import.inspect', {
				sourcePath,
				encoding: 'utf-8',
			})
			if (result.status !== 'ready') throw new Error(result.status)
			return result
		}
		const speech = '「走吧。」'
		const prose = '他转过身，望着墙上的灯，半晌没有动。'
		const plain = await inspect(prose + speech)
		const mixed = await inspect(speech + prose)
		expect(mixed.pictures.min).toBe(plain.pictures.min + 1)
		expect(mixed.pictures.max).toBe(plain.pictures.max + 2)
		const book = await call('import.file', {
			parseRef: mixed.parseRef,
			title: '灯',
			folder: root,
		})
		if (book.status !== 'ready') throw new Error(book.status)
		const forecast = await call('crew.pictureForecast', { workId: book.workId })
		expect(forecast).toMatchObject({
			...mixed.pictures,
			initial: mixed.pictures,
		})
	}))

it('图量：相同原文的动作场面、明确为零和未知分别估算；只冻结已确认的目录', () =>
	hostTest(async ({ root, call }) => {
		const make = async (
			title: string,
			actionScenes?: number,
			splitActions = 1,
		) => {
			const sourcePath = join(root, `${title}.txt`)
			await writeFile(
				sourcePath,
				`第一章 灯\n\n天黑了。\n\n月光洒下。\n\n第二章 雾\n\n${'灯暗，雾起，风停。'.repeat(80)}`,
			)
			const book = await call('import.file', {
				sourcePath,
				title,
				folder: root,
				encoding: 'utf-8',
			})
			if (book.status !== 'ready') throw new Error(book.status)
			const { workId, projectDir } = book
			using project = await DomainProject.open(projectDir)
			const [first, chapter] = project.store.listChapters(workId)
			await readyOutline(project, workId)
			await project.write(projectFiles.skeleton(chapter.volumeId), {
				formatVersion,
				volumeId: chapter.volumeId,
				overview: '灯下',
				chapters: [
					{
						chapterId: first.chapterId,
						progress: '天黑。',
						actionScenes: splitActions,
					},
					{
						chapterId: chapter.chapterId,
						progress: '雾散。',
						...(actionScenes === undefined ? {} : { actionScenes }),
					},
				],
			})
			const decision = await setupGate(projectDir, workId, 'outline')
			const before = await pictureForecast(project, workId)
			expect(before.initialDrawn).toBe(0)
			expect(before.outline).toBeUndefined()
			const { items } = await call('bibleAssets.sourcePage', {
				workId,
				chapterId: first.chapterId,
			})
			const { baseRevisions } = await call('workflow.outline.get', { workId })
			await call('session.proposal.resolve', {
				...decision,
				selection: {
					baseRevisions,
					changes: [
						{
							kind: 'split',
							workId,
							chapterId: first.chapterId,
							newChapterId: 'moonlight',
							title: '月光',
							before: items[1].citation,
						},
					],
				},
			})
			const after = await pictureForecast(project, workId)
			expect(after.initial).toEqual(before.initial)
			expect(after.outline?.drawn).toBe(0)
			expect(after.direction).toBeUndefined()
			if (!after.outline) throw new Error('目录确认后没有保存估算')
			expect(after.outline.max).toBeLessThanOrEqual(2 * after.outline.min)
			expect(after).toMatchObject(after.outline)
			using reopened = await DomainProject.open(projectDir)
			expect(await pictureForecast(reopened, workId)).toMatchObject(
				after.outline,
			)
			return after
		}
		const quiet = await make('静景', 0)
		const action = await make('动作', 3)
		const unknown = await make('未定')
		// 第一章拆分后的旧动作数作废，未改动的第二章仍按声明区分零、未知和有动作。
		expect((await make('拆分', 0, 8)).outline).toEqual(quiet.outline)
		expect(quiet.initial).toEqual(action.initial)
		expect(action.initial).toEqual(unknown.initial)
		expect(quiet.outline?.min).toBeLessThan(unknown.outline?.min ?? 0)
		expect(unknown.outline?.min).toBeLessThan(action.outline?.min ?? 0)
	}))

it('图量：旧工程回看修订目录，不把后来画的图倒填成确认时的记录', () =>
	hostTest(async ({ create, call }) => {
		const { workId, projectDir } = await create()
		using project = await DomainProject.open(projectDir)
		await readyOutline(project, workId)
		await call(
			'session.proposal.resolve',
			await setupGate(projectDir, workId, 'outline'),
		)
		project.database
			.prepare(
				`UPDATE work SET metadata_json=json_remove(metadata_json,'$.outlinePictures','$.initialDrawn') WHERE work_id=?`,
			)
			.run(workId)
		project.store.recordUsage({
			workId,
			requestKey: 'later',
			role: 'painter',
			kind: 'image',
			connection: 'local',
			model: 'offline',
			imageCount: 7,
		})
		const { itemId } = await call('workflow.outline.propose', { workId })
		const { decisionRef } = await call('crew.item', { workId, itemId })
		if (!decisionRef) throw new Error('没有修订提案')
		const { baseRevisions, chapters } = await call('workflow.outline.get', {
			workId,
		})
		await call(
			'session.proposal.resolve',
			bindDecision(decisionRef, {
				baseRevisions,
				renames: [
					{
						workId,
						kind: 'chapter',
						id: chapters[0].chapterId,
						title: '新雨夜',
					},
				],
			}),
		)
		const current = await call('crew.pictureForecast', { workId })
		expect(current.drawn).toBe(7)
		expect(current.outline).toBeUndefined()
	}))

it('图量：分镜逐章替代目录预留，已排的地点和表情不再按全书重复预估', () =>
	hostTest(async ({ create, call }) => {
		const { workId, projectDir } = await create()
		using project = await DomainProject.open(projectDir)
		const [first] = project.store.listChapters(workId)
		const scope = { level: 'work' as const, volumeId: first.volumeId, workId }
		await project.write(projectFiles.character(scope, 'rin'), {
			formatVersion,
			entries: [
				{
					id: 'rin',
					name: '凛',
					aliases: [],
					major: true,
					status: 'confirmed',
				},
			],
		})
		await project.write(projectFiles.location(scope, 'garden'), {
			formatVersion,
			entries: [
				{
					id: 'garden',
					name: '庭院',
					description: '回廊',
					status: 'confirmed',
				},
			],
		})
		savePictureForecast(project, workId, 'outline')
		const forecast = () => call('crew.pictureForecast', { workId })
		const early = await forecast()
		expect(early.outline).toEqual({ min: early.min, max: early.max, drawn: 0 })
		for (const [assetId, kind] of [
			['garden/day', 'location'],
			['rin/default/smile', 'expression'],
		] as const) {
			project.store.upsertAsset({
				workId,
				assetId,
				kind,
				scopeLevel: 'work',
				scopeId: workId,
				filePath: `assets/${assetId}.webp`,
				metadata: { planned: true },
			})
		}
		replaceSceneRefs(project.database, first, first.revision, 'arrival', [
			{
				sceneId: 'arrival',
				assetId: 'garden/day',
				usage: 'bg',
				required: true,
			},
			{
				sceneId: 'arrival',
				assetId: 'rin/default/smile',
				usage: 'face',
				required: true,
			},
		])
		const partial = await forecast()
		// 两张已排的图替代两份预留，只减去已排完的第一章事件图。
		expect(partial.min).toBe(early.min - 1)
		project.store.recordUsage({
			workId,
			requestKey: 'rejected',
			role: 'painter',
			kind: 'image',
			connection: 'local',
			model: 'offline',
			imageCount: 2,
		})
		expect(await forecast()).toMatchObject({
			outline: early.outline,
			drawn: 2,
			min: partial.min + 2,
			max: partial.max + 2,
		})
	}))

it('图量：分镜齐备才冻结，跨场复用与底图只计一次；重排、补画、重开不回写历史', () =>
	hostTest(async ({ create, call }) => {
		const { projectDir, workId } = await create()
		const { initial } = await call('crew.pictureForecast', { workId })
		const [a, b] = (await call('crew.chapters', { workId })).rows
		const input = {
			workId,
			role: 'painter',
			kind: 'image',
			model: 'offline',
			connection: 'local',
		} as const
		{
			using project = await DomainProject.open(projectDir)
			savePictureForecast(project, workId, 'outline')
			for (const [assetId, kind, baseAssetId] of [
				['base', 'location', null],
				['dusk', 'variant', 'base'],
				['unused', 'location', null],
			] as const) {
				project.store.upsertAsset({
					workId,
					assetId,
					kind,
					baseAssetId,
					scopeId: workId,
					scopeLevel: 'work',
					filePath: `assets/${assetId}.webp`,
					metadata: { planned: true },
				})
			}
			for (const chapter of [a, b])
				replaceSceneRefs(project.database, chapter, chapter.revision, 'gate', [
					{ sceneId: 'gate', assetId: 'dusk', usage: 'bg', required: true },
				])
			await savePictureForecast(project, workId, 'direction', a.chapterId)
			expect((await pictureForecast(project, workId)).direction).toBeUndefined()
			project.store.recordUsage({
				...input,
				requestKey: 'before',
				imageCount: 3,
			})
			await replaceAssetWithLocalUpload(project, {
				workId,
				volumeId: a.volumeId,
				assetId: 'main_visual',
				kind: 'style',
				targetRevision: 0,
				imageData: await picture('#345678'),
			})
			project.database
				.prepare(
					'UPDATE chapter SET published=1 WHERE work_id=? AND chapter_id=?',
				)
				.run(workId, a.chapterId)
			await savePictureForecast(project, workId, 'direction', b.chapterId)
		}
		const frozen = await call('crew.pictureForecast', { workId })
		expect(frozen.direction).toMatchObject({ drawn: 3, min: 5 })
		expect(frozen.outline?.drawn).toBe(0)
		{
			using project = await DomainProject.open(projectDir)
			replaceSceneRefs(project.database, b, b.revision, 'gate', [])
			project.store.recordUsage({
				...input,
				requestKey: 'after',
				imageCount: initial.max + 10,
			})
			savePictureForecast(project, workId, 'outline')
			await savePictureForecast(project, workId, 'direction', b.chapterId)
		}
		using reopened = await DomainProject.open(projectDir)
		expect(await pictureForecast(reopened, workId)).toMatchObject({
			initial,
			initialDrawn: 0,
			outline: frozen.outline,
			direction: frozen.direction,
			overrun: true,
			drawn: initial.max + 13,
		})
	}))

it('实时图量与派单共用前场衣着、表情别名和底图；候选必须能接续，撤下演出不改历史', () =>
	hostTest(async ({ create, call }) => {
		const { projectDir, workId } = await create()
		using project = await DomainProject.open(projectDir)
		const [chapter, other] = project.store.listChapters(workId)
		const { volumeId, chapterId } = chapter
		const scope = { level: 'work' as const, workId, volumeId }
		await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				{
					stepId: 'first_chapter_visual',
					role: 'painter',
					gate: 'auto',
					enabled: false,
				},
			],
		})
		project.database
			.prepare(
				'UPDATE chapter SET published=1 WHERE work_id=? AND chapter_id=?',
			)
			.run(workId, other.chapterId)
		savePictureForecast(project, workId, 'outline')
		await project.write(projectFiles.chapter(chapter), {
			formatVersion,
			chapterId,
			title: chapter.title,
			sceneIds: [],
			cg: [],
			paragraphIds: ['p0001', 'p0002'],
		})
		const coat = 'ada/coat/neutral'
		const plain = 'ada/plain/neutral'
		const smile = 'ada/coat/happy'
		const pose = 'ada/coat/raised'
		for (const [assetId, baseAssetId, drawn] of [
			[plain, null, true],
			['ada/plain/smile', plain, true],
			[coat, null, false],
			[smile, coat, false],
			[pose, smile, false],
		] as const) {
			const path = `assets/${assetId}.webp`
			project.store.upsertAsset({
				workId,
				assetId,
				baseAssetId,
				kind: baseAssetId ? 'expression' : 'character',
				scopeId: workId,
				scopeLevel: 'work',
				filePath: path,
				metadata: {
					planned: true,
					chapterId: other.chapterId,
					description: '抬手',
				},
				...(drawn
					? {
							status: 'drawn',
							currentContent: { contentId: 'a'.repeat(64), path },
						}
					: {}),
			})
		}
		await project.write(projectFiles.assetRegistry(scope), {
			formatVersion,
			entries: [
				{
					id: plain,
					type: 'character',
					status: 'drawn',
					path: `assets/${plain}.webp`,
					aliases: [],
				},
				{
					id: 'ada/plain/smile',
					type: 'expression',
					status: 'drawn',
					path: 'assets/ada/plain/smile.webp',
					aliases: [],
				},
				{
					id: pose,
					type: 'expression',
					status: 'pending',
					path: `assets/${pose}.webp`,
					aliases: ['ada/coat/smile'],
				},
			],
		})
		const dress = (id: string) =>
			saveSceneScript(project, {
				ref: chapter,
				sceneId: '12345678',
				actor: 'creator',
				source: `scene 门口\nsource p0001-p0001\n\n@show ${id} left\n: 天亮了。 #0001\n@hide ada`,
			})
		const face = (cue: string) =>
			saveSceneScript(project, {
				ref: chapter,
				sceneId: '12345679',
				actor: 'creator',
				source: `scene 回廊\nsource p0002-p0002\n\n${cue}: 她回来了。 #0002`,
			})
		const compare = async (ids: string[], requests = ids.length) => {
			const tasks = await collectPendingChapterAssets(
				project,
				workId,
				chapter,
				true,
			)
			expect(tasks.map((t) => t.assetId).sort()).toEqual(ids.sort())
			const live = await call('crew.pictureForecast', { workId })
			expect(live).toMatchObject({
				drawn: 0,
				min: requests,
				max: Math.ceil(requests * 1.25),
			})
			return live
		}
		await dress(plain)
		await face('@face ada/smile\n')
		await compare([])
		// 登记了常服，但图片文件已丢失。首次发布失败也会把后场简写展开为常服。
		const failed = await publishChapter(project, chapter, 'production')
		expect(failed.changed).toBe(false)
		expect(failed.publication.missingRefs).toContain('ada/plain/smile')
		await dress(coat)
		await savePictureForecast(project, workId, 'direction', chapterId)
		const ids = [coat, smile, pose]
		const frozen = await compare(ids)
		expect(frozen.direction?.min).toBe(3)
		expect(
			project.database
				.prepare('SELECT count(*) n FROM asset_attempt WHERE work_id=?')
				.get(workId)?.n,
		).toBe(0)
		const event = (eventOnly: boolean) =>
			project.write(projectFiles.character(scope, 'ada'), {
				formatVersion,
				entries: [
					{
						id: 'ada',
						name: '阿达',
						aliases: [],
						major: false,
						status: 'confirmed',
						costumes: [{ id: 'coat', description: '大衣', eventOnly }],
					},
				],
			})
		await event(true)
		await compare([])
		await event(false)
		const base = (contentId: string) =>
			project.store.upsertAsset({
				workId,
				assetId: smile,
				kind: 'expression',
				scopeId: workId,
				scopeLevel: 'work',
				filePath: `assets/${smile}.webp`,
				status: 'drawn',
				currentContent: { contentId, path: `assets/${smile}.webp` },
			})
		const baseRef = base('b'.repeat(64)).currentContent
		const groupId = createAssetCandidateGroup(project, workId, [pose])
		const candidateId = 'pose-version'
		insertAssetCandidate(project, {
			workId,
			groupId,
			candidateId,
			assetId: pose,
			filePath: 'candidate.webp',
			targetRevision: 1,
			baseAssetId: smile,
			baseRef,
			styleRef: null,
			sessionId: null,
			promptSummary: '抬手',
			inspectionSummary: null,
			state: 'pending',
			createdAt: Date.now(),
		})
		// 对话生成的同名候选不算；只有同一要求的制作回执才允许接续。
		await compare([coat, pose])
		createAttempt(project, {
			workId,
			assetId: pose,
			groupId,
			candidateId,
			input: {
				description: '抬手',
				assetId: pose,
				usage: 'face',
				planRevision: '1',
				upstreamResultRefs: [],
			},
		})
		await compare([coat, pose], 1)
		// 旧底图还留在磁盘，但绘制队列会先替换它，不能用旧候选抵扣。
		project.store.updateAssetStatus(workId, smile, 'stale')
		await compare(ids)
		base('c'.repeat(64))
		await compare([coat, pose])
		await face('')
		await compare([coat])
		await dress(plain)
		await compare([])
		using reopened = await DomainProject.open(projectDir)
		expect(await pictureForecast(reopened, workId)).toMatchObject({
			initial: frozen.initial,
			outline: frozen.outline,
			direction: frozen.direction,
			min: 0,
		})
	}))

it('占位 CG 只为仍在用的本作失败事项预留一次补画，不会自动派单', () =>
	hostTest(async ({ create, call }) => {
		const { workId, projectDir } = await create()
		using project = await DomainProject.open(projectDir)
		const [chapter, second] = project.store.listChapters(workId)
		const { chapterId, volumeId } = chapter
		const assetId = 'cg-dawn'
		project.database
			.prepare('UPDATE chapter SET published=1 WHERE work_id=?')
			.run(workId)
		const ref = (c: typeof chapter, present: boolean) =>
			replaceSceneRefs(
				project.database,
				c,
				c.revision,
				'12345678',
				present
					? [{ sceneId: '12345678', assetId, usage: 'cg', required: false }]
					: [],
			)
		ref(chapter, true)
		ref(second, true)
		await writeAssetPlaceholder(project, {
			workId,
			volumeId,
			assetId,
			kind: 'cg',
			bytes: await generatePlaceholderWebp('cg'),
			metadata: { planned: true, chapterId },
		})
		const forecast = () => call('crew.pictureForecast', { workId })
		const before = await forecast()
		const failure = (workId: string) =>
			failAttempt(
				project,
				createAttempt(project, {
					workId,
					assetId,
					input: {
						chapterId,
						assetId,
						assetRevision: 0,
						usage: 'cg',
						description: '破晓',
						planRevision: '1',
						upstreamResultRefs: [],
					},
				}),
				'出图失败',
			)
		const other = '00000000-0000-4000-8000-000000000021'
		project.store.upsertWork({ workId: other, volumeId, title: '另一卷' })
		project.store.upsertChapter({ ...chapter, workId: other })
		await writeAssetPlaceholder(project, {
			workId: other,
			volumeId,
			assetId,
			kind: 'cg',
			bytes: await generatePlaceholderWebp('cg'),
			metadata: { planned: true, chapterId },
		})
		failure(other)
		expect(await forecast()).toEqual(before)
		failure(workId)
		const pending = await forecast()
		expect(pending.min).toBe(before.min + 1)
		expect(
			await collectPendingChapterAssets(project, workId, chapter, true),
		).toEqual([])
		ref(second, false)
		expect(await forecast()).toEqual(pending)
		ref(chapter, false)
		expect(await forecast()).toEqual(before)
	}))

it('图量：不出图的工作流各阶段为零；旧工程读数不假造历史', () =>
	hostTest(async ({ create, call }) => {
		const { workId, projectDir } = await create()
		await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: ['chapter_paint', 'first_chapter_visual'].map((stepId) => ({
				stepId,
				role: 'painter' as const,
				gate: 'auto' as const,
				enabled: false,
			})),
		})
		using project = await DomainProject.open(projectDir)
		project.database
			.prepare(
				`UPDATE work SET metadata_json=json_remove(metadata_json,'$.initialDrawn','$.initialPictures') WHERE work_id=?`,
			)
			.run(workId)
		// 即使存在不限定章节的委托，关闭绘制也不应预留请求。
		project.store.upsertAsset({
			workId,
			assetId: 'river',
			kind: 'location',
			scopeId: workId,
			scopeLevel: 'work',
			filePath: 'assets/river.webp',
		})
		const old = await pictureForecast(project, workId)
		expect(old.initialDrawn).toBeUndefined()
		expect(old.outline).toBeUndefined()
		expect(old.direction).toBeUndefined()
		expect(old).toMatchObject({ min: 0, max: 0, drawn: 0 })
		savePictureForecast(project, workId, 'outline')
		expect((await pictureForecast(project, workId)).outline).toEqual({
			drawn: 0,
			min: 0,
			max: 0,
		})
	}))

it('图量：多卷只估启动的首作，改变顺序会切换预估', () =>
	hostTest(async ({ root, call }) => {
		const short = join(root, '上卷.txt')
		const long = join(root, '下卷.txt')
		await writeFile(short, body)
		await writeFile(long, body + '灯下雨声。'.repeat(1500))
		const inspect = async (...sourcePaths: string[]) => {
			const book = await call('import.inspect', {
				sourcePath: sourcePaths[0],
				sourcePaths,
				encoding: 'utf-8',
			})
			if (book.status !== 'ready') throw new Error(book.status)
			return book
		}
		const first = await inspect(short, long)
		const reordered = await inspect(long, short)
		expect(first.pictures).toEqual((await inspect(short)).pictures)
		expect(reordered.pictures).toEqual((await inspect(long)).pictures)
		expect(first.pictures.max).toBeLessThan(reordered.pictures.max)
		const made = await call('import.file', {
			parseRef: first.parseRef,
			title: '上下卷',
			folder: root,
		})
		if (made.status !== 'ready') throw new Error(made.status)
		expect(
			(await call('crew.pictureForecast', { workId: made.workId })).initial,
		).toEqual(first.pictures)
		expect(
			(await call('crew.pictureForecast', { workId: made.workIds[1] })).initial,
		).toEqual(reordered.pictures)
	}))

it('图量：章节覆写按有效正文和分镜计数，关闭登记章不丢共用图，工作流反向开启也生效', () =>
	hostTest(async ({ root, call }) => {
		const sourcePath = join(root, '长短章.txt')
		await writeFile(sourcePath, body)
		const short = await call('import.inspect', {
			sourcePath,
			encoding: 'utf-8',
		})
		if (short.status !== 'ready') throw new Error(short.status)
		await writeFile(
			sourcePath,
			body + '\n\n第二章 归去\n\n' + '雨停了。'.repeat(2000),
		)
		const made = await call('import.file', {
			sourcePath,
			encoding: 'utf-8',
			title: '长短章',
			folder: root,
		})
		if (made.status !== 'ready') throw new Error(made.status)
		const { workId, projectDir } = made
		const [a, b] = (await call('crew.chapters', { workId })).rows
		const forecast = () => call('crew.pictureForecast', { workId })
		const paint = (enabled: boolean, chapterId?: string) =>
			call('workflow.update', {
				workId,
				scopeKind: chapterId ? 'chapter' : 'work',
				scopeId: chapterId ?? workId,
				steps: [
					{ stepId: 'chapter_paint', role: 'painter', gate: 'auto', enabled },
				],
			})
		const before = await forecast()
		await paint(false, b.chapterId)
		expect(await forecast()).toMatchObject({
			...short.pictures,
			initial: before.initial,
		})
		await paint(false)
		const setup = await forecast()
		expect(setup.max).toBeLessThan(short.pictures.max)
		await paint(true, a.chapterId)
		expect(await forecast()).toMatchObject(short.pictures)
		using project = await DomainProject.open(projectDir)
		for (const id of ['shared', 'other'])
			project.store.upsertAsset({
				workId,
				assetId: id,
				kind: 'location',
				scopeLevel: 'work',
				scopeId: workId,
				filePath: `assets/${id}.webp`,
				metadata: { chapterId: b.chapterId, planned: true },
			})
		for (const chapter of [a, b]) {
			const ids = chapter === a ? ['shared'] : ['shared', 'other']
			replaceSceneRefs(
				project.database,
				chapter,
				chapter.revision,
				'scene',
				ids.map((assetId) => ({
					sceneId: 'scene',
					assetId,
					usage: 'bg',
					required: true,
				})),
			)
		}
		expect(await forecast()).toMatchObject({
			min: setup.min + 1,
			initial: before.initial,
		})
		await paint(true, b.chapterId)
		expect(await forecast()).toMatchObject({ min: setup.min + 2 })
		await paint(false, b.chapterId)
		await paint(false, a.chapterId)
		expect(await forecast()).toEqual(setup)
	}))

it('图量：仅定调的预设不计章节绘制，切回全自动保留初估', () =>
	hostTest(async ({ root, call, create }) => {
		const seed = await create()
		const { presets } = await call('workflow.presets.list', {})
		const name = '只定调'
		await call('workflow.presets.save', {
			workId: seed.workId,
			name,
			steps: presets[0].steps.map((s) =>
				s.stepId === 'chapter_paint' ? { ...s, enabled: false } : s,
			),
		})
		const sourcePath = join(root, '河边.txt')
		await writeFile(sourcePath, body + '河边的风。'.repeat(1000))
		const parsed = await call('import.inspect', {
			sourcePath,
			encoding: 'utf-8',
		})
		if (parsed.status !== 'ready') throw new Error(parsed.status)
		const imported = await call('import.file', {
			parseRef: parsed.parseRef,
			title: '河边',
			folder: root,
			creation: { workflowPreset: name },
		})
		if (imported.status !== 'ready') throw new Error(imported.status)
		const { workId } = imported
		const initial = await call('crew.pictureForecast', { workId })
		expect(initial.max).toBeLessThan(parsed.pictures.min)
		expect(initial.min).toBeGreaterThan(0)
		await call('workflow.applyPreset', { workId, preset: 'full_auto' })
		expect(await call('crew.pictureForecast', { workId })).toMatchObject({
			...parsed.pictures,
			initial: initial.initial,
		})
	}))

it('图量按分镜的新素材和造型调整，跨场复用、现成图片不增加已画', () =>
	hostTest(async ({ create, call }) => {
		const { projectDir, workId } = await create()
		using project = await DomainProject.open(projectDir)
		const forecast = () => call('crew.pictureForecast', { workId })
		const first = (await call('crew.chapters', { workId })).rows[0]
		const ref = { workId, volumeId: first.volumeId, chapterId: first.chapterId }
		await replaceAssetWithLocalUpload(project, {
			...ref,
			assetId: 'main_visual',
			kind: 'style',
			imageData: await picture('#345678'),
			targetRevision: 0,
		})
		const scene = (sceneId: string, assetId: string) =>
			replaceSceneRefs(project.database, ref, first.revision, sceneId, [
				{ sceneId, assetId, usage: 'bg', required: true },
			])
		scene('gate', 'garden')
		const before = await forecast()
		scene('return', 'garden')
		expect(await forecast()).toEqual(before)
		scene('bridge', 'river')
		// 撤销登记或未登记的编号没有可派发的任务。
		expect(await forecast()).toEqual(before)
		project.store.upsertAsset({
			workId,
			assetId: 'river',
			kind: 'location',
			scopeLevel: 'work',
			scopeId: workId,
			filePath: 'assets/river.webp',
			metadata: { planned: true },
		})
		const added = await forecast()
		expect(added.min).toBe(before.min + 1)
		project.store.upsertAsset({
			workId,
			assetId: 'river',
			kind: 'location',
			scopeLevel: 'work',
			scopeId: workId,
			filePath: 'assets/river.webp',
			status: 'drawn',
			currentContent: { contentId: 'a'.repeat(64), path: 'assets/river.webp' },
		})
		expect(await forecast()).toEqual(before)
		await project.write(
			projectFiles.character(
				{ level: 'work', workId, volumeId: first.volumeId },
				'rin',
			),
			{
				formatVersion,
				entries: [
					{
						id: 'rin',
						name: '小凛',
						aliases: [],
						status: 'confirmed',
						major: true,
						costumes: [
							{ id: 'coat', description: '风衣' },
							{ id: 'dress', description: '白裙' },
						],
					},
				],
			},
		)
		expect(await forecast()).toMatchObject({
			drawn: 0,
			min: before.min + 2,
			initial: before.initial,
		})
	}))
async function epub() {
	return syntheticDocx({
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		'book.opf':
			'<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>海边</dc:title><dc:creator>云</dc:creator><dc:language>zh-CN</dc:language></metadata><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="body"/></spine></package>',
		'body.xhtml':
			'<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章 海边</h1><p>灯下，雨声渐远。</p></body></html>',
	})
}
it('C05 / S11 / S12 / R:598 五格式真实解析、作者与总量；扫描 PDF 和多候选编码不建档', () =>
	hostTest(async ({ root, call }) => {
		const rows = [
			['txt', body, 'txt', null, 0],
			[
				'md',
				'---\ntitle: 庭院\nauthor: 雨\nlang: ja\n---\n# 雨夜\n正文。',
				'markdown',
				'雨',
				0,
			],
			[
				'docx',
				await syntheticDocx({
					'word/document.xml': documentXml(paragraph('灯下，雨声渐远。')),
					'docProps/core.xml':
						'<props xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>庭院</dc:title><dc:creator>樱</dc:creator></props>',
				}),
				'docx',
				'樱',
				0,
			],
			['pdf', await readFile(pdf('sparse-folios')), 'pdf', null, 0],
			['epub', await epub(), 'epub', '云', 0],
			['epub', await journeyEpub(), 'epub', null, 2],
		] as const
		for (const [
			index,
			[ext, bytes, format, author, imageCount],
		] of rows.entries()) {
			const sourcePath = join(root, '源' + index + '.' + ext)
			await writeFile(sourcePath, bytes)
			const inspected = await call('import.inspect', { sourcePath })
			if (inspected.status !== 'ready')
				throw new Error(JSON.stringify(inspected))
			expect(inspected).toMatchObject({
				format,
				author,
				imageCount,
				encoding: expect.any(String),
				confidence: expect.any(Number),
				language: expect.any(String),
			})
			expect(inspected.title).toBeTruthy()
			expect(inspected.preview).not.toBe('')
			expect(inspected.chapterCount).toBe(
				inspected.volumes.flatMap((v) => v.chapters).length,
			)
			expect(inspected.parseRef).toMatch(/^[a-f0-9]{64}$/)
			expect(inspected).not.toHaveProperty('cover')
			expect(inspected).not.toHaveProperty('wordCount')
			if (ext === 'txt')
				expect(inspected.candidates[0]).toMatchObject({
					encoding: 'utf-8',
					confidence: 1,
				})
			if (ext === 'md') expect(inspected.language).toBe('ja')
			expect((await call('library.list', {})).works).toHaveLength(0)
			await rm(sourcePath)
			const built = await call('import.file', {
				parseRef: inspected.parseRef,
				title: '识别' + index,
				folder: root,
			})
			if (built.status !== 'ready') throw new Error(JSON.stringify(built))
			expect(built.illustrations).toHaveLength(imageCount)
			expect(built.layout.chapters).toHaveLength(inspected.chapterCount)
			expect(
				await call('import.discard', { projectDir: built.projectDir }),
			).toEqual({ discarded: true })
			expect(
				await call('import.discardParse', { parseRef: inspected.parseRef }),
			).toEqual({ discarded: true })
			await expect(
				call('import.file', {
					parseRef: inspected.parseRef,
					title: '清理后',
					folder: root,
				}),
			).rejects.toMatchObject({ code: 'not_found' })
		}
		expect(
			await call('import.inspect', { sourcePath: pdf('image-only') }),
		).toEqual({
			status: 'unsupported',
			format: 'pdf',
			reason: 'no_extractable_text',
		})
		const sourcePath = join(root, '双解.txt')
		await writeFile(sourcePath, Buffer.from('a4a4', 'hex'))
		const ambiguous = await call('import.inspect', { sourcePath })
		if (ambiguous.status !== 'encoding') throw new Error('应返回编码候选')
		expect(ambiguous.candidates.length).toBeGreaterThan(1)
		expect(
			ambiguous.candidates.reduce((n, c) => n + c.confidence, 0),
		).toBeCloseTo(1)
		expect((await call('library.list', {})).works).toHaveLength(0)
	}))
it('R:597 / R:598 / R:601 / C03 / C06 / C07 / S11 原文排序、取消和重开续办、画风参考，加入指定顺位不改变已有身份', () =>
	hostTest(async ({ root, call, host, dataDir }) => {
		const sample = await picture('steelblue')
		const styleStore = createStyleLibraryStore(join(dataDir, 'styles'))
		const style = await styleStore.create({
			name: '夏日',
			userDescription: '浅蓝光',
			adopted: [{ bytes: sample, assetType: 'cg' }],
		})
		const confirmed = style.references.find(
			(ref) => ref.sampleStatus === 'confirmed',
		)
		if (!confirmed) throw new Error('缺少已确认样本')
		const expectedSample = await readFile(
			styleStore.referenceFilePath(style.id, confirmed.file),
		)
		const [a, b, c] = ['冬', '夏', '秋'].map((name) =>
			join(root, name + '.txt'),
		)
		for (const path of [a, b, c]) await writeFile(path, body)
		const parsed = await call('import.inspect', {
			sourcePath: b,
			sourcePaths: [b, a],
			encoding: 'utf-8',
		})
		if (parsed.status !== 'ready') throw new Error('无法识别多文件')
		expect(parsed.files.map((f) => f.sourcePath)).toEqual([b, a])
		expect(parsed.chapterCount).toBe(2)
		const ideaPath = fileURLToPath(
			new URL(
				'../../fixtures/source/epub/synthetic/character.png',
				import.meta.url,
			),
		)
		const input = {
			folder: root,
			title: '四季',
			seriesId: 'seasons',
			parseRef: parsed.parseRef,
			participatesInAdaptation: false,
			creation: { adaptation: 'condensed', outputResolution: '4K' },
			visualIdea: {
				styleId: style.id,
				extraStyleText: '清透',
				references: [ideaPath],
			},
		} as const
		const controller = new AbortController()
		const stages: string[] = []
		host.attachEventSink((frame) => {
			if (
				frame.type === 'event' &&
				frame.envelope.event.type === 'import.progress'
			) {
				const stage = frame.envelope.event.payload.stage
				stages.push(stage)
				if (stage === 'copy') controller.abort()
			}
		})
		const build = {
			...input,
			visualIdea: { ...input.visualIdea, references: [ideaPath] },
		}
		await expect(
			call('import.file', build, controller.signal),
		).rejects.toMatchObject({ code: 'cancelled' })
		expect(stages).toEqual(['read', 'parse', 'build', 'copy'])
		expect(await readdir(root)).not.toContain('四季')
		await rm(a)
		await rm(b)
		await host.shutdown()
		const resumed = setup(root)
		try {
			const book = await resumed.call('import.file', build)
			if (book.status !== 'ready') throw new Error(JSON.stringify(book))
			const { workId, projectDir } = book
			expect(book.workIds).toHaveLength(2)
			expect(book.visualIdea.references).toHaveLength(1)
			expect(
				await readFile(join(projectDir, book.visualIdea.references[0])),
			).toEqual(await readFile(ideaPath))
			expect(await resumed.call('import.resume', { projectDir })).toMatchObject(
				{ workIds: book.workIds, visualIdea: book.visualIdea },
			)
			expect(await resumed.call('workSettings.get', { workId })).toMatchObject({
				settings: { adaptation: 'condensed', outputResolution: '4K' },
			})
			expect(
				(await resumed.call('workflow.outline.get', { workId })).chapters.every(
					(ch) => !ch.participatesInAdaptation,
				),
			).toBe(true)
			async function assertStyle(workId: string) {
				const selected = await resumed.call('styleLibrary.workReference', {
					workId,
				})
				expect(selected.description).toBe('浅蓝光')
				expect(selected.samples.map(({ assetType }) => assetType)).toEqual([
					'cg',
				])
				expect(
					await readFile(join(projectDir, selected.samples[0].contentRef.path)),
				).toEqual(expectedSample)
			}
			await assertStyle(workId)
			const revised = await resumed.call('import.revise', {
				projectDir,
				layout: book.layout,
				selectedIllustrations: book.selectedIllustrations,
				visualIdea: book.visualIdea,
			})
			expect(revised.status).toBe('ready')
			await assertStyle(workId)
			const target = await resumed.call('import.target', { projectDir })
			expect(target.seriesId).toBe('seasons')
			const joined = await resumed.call('import.file', {
				sourcePath: c,
				title: '秋',
				folder: root,
				encoding: 'utf-8',
				join: { projectDir, seriesId: target.seriesId },
				readingOrder: 2,
				visualIdea: { styleId: style.id, references: [] },
			})
			if (joined.status !== 'joined') throw new Error(JSON.stringify(joined))
			await assertStyle(joined.workId)
			const series = await resumed.call('crew.series', { workId })
			expect(series.volumes.map((v) => v.works.map((w) => w.workId))).toEqual([
				[book.workIds[0]],
				[joined.workId],
				[book.workIds[1]],
			])
			expect(series.volumes.map((v) => v.readingOrder)).toEqual([1, 2, 3])
			expect(series.totals).toMatchObject({ volumes: 3, works: 3, chapters: 3 })
			expect(
				series.volumes[0].works[0].chapters[0].participatesInAdaptation,
			).toBe(false)
			expect(
				series.volumes[1].works[0].chapters[0].participatesInAdaptation,
			).toBe(true)
			await expect(
				resumed.call('import.file', {
					sourcePath: c,
					title: '秋',
					folder: root,
					encoding: 'utf-8',
					join: { projectDir, seriesId: target.seriesId },
					readingOrder: 8,
				}),
			).rejects.toThrow()
			expect(await resumed.call('crew.series', { workId })).toEqual(series)
		} finally {
			await resumed.host.shutdown()
		}
	}))
it('C03 / C04 / B03 领域改名校验修订并广播，跨作角色按实际登场的 ID 去重，不按姓名或继承计数', () =>
	hostTest(async ({ root, call, create, events }) => {
		const { projectDir, workId } = await create()
		const target = await call('import.target', { projectDir })
		const joined = await call('import.file', {
			sourcePath: join(root, '庭院.txt'),
			encoding: 'utf-8',
			title: '下卷',
			folder: root,
			join: { projectDir: target.projectDir, seriesId: target.seriesId },
		})
		if (joined.status !== 'joined') throw new Error(JSON.stringify(joined))
		const initial = await call('crew.series', { workId })
		const revision = initial.volumes[0].works[0].outlineRevision
		events.length = 0
		const renamed = await call('work.rename', {
			workId,
			title: '上卷',
			expectedOutlineRevision: revision,
		})
		expect(renamed).toEqual({
			workId,
			title: '上卷',
			outlineRevision: revision + 1,
		})
		expect(events.map((e) => e.type)).toEqual(
			expect.arrayContaining(['crew.boardChanged', 'library.changed']),
		)
		await expect(
			call('work.rename', {
				workId,
				title: '过期',
				expectedOutlineRevision: revision,
			}),
		).rejects.toThrow()
		expect(
			(await call('library.list', {})).works.find((w) => w.workId === workId)
				?.title,
		).toBe('上卷')
		using project = await DomainProject.open(projectDir)
		for (const id of ['alice', 'eve'])
			await project.write(projectFiles.character({ level: 'series' }, id), {
				formatVersion,
				entries: [{ id, name: '灯', status: 'confirmed', aliases: [] }],
			})
		for (const volume of initial.volumes) {
			const w = volume.works[0]
			const ref = {
				workId: w.workId,
				volumeId: volume.volumeId,
				chapterId: w.chapters[0].chapterId,
			}
			const file = projectFiles.chapter(ref)
			await project.write(file, {
				...(await project.read(file)),
				sceneIds: ['00000001'],
			})
			await project.writeFile(
				projectFiles.scene(ref, '00000001'),
				'scene 夜\nsource p0001-p0001\n\nalice: 灯下。 #0001\nalice: 雨停。 #0002',
			)
		}
		const final = await call('crew.series', { workId })
		expect(final.title).toBe(initial.title)
		expect(final.volumes[0].title).toBe(initial.volumes[0].title)
		expect(final.volumes[0].works[0].title).toBe('上卷')
		expect(final.characters).toEqual([
			{
				characterId: 'alice',
				name: '灯',
				workIds: [workId, joined.workId],
				workCount: 2,
			},
		])
		expect(final.totals.characters).toBe(1)
	}))
it('S11 导入后真实 Creator 注册表启动目录门禁，离线录制再严格回放', () =>
	hostTest(async ({ root, create }) => {
		const { workId, projectDir } = await create('庭院')
		{
			using seed = await DomainProject.open(projectDir)
			await readyOutline(seed, workId)
		}
		for (const mode of ['record', 'strict'] as const) {
			const replayDir = join(root, mode, 'project')
			await cp(projectDir, replayDir, { recursive: true })
			using project = await DomainProject.open(replayDir)
			const h = crewHarness(root, mode, new Map([[workId, project]]))
			try {
				await h.call('crew.start', { workId })
				await h.idle()
				expect((await h.item(workId)).decisionRef.decisionKind).toBe('outline')
				expect(h.requests).toHaveLength(1)
			} finally {
				await h.shutdown()
			}
		}
	}))

it('reopens the same completed import after reconnect; another same-name import gets a numbered folder', () =>
	hostTest(async ({ root, call, host }) => {
		const sourcePath = join(root, 'recover-source.txt')
		await writeFile(sourcePath, body)
		const payload = {
			sourcePath,
			folder: root,
			title: '重连导入',
			seriesId: 'f5601bbd-d2df-491a-a909-a5506e93860c',
			encoding: 'utf-8' as const,
		}
		const first = await call('import.file', payload)
		expect(first.status).toBe('ready')
		if (first.status !== 'ready')
			throw new Error('fixture import did not complete')
		await rm(sourcePath)
		await host.shutdown()
		const reopened = setup(root)
		try {
			expect(await reopened.call('import.file', payload)).toMatchObject({
				status: 'ready',
				workIds: first.workIds,
				projectDir: first.projectDir,
			})
			await writeFile(sourcePath, body)
			expect(
				await reopened.call('import.file', {
					...payload,
					seriesId: '6d53ae10-bbfa-429a-9fbd-17f17fd5561d',
				}),
			).toMatchObject({
				status: 'ready',
				projectDir: `${first.projectDir} (2)`,
			})
			expect(
				(await reopened.call('library.list', {})).works.map(
					(work) => work.workId,
				),
			).toEqual(expect.arrayContaining(first.workIds))
		} finally {
			await reopened.host.shutdown()
		}
	}))

it('returns the same joined volume if an acknowledged join reply is requested again', () =>
	hostTest(async ({ root, call, create }) => {
		const book = await create()
		const sourcePath = join(root, 'join-again.txt')
		await writeFile(sourcePath, body)
		const target = await call('import.target', { projectDir: book.projectDir })
		const payload = {
			sourcePath,
			folder: root,
			title: '秋夜',
			seriesId: '7c4e0545-2819-4195-b311-d660ce14980d',
			encoding: 'utf-8' as const,
			join: { projectDir: target.projectDir, seriesId: target.seriesId },
		}
		const first = await call('import.file', payload)
		expect(first.status).toBe('joined')
		expect(await call('import.file', payload)).toEqual(first)
		expect((await call('library.list', {})).works).toHaveLength(2)
	}))
it('续作带上前一卷的人物、译名和正在用的立绘，之后两边各改各的；已有设定时不再带', () =>
	hostTest(async ({ root, call, create }) => {
		const { projectDir, workId } = await create()
		const target = await call('import.target', { projectDir })
		const joined = await call('import.file', {
			sourcePath: join(root, '庭院.txt'),
			encoding: 'utf-8',
			title: '下卷',
			folder: root,
			join: { projectDir: target.projectDir, seriesId: target.seriesId },
		})
		if (joined.status !== 'joined') throw new Error(JSON.stringify(joined))
		using project = await DomainProject.open(projectDir)
		const refOf = (id: string) => ({
			workId: id,
			volumeId: project.store.getWork(id)?.volumeId ?? '',
		})
		const first = refOf(workId)
		const next = refOf(joined.workId)
		const alice = projectFiles.character({ level: 'work', ...first }, 'alice')
		await project.write(alice, {
			formatVersion,
			entries: [
				{
					id: 'alice',
					name: '灯',
					status: 'confirmed',
					aliases: [],
					major: true,
					firstSeenChapter: 'ch0001',
					costumes: [
						{ id: 'coat', description: '灰外套', fromChapter: 'ch0001' },
					],
				},
			],
		})
		await project.write(projectFiles.digest(first.volumeId), {
			formatVersion,
			volumeId: first.volumeId,
			summary: '灯找到了钥匙。',
		})
		await replaceAssetWithLocalUpload(project, {
			...first,
			assetId: 'alice/coat/neutral',
			kind: 'character',
			imageData: await picture('#598db7'),
			targetRevision: 0,
			metadata: { characterId: 'alice', outfitId: 'coat' },
		})

		expect(await carryEarlierVolumes(project, next)).toBe(true)
		const { character } = await resolveInheritedBible(project, {
			level: 'work',
			...next,
		})
		expect(character).toMatchObject([{ id: 'alice', name: '灯' }])
		// 前一卷的章节号在这里没有意义，留着会让她永远「还没登场」。
		expect(JSON.stringify(character)).not.toContain('ch0001')
		expect(await earlierDigests(project, next)).toContain('灯找到了钥匙')
		const portrait = project.store.getAsset(next.workId, 'alice/coat/neutral')
		expect(portrait).toMatchObject({ status: 'drawn' })
		// 带来的造型已经定过：首章造型不重审，造型编号改了也不重画。
		const settled = { outfits: [], missing: [] }
		expect(initialOutfits(project, next.workId)).toEqual(settled)
		await project.write(
			projectFiles.character({ level: 'work', ...next }, 'alice'),
			{
				formatVersion,
				entries: [
					{
						...character[0],
						costumes: [{ id: 'grey_coat', description: '灰外套' }],
					},
				],
			},
		)
		expect(initialOutfits(project, next.workId)).toEqual(settled)
		// 雨衣推迟到分镜再画，不代表前卷的灰外套可以当作本卷的战甲。
		await replaceAssetWithLocalUpload(project, {
			...next,
			assetId: 'main_visual',
			kind: 'style',
			imageData: await picture('#345678'),
			targetRevision: 0,
		})
		const forecast = await call('crew.pictureForecast', { workId: next.workId })
		const costumes = [
			{ id: 'raincoat', description: '临时雨衣', reuse: 'one-off' },
			{ id: 'armor', description: '战甲', reuse: 'reusable' },
		]
		await project.write(
			projectFiles.character({ level: 'work', ...next }, 'alice'),
			{ formatVersion, entries: [{ ...character[0], costumes }] },
		)
		expect(initialOutfits(project, next.workId).missing).toMatchObject([
			{ characterId: 'alice', outfitId: 'armor' },
		])
		expect(
			await call('crew.pictureForecast', { workId: next.workId }),
		).toMatchObject({
			min: forecast.min + 1,
		})
		const own = portrait?.currentContent?.path ?? ''
		expect(own).toContain(next.workId)
		await project.writeFile(own, Buffer.from('重画'))
		expect(
			(
				await project.readFile(
					project.store.getAsset(first.workId, 'alice/coat/neutral')
						?.currentContent?.path ?? '',
				)
			).toString(),
		).not.toBe('重画')
		expect(await carryEarlierVolumes(project, next)).toBe(false)
	}))
