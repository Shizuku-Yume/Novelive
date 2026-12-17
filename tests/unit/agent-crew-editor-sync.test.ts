import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type AssetRegistry,
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCreatorRuntime } from '../../packages/creator/src/app/host'
import { readSourceParagraphs } from '../../packages/creator/src/bible/editing'
import {
	type CommandOutput,
	type CreatorFrame,
	type SessionEntryDto,
	type SessionSummaryDto,
	validatedEvent,
} from '../../packages/creator/src/contract'
import { DomainProject } from '../../packages/creator/src/domain'
import { publishChapter } from '../../packages/creator/src/domain/publication'
import {
	indexImportedSource,
	SourceIndex,
} from '../../packages/creator/src/domain/source'
import { Project } from '../../packages/creator/src/project'
import { proposalInput } from '../fixtures/crew-decisions'
import { createTestCipher } from '../fixtures/test-cipher'

const VOLUME_ID = 'v0001'
const WORK_ID = 'd947f6e9-b854-4b16-b322-6aad47eb5df9'
const CHAPTER_ID = 'ch0001'
const SCENE_ID = 'aabbccdd'
const ASSET_ID = 'rin/coat/neutral'

const ORIGINAL_LINE = 'rin: 灯亮了。'
const SECOND_LINE = ': 风吹过走廊。'
const ORIGINAL_SCENE = [
	'scene 旧屋',
	'source p0001-p0003',
	'',
	`@show duration 0.3 ${ASSET_ID} center`,
	`  ${ORIGINAL_LINE} #a001  `,
	`  ${SECOND_LINE} #a002  `,
	'',
].join('\r\n')

let tempRoot: string

beforeEach(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), 'novelive-crew-editor-sync-'))
})

afterEach(async () => {
	await rm(tempRoot, { recursive: true, force: true })
})

async function makePngBuffer(r: number, g: number, b: number): Promise<Buffer> {
	return sharp({
		create: {
			width: 16,
			height: 16,
			channels: 4,
			background: { r, g, b, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
}

async function createDomainWorkFixture() {
	const projectDir = join(tempRoot, 'project')
	const dataDir = join(tempRoot, 'data')
	await mkdir(join(dataDir, 'projects'), { recursive: true })

	const project = await DomainProject.create(projectDir, {
		formatVersion,
		seriesId: 'series-sync-test',
		title: '同步测试系列',
		volumeIds: [VOLUME_ID],
	})
	try {
		await project.write(projectFiles.volume(VOLUME_ID), {
			formatVersion,
			volumeId: VOLUME_ID,
			title: '卷一',
			workIds: [WORK_ID],
		})
		await project.write(projectFiles.work(VOLUME_ID, WORK_ID), {
			formatVersion,
			workId: WORK_ID,
			title: '灯火测试',
			version: 1,
			appVersion: '0.1.0',
			minReaderVersion: 1,
			language: 'zh-CN',
			chapterIds: [CHAPTER_ID],
			settings: defaultWorkSettings(),
		})
		await project.write(
			projectFiles.chapter({
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_ID,
			}),
			{
				formatVersion,
				chapterId: CHAPTER_ID,
				title: '第一章 灯',
				sceneIds: [SCENE_ID],
				paragraphIds: ['p0001', 'p0002', 'p0003'],
				cg: [],
			},
		)
		await project.writeFile(
			projectFiles.chapterText(CHAPTER_ID),
			'灯亮了。\n\n风吹过走廊。\n\n门缓缓合上。\n',
		)
		await project.writeFile(
			projectFiles.scene(
				{ volumeId: VOLUME_ID, workId: WORK_ID, chapterId: CHAPTER_ID },
				SCENE_ID,
			),
			ORIGINAL_SCENE,
		)
		await project.write(projectFiles.character({ level: 'series' }, 'rin'), {
			formatVersion,
			entries: [{ id: 'rin', name: '凛', status: 'confirmed', aliases: [] }],
		})
		await project.write(projectFiles.assetRegistry({ level: 'series' }), {
			formatVersion,
			entries: [
				{
					id: ASSET_ID,
					type: 'character',
					status: 'drawn',
					path: `assets/${ASSET_ID}.webp`,
					aliases: [],
				} satisfies AssetRegistry['entries'][number],
			],
		})
		const initialImg = await sharp({
			create: {
				width: 16,
				height: 16,
				channels: 4,
				background: { r: 20, g: 40, b: 80, alpha: 1 },
			},
		})
			.webp()
			.toBuffer()
		await project.writeFile(`assets/${ASSET_ID}.webp`, initialImg)

		project.store.upsertWork({
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			title: '灯火测试',
			status: 'running',
		})
		project.store.upsertChapter({
			workId: WORK_ID,
			chapterId: CHAPTER_ID,
			volumeId: VOLUME_ID,
			title: '第一章 灯',
			seq: 1,
			status: 'published',
			published: true,
			revision: 1,
		})
		project.store.upsertAsset({
			workId: WORK_ID,
			assetId: ASSET_ID,
			kind: 'character',
			metadata: { characterId: 'rin' },
			scopeLevel: 'work',
			scopeId: WORK_ID,
			filePath: `assets/${ASSET_ID}.webp`,
			status: 'drawn',
			revision: 1,
		})
	} finally {
		project.close()
	}

	await writeFile(join(dataDir, 'projects', WORK_ID), projectDir)
	return { projectDir, dataDir }
}

describe('agent-crew editor sync, downstream conflict, asset.changed & source-index', () => {
	it('keeps a committed draft and only republishes it after a sync failure and a restart', async () => {
		const { projectDir, dataDir } = await createDomainWorkFixture()
		const ref = { workId: WORK_ID, volumeId: VOLUME_ID, chapterId: CHAPTER_ID }
		{
			using project = await DomainProject.open(projectDir)
			indexImportedSource(
				project.database,
				[
					{
						workId: WORK_ID,
						volumeId: VOLUME_ID,
						chapters: [
							{
								chapterId: CHAPTER_ID,
								title: '第一章 灯',
								paragraphs: ['灯亮了。', '风吹过走廊。', '门缓缓合上。'].map(
									(text, i) => ({ id: `p000${i + 1}`, text }),
								),
							},
						],
					},
				],
				[],
			)
			await project.writeFile(
				projectFiles.scene(ref, SCENE_ID),
				ORIGINAL_SCENE.replace(/^@show.*\r?\n/m, ''),
			)
			expect(
				(await publishChapter(project, ref, 'production', 1)).publication
					.playable,
			).toBe(true)
		}
		const runtime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
		})
		const signal = new AbortController().signal
		const readFile = DomainProject.prototype.readFile
		const forced = vi
			.spyOn(DomainProject.prototype, 'readFile')
			.mockImplementation(function (this: DomainProject, path) {
				if (path.startsWith('.novelive/draft-sync/'))
					return Promise.reject(
						Object.assign(new Error('fixture publication I/O failure'), {
							code: 'EIO',
						}),
					)
				return readFile.call(this, path)
			})
		const key = {
			workId: WORK_ID,
			ownerId: CHAPTER_ID,
			baseRevision: 1,
			kind: 'script' as const,
		}
		try {
			const { draft } = (await runtime.registry.run(
				'crew.draft.put',
				{
					...key,
					content: {
						edits: [
							{
								sceneId: SCENE_ID,
								edit: {
									kind: 'text',
									lineId: 'a001',
									previous: ORIGINAL_LINE,
									next: 'rin: 灯熄了。',
								},
							},
						],
					},
				},
				signal,
			)) as CommandOutput<'crew.draft.put'>
			const input = { workId: WORK_ID, draftId: draft.draftId }
			const { impactRef } = (await runtime.registry.run(
				'editor.previewImpact',
				input,
				signal,
			)) as CommandOutput<'editor.previewImpact'>
			const receipt = (await runtime.registry.run(
				'editor.applyDraft',
				{ ...input, impactRef },
				signal,
			)) as CommandOutput<'editor.applyDraft'>
			expect(receipt).toMatchObject({
				syncPending: true,
				writes: [expect.objectContaining({ revision: 2 })],
			})
			expect(
				(
					(await runtime.registry.run(
						'crew.draft.get',
						key,
						signal,
					)) as CommandOutput<'crew.draft.get'>
				).draft,
			).toBeNull()
		} finally {
			forced.mockRestore()
			await runtime.shutdown()
		}
		const reopened = createCreatorRuntime({
			dataDir,
			generation: 2,
			cipher: createTestCipher(),
			keychainAvailable: true,
		})
		try {
			expect(
				await reopened.registry.run(
					'editor.retrySync',
					{
						workId: WORK_ID,
						chapterId: CHAPTER_ID,
					},
					signal,
				),
			).toEqual({ playable: true })
			using project = await DomainProject.open(projectDir)
			expect(
				(await project.readFile(projectFiles.scene(ref, SCENE_ID))).toString(),
			).toContain('rin: 灯熄了。')
			expect(project.store.getChapter(WORK_ID, CHAPTER_ID)?.revision).toBe(2)
			expect(
				project.database
					.prepare(
						'SELECT chapter_revision FROM chapter_publication WHERE work_id=? AND chapter_id=? ORDER BY chapter_revision',
					)
					.all(WORK_ID, CHAPTER_ID),
			).toEqual([{ chapter_revision: 1 }, { chapter_revision: 2 }])
		} finally {
			await reopened.shutdown()
		}
	})

	it('bumps chapter.revision, emits chapter.changed with chapterRevision, and writes sync entries to writer & producer sessions', async () => {
		const { projectDir, dataDir } = await createDomainWorkFixture()
		const frames: CreatorFrame[] = []
		const runtime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
			onEvent: (frame) => frames.push(frame),
		})
		const signal = new AbortController().signal

		try {
			const opened = (await runtime.registry.run(
				'editor.open',
				{ workId: WORK_ID, chapterId: CHAPTER_ID },
				signal,
			)) as { editorId: string; chapter: { revision: string } }

			const edited1 = (await runtime.registry.run(
				'editor.editLine',
				{
					workId: WORK_ID,
					chapterId: CHAPTER_ID,
					editorId: opened.editorId,
					sceneId: SCENE_ID,
					expectedRevision: opened.chapter.revision,
					edit: {
						kind: 'text',
						lineId: 'a001',
						previous: ORIGINAL_LINE,
						next: 'rin: 灯熄了。',
					},
				},
				signal,
			)) as { revision: string }

			await runtime.registry.run(
				'editor.editLines',
				{
					workId: WORK_ID,
					chapterId: CHAPTER_ID,
					editorId: opened.editorId,
					expectedRevision: edited1.revision,
					edits: [
						{
							sceneId: SCENE_ID,
							edit: {
								kind: 'text',
								lineId: 'a002',
								previous: SECOND_LINE,
								next: ': 雨点敲打窗棂。',
							},
						},
					],
				},
				signal,
			)

			const chapterChangedEvents = frames
				.filter(
					(f): f is Extract<CreatorFrame, { type: 'event' }> =>
						f.type === 'event' && f.envelope.event.type === 'chapter.changed',
				)
				.map((f) => {
					validatedEvent(f.envelope.event)
					return f.envelope.event as Extract<
						typeof f.envelope.event,
						{ type: 'chapter.changed' }
					>
				})

			expect(chapterChangedEvents).toHaveLength(2)
			expect(chapterChangedEvents[0].payload.chapterRevision).toBe(2)
			expect(chapterChangedEvents[1].payload.chapterRevision).toBe(3)

			// Verify writer (chapter anchor) & producer (work anchor) sessions received sync entries
			const writerList = (await runtime.registry.run(
				'session.list',
				{ workId: WORK_ID, role: 'writer' },
				signal,
			)) as { sessions: SessionSummaryDto[] }
			const writerSession = writerList.sessions.find(
				(s) => s.anchorKind === 'chapter' && s.anchorId === CHAPTER_ID,
			)
			expect(writerSession).toBeDefined()

			const producerList = (await runtime.registry.run(
				'session.list',
				{ workId: WORK_ID, role: 'producer' },
				signal,
			)) as { sessions: SessionSummaryDto[] }
			const producerSession = producerList.sessions.find(
				(s) => s.anchorKind === 'work' && s.anchorId === WORK_ID,
			)
			expect(producerSession).toBeDefined()
			if (!writerSession || !producerSession) {
				throw new Error('Expected writer and producer sessions')
			}

			const writerDetail = (await runtime.registry.run(
				'session.get',
				{ workId: WORK_ID, sessionId: writerSession.sessionId },
				signal,
			)) as { entries: SessionEntryDto[] }
			const producerDetail = (await runtime.registry.run(
				'session.get',
				{ workId: WORK_ID, sessionId: producerSession.sessionId },
				signal,
			)) as { entries: SessionEntryDto[] }

			const writerSyncs = writerDetail.entries.filter((e) => e.kind === 'sync')
			const producerSyncs = producerDetail.entries.filter(
				(e) => e.kind === 'sync',
			)
			expect(writerSyncs).toHaveLength(2)
			expect(producerSyncs).toHaveLength(2)
			expect(producerSyncs[1].syncKind).toBe('editor_manual_save')
			expect(producerSyncs[1].syncSummary).toContain('第 3 版')

			// Verify chapter.revision in project.db directly
			const domainCheck = await DomainProject.open(projectDir)
			try {
				const ch = domainCheck.store.getChapter(WORK_ID, CHAPTER_ID)
				expect(ch?.revision).toBe(3)
			} finally {
				domainCheck.close()
			}
		} finally {
			await runtime.shutdown()
		}
	})

	it('creates downstream_chapter_rework confirm proposal & choice card on conflict and handles reject vs approve', async () => {
		const { projectDir, dataDir } = await createDomainWorkFixture()

		const frames: CreatorFrame[] = []
		const runtime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
			onEvent: (frame) => frames.push(frame),
		})
		const signal = new AbortController().signal

		try {
			// Open & subscribe producer session before editing
			const openedProducer = (await runtime.registry.run(
				'session.open',
				{
					workId: WORK_ID,
					role: 'producer',
					anchorKind: 'work',
					anchorId: WORK_ID,
				},
				signal,
			)) as { session: SessionSummaryDto }
			const producerSessionId = openedProducer.session.sessionId
			// 工程启动现会恢复旧的在途执行；本例模拟的是启动后仍在执行的会话。
			// Seed a running downstream director session anchored on CHAPTER_ID
			let directorSessionId = ''
			const seeded = await DomainProject.open(projectDir)
			try {
				const director = seeded.store.createSession({
					workId: WORK_ID,
					role: 'director',
					anchorKind: 'chapter',
					anchorId: CHAPTER_ID,
					title: '导演 · 第一章',
					status: 'running',
					origin: 'pipeline',
				})
				directorSessionId = director.sessionId
			} finally {
				seeded.close()
			}

			await runtime.registry.run(
				'session.subscribe',
				{ workId: WORK_ID, sessionId: producerSessionId },
				signal,
			)

			const openedEditor = (await runtime.registry.run(
				'editor.open',
				{ workId: WORK_ID, chapterId: CHAPTER_ID },
				signal,
			)) as { editorId: string; chapter: { revision: string } }

			// Edit 1 while director is running -> triggers confirm proposal + choice card
			const edit1 = (await runtime.registry.run(
				'editor.editLine',
				{
					workId: WORK_ID,
					chapterId: CHAPTER_ID,
					editorId: openedEditor.editorId,
					sceneId: SCENE_ID,
					expectedRevision: openedEditor.chapter.revision,
					edit: {
						kind: 'text',
						lineId: 'a001',
						previous: ORIGINAL_LINE,
						next: 'rin: 窗外起雾了。',
					},
				},
				signal,
			)) as { revision: string }

			const detail1 = (await runtime.registry.run(
				'session.get',
				{ workId: WORK_ID, sessionId: producerSessionId },
				signal,
			)) as {
				session: SessionSummaryDto
				entries: SessionEntryDto[]
				proposals: Array<{
					proposalId: string
					actionKind: string
					status: string
					targetId: string
					targetRevision: number
				}>
			}

			expect(detail1.session.status).toBe('waiting_confirm')
			expect(detail1.proposals).toHaveLength(1)
			const proposal1 = detail1.proposals[0]
			expect(proposal1.actionKind).toBe('downstream_chapter_rework')
			expect(proposal1.status).toBe('pending')
			expect(proposal1.targetId).toBe(CHAPTER_ID)
			expect(proposal1.targetRevision).toBe(2)

			const choiceCard = detail1.entries.find(
				(e) => e.kind === 'card' && e.card?.cardId === proposal1.proposalId,
			)
			expect(choiceCard).toBeDefined()
			expect(choiceCard?.card?.actions?.map((a) => a.label)).toEqual([
				'中止旧出图按新版重来',
				'先让当前批次跑完',
			])

			const deltaFrames = frames.filter(
				(f): f is Extract<CreatorFrame, { type: 'event' }> =>
					f.type === 'event' &&
					f.envelope.event.type === 'session.delta' &&
					f.envelope.event.payload.sessionId === producerSessionId,
			)
			expect(deltaFrames.length).toBeGreaterThan(0)

			// Reject proposal -> director stays running
			await runtime.registry.run(
				'session.proposal.resolve',
				{
					...(await proposalInput(projectDir, WORK_ID, proposal1.proposalId)),
					decision: 'reject',
				},
				signal,
			)

			const directorAfterReject = (await runtime.registry.run(
				'session.get',
				{ workId: WORK_ID, sessionId: directorSessionId },
				signal,
			)) as { session: SessionSummaryDto }
			expect(directorAfterReject.session.status).toBe('running')

			// Edit 2 while director is still running -> second proposal, then approve it
			await runtime.registry.run(
				'editor.editLine',
				{
					workId: WORK_ID,
					chapterId: CHAPTER_ID,
					editorId: openedEditor.editorId,
					sceneId: SCENE_ID,
					expectedRevision: edit1.revision,
					edit: {
						kind: 'text',
						lineId: 'a001',
						previous: 'rin: 窗外起雾了。',
						next: 'rin: 雾气散开了。',
					},
				},
				signal,
			)

			const detail2 = (await runtime.registry.run(
				'session.get',
				{ workId: WORK_ID, sessionId: producerSessionId },
				signal,
			)) as {
				proposals: Array<{ proposalId: string; status: string }>
			}
			const pendingProposal2 = detail2.proposals.find(
				(p) => p.status === 'pending',
			)
			expect(pendingProposal2).toBeDefined()
			if (!pendingProposal2) {
				throw new Error('Expected second pending proposal')
			}

			await runtime.registry.run(
				'session.proposal.resolve',
				{
					...(await proposalInput(
						projectDir,
						WORK_ID,
						pendingProposal2.proposalId,
					)),
					decision: 'approve',
					selection: {
						batchId: pendingProposal2.proposalId,
						choice: 'restart_new',
					},
				},
				signal,
			)

			const directorAfterApprove = (await runtime.registry.run(
				'session.get',
				{ workId: WORK_ID, sessionId: directorSessionId },
				signal,
			)) as { session: SessionSummaryDto }
			expect(directorAfterApprove.session.status).toBe('interrupted')

			const overview = (await runtime.registry.run(
				'crew.chapters',
				{ workId: WORK_ID },
				signal,
			)) as {
				rows: Array<{
					chapterId: string
					status: string
					published: boolean
					revision: number
				}>
			}
			const chapterSummary = overview.rows.find(
				(c) => c.chapterId === CHAPTER_ID,
			)
			expect(chapterSummary?.status).toBe('pending')
			expect(chapterSummary?.published).toBe(false)
			expect(chapterSummary?.revision).toBe(4)
		} finally {
			await runtime.shutdown()
		}
	})

	it('triggers downstream_chapter_rework choice card when a running painter session is anchored on a character/location used by the chapter', async () => {
		const { projectDir, dataDir } = await createDomainWorkFixture()

		const runtime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
		})
		const signal = new AbortController().signal

		try {
			const openedProducer = (await runtime.registry.run(
				'session.open',
				{
					workId: WORK_ID,
					role: 'producer',
					anchorKind: 'work',
					anchorId: WORK_ID,
				},
				signal,
			)) as { session: SessionSummaryDto }
			const producerSessionId = openedProducer.session.sessionId
			// 工程启动现会恢复旧的在途执行；本例模拟的是启动后仍在执行的会话。
			const seeded = await DomainProject.open(projectDir)
			try {
				seeded.store.upsertAsset({
					workId: WORK_ID,
					assetId: ASSET_ID,
					kind: 'character',
					scopeLevel: 'work',
					scopeId: WORK_ID,
					filePath: `assets/${ASSET_ID}.webp`,
					status: 'pending',
					revision: 1,
					metadata: { chapterId: CHAPTER_ID, characterId: 'rin' },
				})
				seeded.store.createSession({
					workId: WORK_ID,
					role: 'painter',
					anchorKind: 'character',
					anchorId: 'rin',
					title: '画师 · 凛',
					status: 'running',
					origin: 'pipeline',
				})
			} finally {
				seeded.close()
			}

			const openedEditor = (await runtime.registry.run(
				'editor.open',
				{ workId: WORK_ID, chapterId: CHAPTER_ID },
				signal,
			)) as { editorId: string; chapter: { revision: string } }

			await runtime.registry.run(
				'editor.editLine',
				{
					workId: WORK_ID,
					chapterId: CHAPTER_ID,
					editorId: openedEditor.editorId,
					sceneId: SCENE_ID,
					expectedRevision: openedEditor.chapter.revision,
					edit: {
						kind: 'text',
						lineId: 'a001',
						previous: ORIGINAL_LINE,
						next: 'rin: 灯又暗了下来。',
					},
				},
				signal,
			)

			const producerDetail = (await runtime.registry.run(
				'session.get',
				{ workId: WORK_ID, sessionId: producerSessionId },
				signal,
			)) as {
				session: SessionSummaryDto
				entries: SessionEntryDto[]
				proposals: Array<{
					proposalId: string
					actionKind: string
					status: string
					targetId: string
				}>
			}

			expect(producerDetail.session.status).toBe('waiting_confirm')
			const proposal = producerDetail.proposals.find(
				(p) =>
					p.actionKind === 'downstream_chapter_rework' &&
					p.status === 'pending' &&
					p.targetId === CHAPTER_ID,
			)
			expect(proposal).toBeDefined()

			const choiceCard = producerDetail.entries.find(
				(e) => e.kind === 'card' && e.card?.cardId === proposal?.proposalId,
			)
			expect(choiceCard).toBeDefined()
			expect(choiceCard?.card?.summary).toContain('画师')
		} finally {
			await runtime.shutdown()
		}
	})

	it('publishes asset.changed with fresh revision and cachePath on successive formal replacements', async () => {
		const { dataDir } = await createDomainWorkFixture()
		const frames: CreatorFrame[] = []
		const runtime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
			onEvent: (frame) => frames.push(frame),
		})
		const signal = new AbortController().signal

		try {
			const pngRed = await makePngBuffer(220, 40, 40)
			const pngGreen = await makePngBuffer(40, 200, 60)

			const upload1 = (await runtime.registry.run(
				'bibleAssets.replaceUpload',
				{
					workId: WORK_ID,
					assetId: ASSET_ID,
					targetRevision: 1,
					dataBase64: pngRed.toString('base64'),
				},
				signal,
			)) as {
				asset: { revision: number; cachePath?: string }
			}

			const upload2 = (await runtime.registry.run(
				'bibleAssets.replaceUpload',
				{
					workId: WORK_ID,
					assetId: ASSET_ID,
					targetRevision: upload1.asset.revision,
					dataBase64: pngGreen.toString('base64'),
				},
				signal,
			)) as {
				asset: { revision: number; cachePath?: string }
			}

			const assetEvents = frames
				.filter(
					(f): f is Extract<CreatorFrame, { type: 'event' }> =>
						f.type === 'event' && f.envelope.event.type === 'asset.changed',
				)
				.map((f) => {
					validatedEvent(f.envelope.event)
					return f.envelope.event as Extract<
						typeof f.envelope.event,
						{ type: 'asset.changed' }
					>
				})

			expect(assetEvents).toHaveLength(2)
			expect(assetEvents[0].payload.reason).toBe('uploaded')
			expect(assetEvents[0].payload.revision).toBe(upload1.asset.revision)
			expect(assetEvents[0].payload.cachePath).toBeTruthy()

			expect(assetEvents[1].payload.reason).toBe('uploaded')
			expect(assetEvents[1].payload.revision).toBe(upload2.asset.revision)
			// Cache path must update when same asset filePath is overwritten with different image bytes
			expect(assetEvents[1].payload.cachePath).not.toBe(
				assetEvents[0].payload.cachePath,
			)
		} finally {
			await runtime.shutdown()
		}
	})

	it('readSourceParagraphs uses SourceIndex.readParagraphPage cleanly', async () => {
		const projectDir = join(tempRoot, 'legacy-source-index')
		const project = await Project.create(projectDir, {
			formatVersion,
			seriesId: 'series-si',
			title: '索引测试',
			volumeIds: [VOLUME_ID],
		})
		try {
			await project.write(projectFiles.volume(VOLUME_ID), {
				formatVersion,
				volumeId: VOLUME_ID,
				title: '卷一',
				workIds: [WORK_ID],
			})
			await project.write(projectFiles.work(VOLUME_ID, WORK_ID), {
				formatVersion,
				workId: WORK_ID,
				title: '灯火测试',
				version: 0,
				appVersion: '0.1.0',
				minReaderVersion: 1,
				language: 'zh-CN',
				chapterIds: [CHAPTER_ID],
				settings: defaultWorkSettings(),
			})
			await project.write(
				projectFiles.chapter({
					volumeId: VOLUME_ID,
					workId: WORK_ID,
					chapterId: CHAPTER_ID,
				}),
				{
					formatVersion,
					chapterId: CHAPTER_ID,
					title: '第一章',
					sceneIds: [],
					paragraphIds: ['p0001', 'p0002', 'p0003', 'p0004'],
					cg: [],
				},
			)
			const index = new SourceIndex(project.database)
			index.updateChapter(WORK_ID, CHAPTER_ID, [
				{ id: 'p0001', text: '第一段。' },
				{ id: 'p0002', text: '第二段。' },
				{ id: 'p0003', text: '第三段。' },
				{ id: 'p0004', text: '第四段。' },
			])

			const page1 = index.readParagraphPage(WORK_ID, CHAPTER_ID, { limit: 2 })
			expect(page1.paragraphs.map((p) => p.paragraphId)).toEqual([
				'p0001',
				'p0002',
			])
			expect(page1.hasBefore).toBe(false)
			expect(page1.hasAfter).toBe(true)
			expect(page1.cursor).toBeDefined()

			const page2 = index.readParagraphPage(WORK_ID, CHAPTER_ID, {
				limit: 2,
				cursor: page1.cursor,
			})
			expect(page2.paragraphs.map((p) => p.paragraphId)).toEqual([
				'p0003',
				'p0004',
			])
			expect(page2.hasBefore).toBe(true)
			expect(page2.hasAfter).toBe(false)

			const res = await readSourceParagraphs(project, {
				workId: WORK_ID,
				refs: [{ chapterId: CHAPTER_ID, paragraphId: 'p0003' }],
			})
			expect(res.paragraphs).toHaveLength(1)
			expect(res.paragraphs[0]).toMatchObject({
				chapterId: CHAPTER_ID,
				paragraphId: 'p0003',
				text: '第三段。',
				before: '第二段。',
				after: '第四段。',
			})
		} finally {
			project.close()
		}
	})
})
