import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import {
	type Chapter,
	formatVersion,
	projectFiles,
	type Series,
	type Work,
} from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, assert, describe, expect, it, vi } from 'vitest'
import {
	createAesGcmCipher,
	createConfigStore,
} from '../../packages/creator/src/config'
import {
	createAllCrewTools,
	type WriterConfigStore,
} from '../../packages/creator/src/crew'
import {
	type AnchorKind,
	type CrewRole,
	DomainProject,
} from '../../packages/creator/src/domain'
import {
	adoptFormalAssetCandidate,
	getAssetCandidate,
	listAssetCandidates,
	registerPainterCandidate,
} from '../../packages/creator/src/domain/assets'
import { assertProjectPathContained } from '../../packages/creator/src/domain/project/containment'
import {
	indexImportedSource,
	SourceIndex,
} from '../../packages/creator/src/domain/source'

vi.mock(import('node:fs/promises'), async (importOriginal) => {
	const actual = await importOriginal()
	return { ...actual, writeFile: vi.fn(actual.writeFile) }
})

vi.mock(
	import('../../packages/creator/src/domain/project/containment'),
	async (importOriginal) => {
		const actual = await importOriginal()
		return {
			...actual,
			assertProjectPathContained: vi.fn(actual.assertProjectPathContained),
		}
	},
)

// 真实 sharp 外包一层薄壳：让测试能在 webp() 内部注入「占位图生成期间
// 到达的中止」，不依赖时序猜测。
const sharpWebpHook = vi.hoisted(() => ({
	current: undefined as (() => void) | undefined,
}))
vi.mock(import('sharp'), async (importOriginal) => {
	const actual = await importOriginal()
	const wrapped = Object.assign(
		(...args: Parameters<typeof actual.default>) => {
			const instance = actual.default(...args)
			const originalWebp = instance.webp.bind(instance)
			instance.webp = (options?: Parameters<typeof instance.webp>[0]) => {
				sharpWebpHook.current?.()
				return originalWebp(options)
			}
			return instance
		},
		actual.default,
	) as typeof actual.default
	return { ...actual, default: wrapped }
})

const VOLUME_ID = 'v1'
const WORK_ID = '2c5944d1-f965-4db5-bfd9-ffb3863f041b'
const CHAPTER_1 = 'ch1'
const CHAPTER_2 = 'ch2'

const baseSeries: Series = {
	formatVersion,
	seriesId: 'agent-crew-stop-tools-series',
	title: '硬停止工具测试系列',
	volumeIds: [VOLUME_ID],
}

const tempRoots: string[] = []

afterEach(async () => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop()
		if (dir) {
			await rm(dir, { recursive: true, force: true })
		}
	}
})

async function makeTempProject(
	prefix: string,
): Promise<{ root: string; project: DomainProject }> {
	const tempParent = await mkdtemp(join(tmpdir(), `novelive-${prefix}-`))
	tempRoots.push(tempParent)
	const root = join(tempParent, 'project')
	const project = await DomainProject.create(root, baseSeries)

	const chapters = [
		{ id: CHAPTER_1, title: '第一章：初遇', seq: 1 },
		{ id: CHAPTER_2, title: '第二章：重逢', seq: 2 },
	]

	await project.write(projectFiles.volume(VOLUME_ID), {
		formatVersion,
		volumeId: VOLUME_ID,
		title: '第一卷',
		workIds: [WORK_ID],
	})

	const workDoc: Work = {
		formatVersion,
		workId: WORK_ID,
		title: '星海测试作品',
		chapterIds: chapters.map((c) => c.id),
		version: 1,
		minReaderVersion: formatVersion,
		appVersion: '0.1.0',
		language: '简体中文',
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
	await project.write(projectFiles.work(VOLUME_ID, WORK_ID), workDoc)
	project.store.upsertWork({
		workId: WORK_ID,
		volumeId: VOLUME_ID,
		title: '星海测试作品',
		status: 'running',
	})

	for (const ch of chapters) {
		const chDoc: Chapter = {
			formatVersion,
			chapterId: ch.id,
			title: ch.title,
			sceneIds: [],
			paragraphIds: [],
			cg: [],
		}
		await project.write(
			projectFiles.chapter({
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: ch.id,
			}),
			chDoc,
		)
		project.store.upsertChapter({
			workId: WORK_ID,
			chapterId: ch.id,
			volumeId: VOLUME_ID,
			title: ch.title,
			seq: ch.seq,
			status: 'writing',
			revision: 1,
		})
	}

	return { root, project }
}

async function addDestination(project: DomainProject, volumeId = 'v2') {
	await project.write(projectFiles.series, {
		...baseSeries,
		volumeIds: [VOLUME_ID, volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '北境',
		workIds: [WORK_ID],
	})
	const destination = projectFiles.work(volumeId, WORK_ID)
	await project.write(destination, {
		...(await project.read(projectFiles.work(VOLUME_ID, WORK_ID))),
		chapterIds: [],
	})
	return destination
}

function createRoleSession(
	project: DomainProject,
	role: CrewRole,
	anchorKind: AnchorKind,
	anchorId: string,
) {
	return project.store.createSession({
		workId: WORK_ID,
		role,
		anchorKind,
		anchorId,
		title: `${role}-${anchorKind}-${anchorId}`,
		origin: 'user',
	})
}

function makeToolbox(
	project: DomainProject,
	sessionId: string,
	role: CrewRole,
	writerConfigStore?: WriterConfigStore,
	sourceIndex?: SourceIndex,
) {
	const tools = createAllCrewTools({
		project,
		workId: WORK_ID,
		volumeId: VOLUME_ID,
		sessionId,
		role,
		writerConfigStore,
		sourceIndex,
	})
	const byName = new Map(tools.map((tool) => [tool.name, tool]))
	return {
		byName,
		exec(
			name: string,
			callId: string,
			args: Record<string, unknown>,
			signal?: AbortSignal,
		) {
			const tool = byName.get(name)
			if (!tool) throw new Error(`tool ${name} not found`)
			return tool.execute(callId, args, signal)
		},
	}
}

function getDetails<T>(result: AgentToolResult<unknown>): T {
	return result.details as T
}

function expectCancelledResult(result: AgentToolResult<unknown>) {
	expect(result.isError).toBe(true)
	const details = getDetails<{ ok: boolean; errorMessage?: string }>(result)
	expect(details.ok).toBe(false)
	expect(details.errorMessage ?? '').toContain('已取消')
	expect(details.errorMessage ?? '').not.toMatch(/[a-zA-Z]{4,}\s+[a-zA-Z]{4,}/)
}

const screeningFilePath = `volumes/${VOLUME_ID}/works/${WORK_ID}/illustrations-screening.json`

describe('crew.stop 工具写入栅栏', () => {
	it('merge_chapters：删除路径检查后停止时还原正文与章节记录', async () => {
		const { project } = await makeTempProject('stop-merge-remove')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const primaryBody = projectFiles.chapterText(CHAPTER_1)
		const secondaryBody = projectFiles.chapterText(CHAPTER_2)
		await project.writeFile(primaryBody, '主章节正文。\n')
		await project.writeFile(secondaryBody, '待合并正文。\n')
		const controller = new AbortController()
		const checkPath = vi.mocked(assertProjectPathContained)
		const originalCheck = checkPath.getMockImplementation()
		assert.isDefined(originalCheck, '停止前必须经过真实路径检查')
		const removeFile = vi.spyOn(project, 'removeFile')
		checkPath.mockImplementation(async (root, relative, mode) => {
			const path = await originalCheck(root, relative, mode)
			if (mode === 'write' && relative === secondaryBody) controller.abort()
			return path
		})

		const result = await box
			.exec(
				'source_edit_volumes',
				'tc-merge-remove-stop',
				{
					action: 'merge_chapters',
					primaryChapterId: CHAPTER_1,
					secondaryChapterId: CHAPTER_2,
				},
				controller.signal,
			)
			.finally(() => checkPath.mockImplementation(originalCheck))

		expectCancelledResult(result)
		expect(
			project.store.listChapters(WORK_ID).map((chapter) => chapter.chapterId),
		).toEqual([CHAPTER_1, CHAPTER_2])
		expect(removeFile).toHaveBeenCalledWith(secondaryBody, {
			signal: controller.signal,
		})
		expect((await project.readFile(primaryBody)).toString('utf8')).toBe(
			'主章节正文。\n',
		)
		expect((await project.readFile(secondaryBody)).toString('utf8')).toBe(
			'待合并正文。\n',
		)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('split_chapter：工作文档写完时停止，不留下新章节或索引', async () => {
		const { project } = await makeTempProject('stop-split-work')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const index = new SourceIndex(project.database)
		const box = makeToolbox(
			project,
			session.sessionId,
			'archivist',
			undefined,
			index,
		)
		const sourcePath = projectFiles.chapterText(CHAPTER_1)
		const newId = 'ch1_split'
		const workDoc = projectFiles.work(VOLUME_ID, WORK_ID)
		const body = '开头。\n\n下半章。\n'
		await project.writeFile(sourcePath, body)
		index.updateChapter(WORK_ID, CHAPTER_1, [
			{ id: 'p0001', text: '开头。' },
			{ id: 'p0002', text: '下半章。' },
		])
		const controller = new AbortController()
		const originalWrite = project.writeFile.bind(project)
		vi.spyOn(project, 'writeFile').mockImplementation(
			async (path, bytes, signal) => {
				await originalWrite(path, bytes, signal)
				if (path === workDoc.path && signal === controller.signal)
					controller.abort()
			},
		)
		const result = await box.exec(
			'source_edit_volumes',
			'tc-split-stop',
			{
				action: 'split_chapter',
				chapterId: CHAPTER_1,
				splitBeforeParagraphId: 'p0002',
				newChapterId: newId,
				newChapterTitle: '下半章',
			},
			controller.signal,
		)
		expectCancelledResult(result)
		expect((await project.readFile(sourcePath)).toString('utf8')).toBe(body)
		expect(await project.exists(projectFiles.chapterText(newId))).toBe(false)
		expect((await project.read(workDoc)).chapterIds).toEqual([
			CHAPTER_1,
			CHAPTER_2,
		])
		expect(index.chapterParagraphIds(WORK_ID, CHAPTER_1)).toEqual([
			'p0001',
			'p0002',
		])
		expect(index.hasChapter(WORK_ID, newId)).toBe(false)
		expect(project.store.getChapter(WORK_ID, newId)).toBeUndefined()
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('move_chapter、reorder_chapters：拒绝不存在或不属于本作品的卷和重复、遗漏的目录', async () => {
		const { root, project } = await makeTempProject('invalid-order')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const before = project.store.listChapters(WORK_ID)
		const revision = project.store.getWork(WORK_ID)?.revision
		const source = projectFiles.work(VOLUME_ID, WORK_ID)
		const doc = await project.read(source)
		await project.write(projectFiles.series, {
			...baseSeries,
			volumeIds: [VOLUME_ID, 'other', 'missing'],
		})
		for (const volumeId of ['other', 'missing'])
			await project.write(projectFiles.volume(volumeId), {
				formatVersion,
				volumeId,
				title: '另一卷',
				workIds: [
					volumeId === 'other'
						? '0659e92d-62c9-4a50-8ef7-b495361658bc'
						: WORK_ID,
				],
			})
		await project.write(projectFiles.work('other', WORK_ID), {
			...doc,
			chapterIds: [],
		})
		for (const args of [
			...['vol-nonexistent', 'other', 'missing'].map((targetVolumeId) => ({
				action: 'move_chapter',
				chapterId: CHAPTER_1,
				targetVolumeId,
			})),
			...[
				[CHAPTER_1, CHAPTER_2, CHAPTER_1],
				[CHAPTER_1],
				[CHAPTER_1, 'unknown'],
			].map((chapterOrder) => ({ action: 'reorder_chapters', chapterOrder })),
		]) {
			const result = await box.exec(
				'source_edit_volumes',
				'invalid-order',
				args,
			)
			expect(result.isError).toBe(true)
			expect(result.details).toMatchObject({ ok: false })
		}
		project.close()
		const reopened = await DomainProject.open(root)
		try {
			expect(reopened.store.listChapters(WORK_ID)).toEqual(before)
			expect(reopened.store.getWork(WORK_ID)?.revision).toBe(revision)
			expect(reopened.store.listProposals(WORK_ID)).toEqual([])
			expect(await reopened.read(source)).toEqual(doc)
			expect(await reopened.exists(projectFiles.chapter(before[0]).path)).toBe(
				true,
			)
			expect(
				await reopened.exists(
					projectFiles.chapter({ ...before[0], volumeId: 'vol-nonexistent' })
						.path,
				),
			).toBe(false)
		} finally {
			reopened.close()
		}
	})

	it('reorder_chapters：不参与改编的章节仍占目录序号，但不写入播放顺序', async () => {
		const { project } = await makeTempProject('reorder-skipped')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const home = projectFiles.work(VOLUME_ID, WORK_ID)
		project.database
			.prepare(
				'UPDATE chapter SET participates_in_adaptation=0 WHERE work_id=? AND chapter_id=?',
			)
			.run(WORK_ID, CHAPTER_1)
		await project.write(home, {
			...(await project.read(home)),
			chapterIds: [CHAPTER_2],
		})
		const result = await box.exec('source_edit_volumes', 'reorder', {
			action: 'reorder_chapters',
			chapterOrder: [CHAPTER_2, CHAPTER_1],
		})
		expect(result.details).toMatchObject({ ok: true })
		expect(project.store.listChapters(WORK_ID)).toMatchObject([
			{ chapterId: CHAPTER_2, seq: 1 },
			{ chapterId: CHAPTER_1, seq: 2 },
		])
		expect((await project.read(home)).chapterIds).toEqual([CHAPTER_2])
		project.close()
	})

	it('move_chapter：同卷序号和跨卷插入位置在重开后与两卷目录一致', async () => {
		const { root, project } = await makeTempProject('move-order')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const home = projectFiles.work(VOLUME_ID, WORK_ID)
		const move = (
			chapterId: string,
			targetVolumeId: string,
			targetSeq: number,
		) =>
			box.exec('source_edit_volumes', `move-${chapterId}-${targetVolumeId}`, {
				action: 'move_chapter',
				chapterId,
				targetVolumeId,
				targetSeq,
			})
		const same = await move(CHAPTER_1, VOLUME_ID, 2)
		expect(same.details).toMatchObject({
			ok: true,
			summaryText: expect.stringContaining('第 2 章'),
		})
		expect((await project.read(home)).chapterIds).toEqual([
			CHAPTER_2,
			CHAPTER_1,
		])
		expect(project.store.listChapters(WORK_ID).map((c) => c.chapterId)).toEqual(
			[CHAPTER_2, CHAPTER_1],
		)
		const north = await addDestination(project, 'north')
		expect((await move(CHAPTER_2, 'north', 1)).details).toMatchObject({
			ok: true,
		})
		expect((await move(CHAPTER_1, 'north', 1)).details).toMatchObject({
			ok: true,
			summaryText: expect.stringContaining('北境'),
		})
		expect((await project.read(north)).chapterIds).toEqual([
			CHAPTER_1,
			CHAPTER_2,
		])
		const reordered = await box.exec('source_edit_volumes', 'reorder-north', {
			action: 'reorder_chapters',
			chapterOrder: [CHAPTER_2, CHAPTER_1],
		})
		expect(reordered.details).toMatchObject({ ok: true })
		project.close()
		const reopened = await DomainProject.open(root)
		try {
			expect((await reopened.read(home)).chapterIds).toEqual([])
			expect((await reopened.read(north)).chapterIds).toEqual([
				CHAPTER_2,
				CHAPTER_1,
			])
			expect(reopened.store.listChapters(WORK_ID)).toMatchObject([
				{ chapterId: CHAPTER_2, seq: 1, volumeId: 'north' },
				{ chapterId: CHAPTER_1, seq: 2, volumeId: 'north' },
			])
			expect(reopened.store.listProposals(WORK_ID)).toHaveLength(4)
		} finally {
			reopened.close()
		}
	})

	it('move_chapter：目标卷目录引用的章节文件缺失时保留源卷', async () => {
		const { project } = await makeTempProject('move-incomplete')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const destination = await addDestination(project)
		const move = (chapterId: string) =>
			box.exec('source_edit_volumes', `move-${chapterId}`, {
				action: 'move_chapter',
				chapterId,
				targetVolumeId: 'v2',
			})
		expect((await move(CHAPTER_2)).details).toMatchObject({ ok: true })
		await project.removeFile(
			projectFiles.chapter({
				workId: WORK_ID,
				volumeId: 'v2',
				chapterId: CHAPTER_2,
			}).path,
		)
		expect((await move(CHAPTER_1)).isError).toBe(true)
		expect(project.store.getChapter(WORK_ID, CHAPTER_1)?.volumeId).toBe(
			VOLUME_ID,
		)
		expect((await project.read(destination)).chapterIds).toEqual([CHAPTER_2])
		expect(
			(await project.read(projectFiles.work(VOLUME_ID, WORK_ID))).chapterIds,
		).toEqual([CHAPTER_1])
		expect(project.store.listProposals(WORK_ID)).toHaveLength(1)
		project.close()
	})

	it('move_chapter：迁移前校验全部场景，缺失末场时不移动首场或写入目录', async () => {
		const { project } = await makeTempProject('move-scenes')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const chapter = {
			workId: WORK_ID,
			chapterId: CHAPTER_1,
			volumeId: VOLUME_ID,
		}
		const dest = { ...chapter, volumeId: 'v2' }
		const home = projectFiles.work(VOLUME_ID, WORK_ID)
		const north = await addDestination(project)
		await project.write(projectFiles.chapter(chapter), {
			...(await project.read(projectFiles.chapter(chapter))),
			sceneIds: ['aabbccdd', '11223344'],
		})
		await project.writeFile(projectFiles.scene(chapter, 'aabbccdd'), '第一场')
		const result = await box.exec('source_edit_volumes', 'missing-scene', {
			action: 'move_chapter',
			chapterId: CHAPTER_1,
			targetVolumeId: 'v2',
		})
		expect(result.isError).toBe(true)
		expect(await project.exists(projectFiles.scene(chapter, 'aabbccdd'))).toBe(
			true,
		)
		expect(await project.exists(projectFiles.scene(dest, 'aabbccdd'))).toBe(
			false,
		)
		expect(await project.exists(projectFiles.chapter(dest).path)).toBe(false)
		expect((await project.read(home)).chapterIds).toEqual([
			CHAPTER_1,
			CHAPTER_2,
		])
		expect((await project.read(north)).chapterIds).toEqual([])
		expect(project.store.listProposals(WORK_ID)).toEqual([])
		project.close()
	})

	it('move_chapter：预检时另一章修订已改变，不覆盖新修订或迁移文件', async () => {
		const { project } = await makeTempProject('move-stale')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const destination = await addDestination(project)
		const read = project.readFile.bind(project)
		vi.spyOn(project, 'readFile').mockImplementation(async (path) => {
			const result = await read(path)
			if (path === destination.path)
				project.store.bumpChapterRevision(WORK_ID, CHAPTER_2)
			return result
		})
		const result = await box.exec('source_edit_volumes', 'move-stale', {
			action: 'move_chapter',
			chapterId: CHAPTER_1,
			targetVolumeId: 'v2',
			targetSeq: 2,
		})
		expect(result.isError).toBe(true)
		expect(project.store.listChapters(WORK_ID)).toMatchObject([
			{ chapterId: CHAPTER_1, seq: 1, volumeId: VOLUME_ID },
			{ chapterId: CHAPTER_2, seq: 2, revision: 2 },
		])
		expect(
			(await project.read(projectFiles.work(VOLUME_ID, WORK_ID))).chapterIds,
		).toEqual([CHAPTER_1, CHAPTER_2])
		expect(
			await project.exists(
				projectFiles.chapter({
					workId: WORK_ID,
					chapterId: CHAPTER_1,
					volumeId: 'v2',
				}).path,
			),
		).toBe(false)
		expect(project.store.listProposals(WORK_ID)).toEqual([])
		project.close()
	})

	it('move_chapter：事务内写入修订时停止，回滚两卷目录、章节与审计', async () => {
		const { project } = await makeTempProject('stop-move-work')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const workDoc = projectFiles.work(VOLUME_ID, WORK_ID)
		const chapterRef = {
			volumeId: VOLUME_ID,
			workId: WORK_ID,
			chapterId: CHAPTER_1,
		}
		const originalDoc = await project.read(projectFiles.chapter(chapterRef))
		const destination = await addDestination(project)
		const controller = new AbortController()
		const revisionBefore = project.store.getWork(WORK_ID)?.revision
		const bump = project.store.bumpWorkRevision.bind(project.store)
		vi.spyOn(project.store, 'bumpWorkRevision').mockImplementationOnce((id) => {
			const revision = bump(id)
			controller.abort()
			return revision
		})
		const result = await box.exec(
			'source_edit_volumes',
			'tc-move-stop',
			{
				action: 'move_chapter',
				chapterId: CHAPTER_1,
				targetVolumeId: 'v2',
			},
			controller.signal,
		)
		expectCancelledResult(result)
		expect(await project.read(projectFiles.chapter(chapterRef))).toEqual(
			originalDoc,
		)
		expect(
			await project.readOptional(
				projectFiles.chapter({ ...chapterRef, volumeId: 'v2' }),
			),
		).toBeUndefined()
		expect((await project.read(workDoc)).chapterIds).toEqual([
			CHAPTER_1,
			CHAPTER_2,
		])
		expect(project.store.getChapter(WORK_ID, CHAPTER_1)?.volumeId).toBe(
			VOLUME_ID,
		)
		expect((await project.read(destination)).chapterIds).toEqual([])
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
		expect(
			project.database.prepare('SELECT path FROM file_write_intent').all(),
		).toEqual([])
	})

	it('art_inspect：登记表提交之前停止不会改动当前图、登记表和候选', async () => {
		const { project } = await makeTempProject('stop-inspect-registry')
		const assetId = 'lin/default/neutral'
		const asset = {
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			assetId,
			kind: 'character',
			metadata: { characterId: 'lin' },
		} as const
		const oldFile = 'assets/old.webp'
		const newFile = 'assets/new.webp'
		const red = await sharp({
			create: { width: 16, height: 16, channels: 3, background: 'red' },
		})
			.webp()
			.toBuffer()
		const blue = await sharp({
			create: { width: 16, height: 16, channels: 3, background: 'blue' },
		})
			.webp()
			.toBuffer()
		await project.writeFile(oldFile, red)
		await project.writeFile(newFile, blue)
		const initial = await registerPainterCandidate(project, {
			...asset,
			filePath: oldFile,
		})
		const old = await adoptFormalAssetCandidate(project, {
			...asset,
			candidateId: initial.candidate.candidateId,
		})
		const candidate = await registerPainterCandidate(project, {
			...asset,
			filePath: newFile,
		})
		const registry = projectFiles.assetRegistry({
			level: 'work',
			volumeId: VOLUME_ID,
			workId: WORK_ID,
		})
		const oldRegistry = await project.readFile(registry.path)
		const session = createRoleSession(
			project,
			'art_supervisor',
			'character',
			'lin',
		)
		const box = makeToolbox(project, session.sessionId, 'art_supervisor')
		const controller = new AbortController()
		const originalReadFile = project.readFile.bind(project)
		vi.spyOn(project, 'readFile').mockImplementation(async (path) => {
			const bytes = await originalReadFile(path)
			if (path === candidate.candidate.filePath) controller.abort()
			return bytes
		})

		const check = { pass: true, reason: '符合要求' }
		await expect(
			box.exec(
				'art_inspect',
				'tc-inspect-stop',
				{
					assetId,
					versionId: candidate.candidate.candidateId,
					verdict: 'pass',
					scores: {
						identity: 1,
						anchors: 1,
						description: 1,
						style: 1,
						artifacts: 1,
					},
					styleItems: {
						lineWeight: check,
						skin: check,
						shadowDepth: check,
						fragmentTexture: check,
					},
					failedChecks: [],
					feedback: '符合设定。',
				},
				controller.signal,
			),
		).rejects.toMatchObject({ name: 'AbortError' })
		expect(await project.readFile(registry.path)).toEqual(oldRegistry)
		expect(await project.readFile(old.asset.filePath)).toEqual(red)
		expect(project.store.getAsset(WORK_ID, assetId)).toEqual(old.asset)
		expect(
			getAssetCandidate(project, candidate.candidate.candidateId)?.state,
		).toBe('pending')
	})

	it('registerPainterCandidate：提交之前停止不会新增候选或改动当前图', async () => {
		const { project } = await makeTempProject('stop-candidate-current')
		const assetId = 'lin/default/neutral'
		const asset = {
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			assetId,
			kind: 'character',
			metadata: { characterId: 'lin' },
		} as const
		const red = await sharp({
			create: { width: 16, height: 16, channels: 3, background: 'red' },
		})
			.webp()
			.toBuffer()
		const blue = await sharp({
			create: { width: 16, height: 16, channels: 3, background: 'blue' },
		})
			.webp()
			.toBuffer()
		await project.writeFile('assets/old.webp', red)
		await project.writeFile('assets/new.webp', blue)
		const initial = await registerPainterCandidate(project, {
			...asset,
			filePath: 'assets/old.webp',
		})
		const old = await adoptFormalAssetCandidate(project, {
			...asset,
			candidateId: initial.candidate.candidateId,
		})
		const controller = new AbortController()
		const originalReadFile = project.readFile.bind(project)
		vi.spyOn(project, 'readFile').mockImplementation(async (path) => {
			const bytes = await originalReadFile(path)
			if (path === 'assets/new.webp') controller.abort()
			return bytes
		})

		await expect(
			registerPainterCandidate(project, {
				...asset,
				filePath: 'assets/new.webp',
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ name: 'AbortError' })
		expect(await project.readFile(old.asset.filePath)).toEqual(red)
		expect(project.store.getAsset(WORK_ID, assetId)).toEqual(old.asset)
		expect(listAssetCandidates(project, WORK_ID, assetId)).toEqual([
			expect.objectContaining({
				candidateId: initial.candidate.candidateId,
				state: 'adopted',
			}),
		])
	})

	it('writer_config_write：暂存配置期间停止不会覆盖配置或生成改动记录', async () => {
		const { root, project } = await makeTempProject('stop-writer-config')
		const config = createConfigStore(
			root,
			createAesGcmCipher(Buffer.alloc(32, 7)),
			true,
		)
		await config.update({
			production: {
				writer: { style: '此前文风', constraints: '', replacements: [] },
			},
		})
		const saved = await readFile(join(root, 'config.json'))
		const session = createRoleSession(project, 'writer', 'chapter', CHAPTER_1)
		const box = makeToolbox(project, session.sessionId, 'writer', {
			read: config.resolveWriterDefaults,
			update: config.updateWriter,
		})
		const controller = new AbortController()
		const writes = vi.mocked(writeFile)
		const originalWrite = writes.getMockImplementation()
		assert.isDefined(originalWrite, '停止前必须真实写入临时配置')
		writes.mockImplementation(async (path, data, options) => {
			await originalWrite(path, data, options)
			if (String(path).startsWith(join(root, 'config.json.tmp-')))
				controller.abort()
		})
		try {
			await expect(
				box.exec(
					'writer_config_write',
					'tc-writer-stop',
					{ style: '新文风' },
					controller.signal,
				),
			).rejects.toMatchObject({ name: 'AbortError' })
		} finally {
			writes.mockImplementation(originalWrite)
		}
		expect(await readFile(join(root, 'config.json'))).toEqual(saved)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('rename_chapter：已中止的 signal 不写库也不改文件', async () => {
		const { project } = await makeTempProject('stop-rename-pre')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		const controller = new AbortController()
		controller.abort()
		const result = await box.exec(
			'source_edit_volumes',
			'tc-rename-aborted',
			{ action: 'rename_chapter', chapterId: CHAPTER_1, title: '改名后标题' },
			controller.signal,
		)

		expectCancelledResult(result)
		const chapters = project.store.listChapters(WORK_ID)
		expect(chapters.find((c) => c.chapterId === CHAPTER_1)?.title).toBe(
			'第一章：初遇',
		)
		const chapterDoc = await project.readOptional(
			projectFiles.chapter({
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_1,
			}),
		)
		expect(chapterDoc?.title).toBe('第一章：初遇')
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('rename_chapter：文件写入完成后才中止时回滚文件且不写库', async () => {
		const { project } = await makeTempProject('stop-rename-mid')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		// 文件写入真正落盘后才触发中止，模拟「写已开始、取消随后到达」的时序。
		const controller = new AbortController()
		const originalWriteFile = project.writeFile.bind(project)
		vi.spyOn(project, 'writeFile').mockImplementation(
			async (relative, value) => {
				const result = await originalWriteFile(relative, value)
				controller.abort()
				return result
			},
		)

		const result = await box.exec(
			'source_edit_volumes',
			'tc-rename-mid-abort',
			{ action: 'rename_chapter', chapterId: CHAPTER_1, title: '改名后标题' },
			controller.signal,
		)

		expectCancelledResult(result)
		const chapterDoc = await project.readOptional(
			projectFiles.chapter({
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_1,
			}),
		)
		expect(chapterDoc?.title).toBe('第一章：初遇')
		expect(
			project.store.listChapters(WORK_ID).find((c) => c.chapterId === CHAPTER_1)
				?.title,
		).toBe('第一章：初遇')
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('reorder_chapters：已中止的 signal 不改库内顺序也不改工作文档', async () => {
		const { project } = await makeTempProject('stop-reorder-pre')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		const controller = new AbortController()
		controller.abort()
		const result = await box.exec(
			'source_edit_volumes',
			'tc-reorder-aborted',
			{
				action: 'reorder_chapters',
				chapterOrder: [CHAPTER_2, CHAPTER_1],
			},
			controller.signal,
		)

		expectCancelledResult(result)
		expect(project.store.listChapters(WORK_ID).map((c) => c.chapterId)).toEqual(
			[CHAPTER_1, CHAPTER_2],
		)
		const workDoc = await project.readOptional(
			projectFiles.work(VOLUME_ID, WORK_ID),
		)
		expect(workDoc?.chapterIds).toEqual([CHAPTER_1, CHAPTER_2])
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('reorder_chapters：写入意图之后中止时回滚文档且不改库', async () => {
		const { project } = await makeTempProject('stop-reorder-mid')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		const controller = new AbortController()
		const bump = project.store.bumpWorkRevision.bind(project.store)
		vi.spyOn(project.store, 'bumpWorkRevision').mockImplementationOnce((id) => {
			const revision = bump(id)
			controller.abort()
			return revision
		})

		const result = await box.exec(
			'source_edit_volumes',
			'tc-reorder-mid-abort',
			{
				action: 'reorder_chapters',
				chapterOrder: [CHAPTER_2, CHAPTER_1],
			},
			controller.signal,
		)

		expectCancelledResult(result)
		expect(project.store.listChapters(WORK_ID).map((c) => c.chapterId)).toEqual(
			[CHAPTER_1, CHAPTER_2],
		)
		const workDoc = await project.readOptional(
			projectFiles.work(VOLUME_ID, WORK_ID),
		)
		expect(workDoc?.chapterIds).toEqual([CHAPTER_1, CHAPTER_2])
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('source_screen_illustrations：已中止的 signal 不写筛选文件也不写库', async () => {
		const { root, project } = await makeTempProject('stop-screen-pre')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		const controller = new AbortController()
		controller.abort()
		const result = await box.exec(
			'source_screen_illustrations',
			'tc-screen-aborted',
			{ action: 'assign', illustrationId: 'illu_1', decision: 'keep' },
			controller.signal,
		)

		expectCancelledResult(result)
		expect(existsSync(join(root, screeningFilePath))).toBe(false)
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('source_screen_illustrations：筛选文件写入完成后才中止时还原文件且不写库', async () => {
		const { root, project } = await makeTempProject('stop-screen-mid')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const cachePath = 'source/imports/illustrations/illu_1.png'
		await project.writeFile(
			cachePath,
			await sharp({
				create: { width: 32, height: 24, channels: 3, background: '#3178b1' },
			})
				.png()
				.toBuffer(),
		)
		indexImportedSource(
			project.database,
			[
				{
					workId: WORK_ID,
					volumeId: VOLUME_ID,
					chapters: [
						{
							chapterId: CHAPTER_1,
							title: '初遇',
							paragraphs: [{ id: 'p0001', text: '第一段。' }],
						},
					],
				},
			],
			[{ id: 'illu_1', cachePath, volume: 0, chapter: 0 }],
		)
		const screen = box.byName.get('source_screen_illustrations')
		if (!screen) throw new Error('缺少插图工具')
		screen.onModelInput?.(true, [])
		const page = await box.exec('source_screen_illustrations', 'screen-list', {
			action: 'list',
		})
		screen.onModelInput?.(true, [
			{ toolCallId: 'screen-list', content: page.content },
		])
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		const controller = new AbortController()
		const originalWriteFile = project.writeFile.bind(project)
		vi.spyOn(project, 'writeFile').mockImplementation(
			async (relative, value) => {
				const result = await originalWriteFile(relative, value)
				controller.abort()
				return result
			},
		)

		const result = await box.exec(
			'source_screen_illustrations',
			'tc-screen-mid-abort',
			{ action: 'assign', illustrationId: 'illu_1', decision: 'keep' },
			controller.signal,
		)

		expectCancelledResult(result)
		const storePath = join(root, screeningFilePath)
		if (existsSync(storePath)) {
			const saved = JSON.parse(await readFile(storePath, 'utf8')) as {
				entries: Record<string, unknown>
			}
			expect(saved.entries.illu_1).toBeUndefined()
		}
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('bible_resolve_conflict：已中止的 signal 不写设定文件也不写库', async () => {
		const { project } = await makeTempProject('stop-bible-pre')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		const controller = new AbortController()
		controller.abort()
		const result = await box.exec(
			'bible_resolve_conflict',
			'tc-bible-aborted',
			{
				collection: 'glossary',
				entryId: 'term_moon',
				resolution: 'adopt_incoming',
				incomingEntry: {
					id: 'term_moon',
					original: 'Moonstone',
					written: '月之石',
					category: 'term',
				},
				reason: '与既有条目冲突，采纳新条目。',
			},
			controller.signal,
		)

		expectCancelledResult(result)
		const glossaryDoc = await project.readOptional(
			projectFiles.glossary({
				level: 'work',
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			}),
		)
		expect(glossaryDoc).toBeUndefined()
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('bible_resolve_conflict：中止落在编辑内部时不再推进版本与提案', async () => {
		const { project } = await makeTempProject('stop-bible-mid')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')
		const revisionBefore = project.store.getWork(WORK_ID)?.revision

		// 在术语表准备期间中止，不能提交文件意图、修订或提案。
		const controller = new AbortController()
		const readFile = project.readFile.bind(project)
		vi.spyOn(project, 'readFile').mockImplementation(async (relative) => {
			try {
				return await readFile(relative)
			} finally {
				if (
					relative ===
					projectFiles.glossary({
						level: 'work',
						volumeId: VOLUME_ID,
						workId: WORK_ID,
					}).path
				)
					controller.abort()
			}
		})
		const result = await box.exec(
			'bible_resolve_conflict',
			'tc-bible-mid-abort',
			{
				collection: 'glossary',
				entryId: 'term_moon',
				resolution: 'adopt_incoming',
				incomingEntry: {
					id: 'term_moon',
					original: 'Moonstone',
					written: '月之石',
					category: 'term',
				},
				reason: '与既有条目冲突，采纳新条目。',
			},
			controller.signal,
		)

		expectCancelledResult(result)
		expect(project.store.getWork(WORK_ID)?.revision).toBe(revisionBefore)
		expect(project.store.listProposals(WORK_ID)).toHaveLength(0)
	})

	it('未中止时 rename_chapter 正常完成（对照组）', async () => {
		const { project } = await makeTempProject('stop-rename-ok')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')

		const result = await box.exec(
			'source_edit_volumes',
			'tc-rename-ok',
			{ action: 'rename_chapter', chapterId: CHAPTER_1, title: '改名后标题' },
			new AbortController().signal,
		)

		const details = getDetails<{ ok: boolean }>(result)
		expect(details.ok).toBe(true)
		expect(
			project.store.listChapters(WORK_ID).find((c) => c.chapterId === CHAPTER_1)
				?.title,
		).toBe('改名后标题')
		const chapterDoc = await project.readOptional(
			projectFiles.chapter({
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_1,
			}),
		)
		expect(chapterDoc?.title).toBe('改名后标题')
		expect(project.store.listProposals(WORK_ID)).toHaveLength(1)
	})

	it('未中止时 reorder_chapters 正常完成（对照组）', async () => {
		const { project } = await makeTempProject('stop-reorder-ok')
		const session = createRoleSession(project, 'archivist', 'work', WORK_ID)
		const box = makeToolbox(project, session.sessionId, 'archivist')

		const result = await box.exec(
			'source_edit_volumes',
			'tc-reorder-ok',
			{
				action: 'reorder_chapters',
				chapterOrder: [CHAPTER_2, CHAPTER_1],
			},
			new AbortController().signal,
		)

		const details = getDetails<{ ok: boolean }>(result)
		expect(details.ok).toBe(true)
		expect(project.store.listChapters(WORK_ID).map((c) => c.chapterId)).toEqual(
			[CHAPTER_2, CHAPTER_1],
		)
		const workDoc = await project.readOptional(
			projectFiles.work(VOLUME_ID, WORK_ID),
		)
		expect(workDoc?.chapterIds).toEqual([CHAPTER_2, CHAPTER_1])
		expect(project.store.listProposals(WORK_ID)).toHaveLength(1)
	})
})
