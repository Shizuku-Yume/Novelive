import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ChatService } from '../../packages/creator/src/chat'
import { projectProposals } from '../../packages/creator/src/chat/project'
import { ChatStore } from '../../packages/creator/src/chat/store'
import { createConfigStore } from '../../packages/creator/src/config'
import { listHistory } from '../../packages/creator/src/editor/history/storage'
import { CreativeRevisions } from '../../packages/creator/src/editor/revisions'
import * as artModels from '../../packages/creator/src/pipeline/art/models'
import {
	readProfiles,
	recordProfile,
} from '../../packages/creator/src/pipeline/postprocess'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import { picture } from '../fixtures/cassettes/m1b-art/fixture'
import {
	assetId,
	directory as cassettes,
	chapterId,
	revisionProject,
	rewritten,
	rule,
	runRevisions,
	scene,
	sceneId,
} from '../fixtures/cassettes/m2-revisions/fixture'
import { ref, series } from '../fixtures/project-schema/seed'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { createTestCipher } from '../fixtures/test-cipher'

let directory: string

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', 'strict')
	directory = await mkdtemp(join(tmpdir(), 'novelive-revisions-'))
})
afterEach(async () => {
	vi.unstubAllEnvs()
	await rm(directory, { recursive: true, force: true })
})

test('both entries rewrite one scene through the writer, apply only checked hunks and redraw with history', async () => {
	const run = await runRevisions(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	const { project, workId, ref: chapter, revisions } = run
	try {
		expect(run.proposal.hunks).toEqual([
			expect.objectContaining({
				afterLineId: null,
				before: [': 暮色中，一只纸船从桥下漂过。 #0001'],
				after: [
					expect.stringMatching(
						/^: 暮色里，一只纸船从桥下慢慢漂过。 #[0-9a-f]{4}$/,
					),
				],
			}),
			expect.objectContaining({
				afterLineId: '0002',
				before: [],
				after: [expect.stringMatching(/^: 远处传来笛声。 #[0-9a-f]{4}$/)],
			}),
		])
		const applied = run.applied.scenes.find((s) => s.sceneId === sceneId)?.nvs
		expect(applied).toContain(': 暮色中，一只纸船从桥下漂过。 #0001')
		expect(applied).toContain(': 桥下很安静。 #0002')
		expect(applied).toContain(run.selected[0].after[0])
		expect(applied).not.toContain('慢慢')
		expect(applied).toContain(`@show ${assetId} center`)
		expect(
			(await listHistory(project, { workId, chapterId })).entries[0],
		).toMatchObject({ origin: 'agent' })
		await expect(
			revisions.applyRewrite({
				workId,
				chapterId,
				sceneId,
				proposalId: run.proposal.proposalId,
				expectedRevision: run.proposal.expectedRevision,
				hunkIds: [run.proposal.hunks[0].id],
			}),
		).rejects.toMatchObject({ code: 'stale_revision' })

		expect(run.rules.rules).toEqual([rule])
		expect(run.prepared).toMatchObject({
			chapterIds: [chapterId],
			payload: { kind: 'rewriteScene' },
		})
		expect(run.chat).toMatchObject({
			status: 'applied',
			rewrite: {
				sceneId,
				hunks: [{ afterLineId: null }, { afterLineId: '0002' }],
			},
		})

		expect(run.redrawn).toMatchObject({ status: 'applied' })
		const history = (await listHistory(project, { workId })).entries.filter(
			(entry) => entry.assetId === assetId,
		)
		expect(history).toHaveLength(1)
		expect(history[0]).toMatchObject({ origin: 'agent', kind: 'image' })
		expect(
			Buffer.compare(
				await project.readFile(String(history[0].previous)),
				run.before,
			),
		).toBe(0)
		expect(
			project.database
				.prepare(
					'SELECT status, version, draw_count FROM asset WHERE work_id = ? AND asset_key = ?',
				)
				.get(workId, assetId),
		).toEqual({ status: 'drawn', version: 1, draw_count: 1 })

		if (run.choices.status !== 'candidates')
			throw new Error('expected a candidate set')
		const [, second] = run.choices.candidates
		// Picking a candidate consumes its whole set: the winner's bytes are
		// installed at the asset path and every candidate file is cleaned up,
		// so compare against a copy taken before the pick.
		const secondBytes = await project.readFile(second.cachePath)
		await revisions.selectImage({
			workId,
			assetId,
			expectedRevision: await revisions.imageRevision(assetId),
			candidateId: second.id,
		})
		const current = await project.readFile(run.path)
		expect(Buffer.compare(current, secondBytes)).toBe(0)
		expect(await revisions.imageRevision(assetId)).not.toBe('stale')
		// Re-picking the consumed candidate is gone, not stale: its files were
		// cleaned up with the set.
		await expect(
			revisions.selectImage({
				workId,
				assetId,
				expectedRevision: await revisions.imageRevision(assetId),
				candidateId: second.id,
			}),
		).rejects.toMatchObject({ code: 'not_found' })

		expect(
			await revisions.redoChapter({
				workId,
				chapterId,
				expectedRevision: (await run.editor.snapshot({ workId, chapterId }))
					.revision,
			}),
		).toBeDefined()
		expect(run.redone).toEqual([chapterId])
		expect(chapter.chapterId).toBe(chapterId)
	} finally {
		project.close()
	}
})

test.each([
	'owner restart',
	'next replacement',
	'new registry entries survive',
	'registry does not precede image',
] as const)(
	'redraw approval and image history commit before installing the new image: %s',
	async (recovery) => {
		const { project, workId, ref, revisions, path } = await revisionProject(
			directory,
			{ directory: cassettes, mode: 'strict' },
		)
		using _opened = project
		const registryFile = projectFiles.assetRegistry({ level: 'series' })
		const registry = await project.read(registryFile)
		const other = {
			id: 'room/day',
			type: 'location',
			path: 'assets/locations/room/day.webp',
			status: 'pending',
			aliases: [],
		} as const
		await project.write(registryFile, {
			...registry,
			entries: [
				...registry.entries.map((entry) => ({
					...entry,
					mattingUnavailableIssue: 'previous draw failed',
				})),
				...(recovery === 'registry does not precede image'
					? [{ ...other, aliases: [] }]
					: []),
			],
		})
		const proposals = projectProposals(project, workId, revisions)
		const store = new ChatStore(project.database, workId)
		const signal = new AbortController().signal
		const prepared = await proposals.prepare(
			{
				kind: 'redrawImage',
				assetId,
				instruction: '光线更柔和',
				reason: 'Redraw',
			},
			signal,
		)
		const id = 'redraw-interrupted'
		store.recordStandaloneProposal(
			{ ...prepared, id, workId, status: 'pending', sessionId: null },
			{ path: projectFiles.work(ref.volumeId, workId).path, revision: '' },
		)
		const chat = new ChatService({
			database: project.database,
			workId,
			cacheDir: directory,
			mainModel() {
				throw new Error('Network forbidden')
			},
			proposals,
			emit() {},
			onError() {},
		})
		const write = project.writeFile.bind(project)
		const before = await project.readFile(path)
		const install = vi
			.spyOn(project, 'writeFile')
			.mockImplementation(async (target, content, guard) => {
				if (target === path) throw new Error('interrupted before image install')
				await write(target, content, guard)
			})
		const resolve = () =>
			chat.resolve(
				{ workId, proposalId: id, decision: { kind: 'approve' } },
				signal,
			)
		try {
			await expect(resolve()).rejects.toThrow(
				'interrupted before image install',
			)
		} finally {
			install.mockRestore()
		}
		expect(await project.readFile(path)).toEqual(before)
		expect(store.proposal(id).proposal.status).toBe('approved')
		expect((await listHistory(project, { workId })).entries).toHaveLength(1)
		const staged = project.database
			.prepare(
				'SELECT path, content FROM file_write_intent WHERE owner_only = 1',
			)
			.all() as { path: string; content: string | Uint8Array }[]
		expect(staged).toHaveLength(4)
		expect(staged.map(({ path }) => path)).toContain(path)
		expect(staged.map(({ path }) => path)).toContain(registryFile.path)
		await expect(resolve()).resolves.toMatchObject({ status: 'resolved' })
		expect((await listHistory(project, { workId })).entries).toHaveLength(1)
		using extra = await Project.open(project.root)
		expect(await extra.readFile(path)).toEqual(before)
		if (
			recovery === 'new registry entries survive' ||
			recovery === 'registry does not precede image'
		) {
			const current = await project.read(registryFile)
			await project.write(registryFile, {
				...current,
				entries:
					recovery === 'new registry entries survive'
						? [...current.entries, { ...other, aliases: [] }]
						: current.entries.map((entry) =>
								entry.id === assetId
									? { ...entry, status: 'placeholder' as const }
									: entry,
							),
			})
			await revisions.imageRevision(
				recovery === 'new registry entries survive' ? assetId : other.id,
			)
			const disk = (await project.read(registryFile)).entries
			if (recovery === 'new registry entries survive')
				expect(disk.map(({ id }) => id)).toContain(other.id)
			else {
				expect(disk.find(({ id }) => id === assetId)?.status).toBe(
					'placeholder',
				)
				expect(await project.readFile(path)).toEqual(before)
			}
			await recordProfile(project, other.path, { mode: 'off', tier: 'anime' })
		}
		if (recovery === 'next replacement') {
			const candidateId = '00000000-0000-0000-0000-000000000001'
			const replacement = await picture(48, 64, true)
			await project.writeFile(
				`candidates/redraw/${assetId}/${candidateId}.webp`,
				replacement,
			)
			const select = async () =>
				revisions.selectImage({
					workId,
					assetId,
					expectedRevision: await revisions.imageRevision(assetId),
					candidateId,
				})
			const blocked = vi
				.spyOn(project, 'writeFile')
				.mockImplementation(async (target, content, guard) => {
					if (target === path) throw new Error('redraw still cannot install')
					await write(target, content, guard)
				})
			try {
				await expect(select()).rejects.toThrow('redraw still cannot install')
			} finally {
				blocked.mockRestore()
			}
			await expect(select()).rejects.toMatchObject({ code: 'stale_revision' })
			await select()
			expect(await project.readFile(path)).toEqual(replacement)
			const history = (await listHistory(project, { workId })).entries
			expect(history).toHaveLength(2)
			const approved = staged.find((intent) => intent.path === path)?.content
			if (!(approved instanceof Uint8Array))
				throw new Error('Expected staged image')
			expect(
				(await project.readFile(String(history[0].previous))).equals(approved),
			).toBe(true)
			expect(await project.readFile(String(history[1].previous))).toEqual(
				before,
			)
			return
		}
		const config = createConfigStore(directory, createTestCipher(), true)
		for (let restart = 0; restart < 2; restart++) {
			const owner = createProduction(
				directory,
				config,
				undefined,
				() => {},
				() => {},
			)
			try {
				await owner.remember(workId, project.root)
				await owner.getQueue()
				expect(await extra.readFile(path)).not.toEqual(before)
				for (const file of staged)
					if (file.content instanceof Uint8Array)
						expect(new Uint8Array(await extra.readFile(file.path))).toEqual(
							file.content,
						)
				const installed = await extra.read(registryFile)
				expect(
					installed.entries.find(({ id }) => id === assetId),
				).toMatchObject({
					status: 'drawn',
				})
				expect(
					installed.entries.find(({ id }) => id === assetId),
				).not.toHaveProperty('mattingUnavailableIssue')
				expect((await readProfiles(extra))[path]).toHaveProperty('profile')
				if (recovery !== 'owner restart') {
					expect(installed.entries).toContainEqual({ ...other, aliases: [] })
					expect((await readProfiles(extra))[other.path]).toEqual({
						profile: { mode: 'off', tier: 'anime' },
					})
				}
				expect(
					extra.database
						.prepare('SELECT count(*) AS count FROM file_write_intent')
						.get(),
				).toEqual({ count: 0 })
				const [history] = (await listHistory(extra, { workId })).entries
				expect(await extra.readFile(String(history.previous))).toEqual(before)
				expect(
					extra.database
						.prepare(
							'SELECT status, version, draw_count FROM asset WHERE work_id = ? AND asset_key = ?',
						)
						.get(workId, assetId),
				).toEqual({ status: 'drawn', version: 1, draw_count: 1 })
				expect((await listHistory(extra, { workId })).entries).toHaveLength(1)
			} finally {
				await owner.close()
			}
		}
	},
)

test('does not propose or redo a shared chapter without source text', async () => {
	const { project, workId, ref, editor, revisions, redone } =
		await revisionProject(directory, { directory: cassettes, mode: 'strict' })
	using imported = project
	const file = projectFiles.work(ref.volumeId, workId)
	await imported.write(file, {
		...(await imported.read(file)),
		derivedFrom: { workId, version: 1 },
	})
	await rm(join(imported.root, projectFiles.chapterText(chapterId)))
	const target = { workId, chapterId }
	const snapshot = await editor.snapshot(target)
	const signal = new AbortController().signal
	await expect(
		projectProposals(imported, workId, revisions).prepare(
			{ kind: 'redoChapter', chapterId, reason: 'Redo' },
			signal,
		),
	).rejects.toMatchObject({ code: 'unsupported' })
	await expect(
		revisions.redoChapter({ ...target, expectedRevision: snapshot.revision }),
	).rejects.toMatchObject({ code: 'unsupported' })
	expect(redone).toEqual([])
	expect(await editor.snapshot(target)).toEqual(snapshot)
})

test('regeneration reports unavailable matting without replacing the original image', async () => {
	vi.stubEnv('NL_MATTING_DIR', join(directory, 'missing-matting'))
	const opaque = await picture(64, 96, false)
	const renderer = vi
		.spyOn(artModels, 'imageRenderer')
		.mockReturnValue(async () => ({ bytes: opaque }))
	try {
		const { project, revisions, workId, path } = await revisionProject(
			directory,
			{
				directory: cassettes,
				mode: 'strict',
			},
		)
		using opened = project
		const original = await opened.readFile(path)
		const expectedRevision = await revisions.imageRevision(assetId)
		await expect(
			revisions.regenerateImage({
				workId,
				assetId,
				expectedRevision,
				// Matches the fixture author's recorded slots fill so the strict
				// cassette serves the painter call; the matting failure path under
				// test is independent of the instruction.
				instruction: '光线更柔和',
				count: 1,
			}),
		).rejects.toMatchObject({
			code: 'unsupported',
			message: '本地去背景不可用；请使用可返回透明底的图片模型。',
		})
		expect(await opened.readFile(path)).toEqual(original)
		expect(await revisions.imageRevision(assetId)).toBe(expectedRevision)
	} finally {
		renderer.mockRestore()
	}
})

test('rewrite applies to compact narration while still rejecting changed bases', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		await run.project.writeFile(
			projectFiles.scene(run.ref, sceneId),
			scene.replace(': 暮色中', ':暮色中'),
		)
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async () => parseScript(rewritten).scenes[0],
				redraw: vi.fn(),
				adoptImage: vi.fn(),
				redo: vi.fn(),
			},
		)
		const proposal = await revisions.rewriteScene({
			workId: run.workId,
			chapterId,
			sceneId,
			expectedRevision: await revisions.chapterRevision(chapterId),
			instruction: 'test',
		})
		const input = { ...proposal, hunkIds: [proposal.hunks[0].id] }
		const applied = await revisions.applyRewrite(input)
		expect(applied.scenes[0].nvs).toContain('慢慢')
		expect(applied.scenes[0].nvs).not.toContain('笛声')
		// Applied proposals are consumed: the rewrite file is removed with the
		// pending entry, so a re-click reports the result as gone.
		await expect(revisions.applyRewrite(input)).rejects.toMatchObject({
			code: 'not_found',
		})
	} finally {
		run.project.close()
	}
})

test('redoing the first chapter at its checkpoint keeps later chapters gated', async () => {
	const project = await Project.create(join(directory, 'checkpoint'), series)
	project.tasks.registerWork({ workId: ref.workId, title: series.title })
	const worker = new ScriptedWorker({ ch1: [], ch2: [] })
	const scheduler = new ChapterScheduler(project.database, worker)
	try {
		scheduler.start(ref.workId, ['ch1', 'ch2'])
		scheduler.confirmVisual(ref.workId)
		await scheduler.idle()
		expect(scheduler.snapshot(ref.workId).phase).toBe('confirm-first')
		expect(() => scheduler.redoChapter(ref.workId, 'ch2')).toThrow()
		const before = worker.calls.length
		scheduler.redoChapter(ref.workId, 'ch1')
		await scheduler.idle()
		expect(worker.calls.slice(before)).toEqual([
			'write:ch1',
			'review:ch1',
			'stage:ch1',
		])
		expect(scheduler.snapshot(ref.workId).phase).toBe('confirm-first')
		expect(worker.count('write:ch2')).toBe(0)
		scheduler.continue(ref.workId)
		await scheduler.idle()
		expect(scheduler.snapshot(ref.workId).phase).toBe('done')
	} finally {
		scheduler.dispose()
		project.close()
	}
})

test('stale bases with an old image stay usable and a redo reruns only that chapter, reusing drawn images', async () => {
	const root = join(directory, 'project')
	const project = await Project.create(root, series)
	project.tasks.registerWork({ workId: ref.workId, title: series.title })
	const worker = new ScriptedWorker({
		ch1: [{ assetId: 'hero/default', kind: 'character' }],
		ch2: [
			{
				assetId: 'hero/default/smile',
				kind: 'expression',
				baseAssetId: 'hero/default',
			},
		],
	})
	const scheduler = new ChapterScheduler(project.database, worker)
	try {
		scheduler.start(ref.workId, ['ch1', 'ch2'])
		scheduler.confirmVisual(ref.workId)
		await scheduler.idle()
		project.database
			.prepare(
				"UPDATE asset SET status = 'stale' WHERE asset_key = 'hero/default'",
			)
			.run()
		scheduler.continue(ref.workId)
		await scheduler.idle()
		expect(worker.count('draw:hero/default/smile')).toBe(1)
		expect(scheduler.snapshot(ref.workId)).toMatchObject({
			phase: 'done',
			chapters: [{ status: 'published' }, { status: 'published' }],
		})

		const before = [...worker.calls]
		scheduler.redoChapter(ref.workId, 'ch1')
		await scheduler.idle()
		expect(worker.calls.slice(before.length)).toEqual([
			'write:ch1',
			'review:ch1',
			'stage:ch1',
		])
		expect(worker.count('draw:hero/default')).toBe(1)
		expect(scheduler.snapshot(ref.workId).chapters[0]).toMatchObject({
			status: 'published',
		})
	} finally {
		scheduler.dispose()
		project.close()
	}
})

test('reconciles compatible open-editor undo steps across a partial rewrite and discards overwritten line undo', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		const target = { workId: run.workId, chapterId }
		// Give the chapter a second scene so an undo step outside the rewritten
		// scene can be proven to survive a partial rewrite.
		const secondSceneId = '11223344'
		const chapterFile = projectFiles.chapter(run.ref)
		const chapterRecord = await run.project.read(chapterFile)
		await run.project.write(chapterFile, {
			...chapterRecord,
			paragraphIds: ['p0001', 'p0002'],
			sceneIds: [sceneId, secondSceneId],
		})
		await run.project.writeFile(
			projectFiles.chapterText(chapterId),
			'暮色中，一只纸船从桥下漂过。\n\n夜风吹过岸边。',
		)
		await run.project.writeFile(
			projectFiles.scene(run.ref, secondSceneId),
			'scene 岸边\nsource p0002\n\n: 夜风吹过岸边。 #0003\n',
		)
		const opened = await run.editor.open(target)
		const session = { ...target, editorId: opened.editorId }
		const otherSceneEdit = await run.editor.editLine({
			...session,
			sceneId: secondSceneId,
			expectedRevision: opened.chapter.revision,
			edit: {
				kind: 'text',
				lineId: '0003',
				previous: ': 夜风吹过岸边。',
				next: ': 夜风依然吹过岸边。',
			},
		})
		const edited = await run.editor.editLine({
			...session,
			sceneId,
			expectedRevision: otherSceneEdit.revision,
			edit: {
				kind: 'text',
				lineId: '0002',
				previous: ': 桥下很安静。',
				next: ': 桥下依然很安静。',
			},
		})
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async (_chapterId, current) =>
					parseScript(
						current.nvs.includes('依然') && current.nvs.includes('0002')
							? rewritten.replace(': 桥下很安静。', ': 桥下依然很安静。')
							: rewritten,
					).scenes[0],
				redraw: vi.fn(),
				adoptImage: vi.fn(),
				redo: vi.fn(),
			},
		)
		const proposal = await revisions.rewriteScene({
			...target,
			sceneId,
			expectedRevision: edited.revision,
			instruction: 'test',
		})
		const firstHunkOnly = await revisions.applyRewrite({
			...proposal,
			hunkIds: [proposal.hunks[0].id],
		})
		expect(firstHunkOnly.scenes[0].nvs).toContain('慢慢')
		expect(firstHunkOnly.scenes[0].nvs).toContain(': 桥下依然很安静。 #0002')
		const undone = await run.editor.undo({
			...session,
			expectedRevision: firstHunkOnly.revision,
		})
		expect(undone.chapter.scenes[0].nvs).toContain('慢慢')
		expect(undone.chapter.scenes[0].nvs).toContain(': 桥下很安静。 #0002')

		const secondEdit = await run.editor.editLine({
			...session,
			sceneId,
			expectedRevision: undone.chapter.revision,
			edit: {
				kind: 'text',
				lineId: '0002',
				previous: ': 桥下很安静。',
				next: ': 桥下不再安静。',
			},
		})
		const fullProposal = await revisions.rewriteScene({
			...target,
			sceneId,
			expectedRevision: secondEdit.revision,
			instruction: 'test',
		})
		const appliedFull = await revisions.applyRewrite({
			...fullProposal,
			hunkIds: fullProposal.hunks.map(({ id }) => id),
		})
		const undoneOtherScene = await run.editor.undo({
			...session,
			expectedRevision: appliedFull.revision,
		})
		// The rewritten scene's own overwritten edit was dropped, but the edit in
		// the untouched second scene survived and undoes cleanly.
		expect(undoneOtherScene.chapter.scenes[0].nvs).toBe(
			appliedFull.scenes[0].nvs,
		)
		expect(undoneOtherScene.chapter.scenes[1].nvs).toContain(
			': 夜风吹过岸边。 #0003',
		)
		expect(undoneOtherScene.chapter.scenes[1].nvs).not.toContain('依然')
		// 空 undo（栈已空）返回同样的章节快照与空 undone 批次——
		// 章节内容不变、undoLines 一致，且没有可重做的编辑。
		const emptyUndo = await run.editor.undo({
			...session,
			expectedRevision: undoneOtherScene.chapter.revision,
		})
		expect(emptyUndo.chapter).toEqual(undoneOtherScene.chapter)
		expect(emptyUndo.undone).toEqual([])
		expect(emptyUndo.undoLines).toEqual(undoneOtherScene.undoLines)
	} finally {
		run.project.close()
	}
})

test('regenerateImage generates multiple candidates concurrently within image concurrency', async () => {
	const run = await revisionProject(directory, {
		directory: cassettes,
		mode: 'strict',
	})
	try {
		const png = await picture(64, 96, true)
		let active = 0
		let peak = 0
		let started = 0
		const release = Promise.withResolvers<void>()
		const revisions = new CreativeRevisions(
			run.project,
			run.workId,
			run.editor,
			{
				rewriteScene: async () => parseScript(rewritten).scenes[0],
				redraw: async (_assetId, target) => {
					active++
					peak = Math.max(peak, active)
					started++
					if (started >= 2) release.resolve()
					await release.promise
					await run.project.writeFile(target.path, png)
					active--
					return { status: 'drawn' }
				},
				adoptImage: vi.fn().mockResolvedValue(run.path),
				redo: vi.fn(),
				imageConcurrency: 2,
			},
		)
		const result = await revisions.regenerateImage({
			workId: run.workId,
			assetId,
			expectedRevision: await revisions.imageRevision(assetId),
			count: 4,
		})
		expect(result.status).toBe('candidates')
		if (result.status !== 'candidates') throw new Error('Expected candidates')
		expect(result.candidates).toHaveLength(4)
		expect(peak).toBe(2)
	} finally {
		run.project.close()
	}
})
