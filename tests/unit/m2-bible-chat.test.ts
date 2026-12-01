import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { bibleRevision } from '../../packages/creator/src/bible/editing'
import { sourceRevision } from '../../packages/creator/src/bible/editing/sources'
import { ChatService } from '../../packages/creator/src/chat'
import {
	projectChat,
	projectProposals,
} from '../../packages/creator/src/chat/project'
import {
	approvePending,
	ChatStore,
} from '../../packages/creator/src/chat/store'
import { createConfigStore } from '../../packages/creator/src/config'
import { reconcileAuditedWrites } from '../../packages/creator/src/editor/history/storage'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import { readBible } from '../../packages/creator/src/synthesis/patch'
import { model } from '../fixtures/cassettes/m2-chat/fixture'
import { ref, seed } from '../fixtures/project-schema/seed'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { createTestCipher } from '../fixtures/test-cipher'

let directory: string
let project: Project
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-bible-chat-'))
	await seed(join(directory, 'project'))
	project = await Project.open(join(directory, 'project'))
})
afterEach(async () => {
	project.close()
	await rm(directory, { recursive: true, force: true })
})

test('production chat includes the current editor position in model instructions', async () => {
	const config = createConfigStore(
		join(directory, 'profile'),
		createTestCipher(),
		true,
	)
	await config.update({
		models: { main: { ...model, maxOutputTokens: 128, inheritFast: false } },
	})
	let request = ''
	let finish!: () => void
	const completed = new Promise<void>((resolve) => {
		finish = resolve
	})
	const chat = await projectChat(
		project,
		ref.workId,
		config,
		directory,
		{
			mode: 'replay',
			directory: join(directory, 'empty-cassette'),
			fetch: async (input, init) => {
				request = await new Request(input, init).text()
				return new Response(
					'data: {"choices":[{"index":0,"delta":{"content":"好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
		(event) => {
			if (event.payload.status !== 'streaming') finish()
		},
	)
	try {
		const { session } = chat.create()
		chat.send(
			{
				workId: ref.workId,
				sessionId: session.sessionId,
				expectedHeadId: null,
				parentId: null,
				content: { text: '重写这里', attachmentIds: [] },
				position: {
					kind: 'editor',
					chapterId: ref.chapterId,
					sceneId: 'aabbccdd',
					sourceIds: ['p0001'],
				},
			},
			new AbortController().signal,
		)
		await completed
		const { messages } = JSON.parse(request)
		expect(messages[0].content).toContain('aabbccdd')
		expect(messages[0].content).toContain(ref.chapterId)
		expect(messages[0].content).toContain('p0001')
	} finally {
		await chat.close()
	}
})

test('chat opens an imported work before production and preserves existing scheduler state on reopen', async () => {
	project.database.prepare('DELETE FROM task WHERE work_id = ?').run(ref.workId)
	project.database.prepare('DELETE FROM work WHERE work_id = ?').run(ref.workId)
	const options = {
		database: project.database,
		workId: ref.workId,
		cacheDir: directory,
		mainModel() {
			throw new Error('Network forbidden')
		},
		emit() {},
		onError() {},
	}
	const unwired = new ChatService(options)
	expect(() => unwired.create()).toThrow('FOREIGN KEY constraint failed')
	await unwired.close()
	const config = createConfigStore(
		join(directory, 'profile'),
		createTestCipher(),
		true,
	)
	const chat = await projectChat(
		project,
		ref.workId,
		config,
		directory,
		{ mode: 'strict' },
		() => {},
	)
	try {
		expect(chat.create('Imported work').session.title).toBe('Imported work')
		project.database
			.prepare('UPDATE work SET settings_rev = 7, status = ? WHERE work_id = ?')
			.run('paused', ref.workId)
		const reopened = await projectChat(
			project,
			ref.workId,
			config,
			directory,
			{ mode: 'strict' },
			() => {},
		)
		await reopened.close()
		expect(
			project.database
				.prepare('SELECT settings_rev, status FROM work WHERE work_id = ?')
				.get(ref.workId),
		).toEqual({ settings_rev: 7, status: 'paused' })
		await expect(
			projectChat(
				project,
				'foreign',
				config,
				directory,
				{ mode: 'strict' },
				() => {},
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await chat.close()
	}
})

test.each(['crashed', 'stopped'] as const)(
	'a running chapter redo is reported correctly when production is %s',
	async (reason) => {
		const initial = new ChatService({
			database: project.database,
			workId: ref.workId,
			cacheDir: directory,
			mainModel: () => model,
			emit() {},
			onError() {},
		})
		const {
			session: { sessionId },
		} = initial.create()
		await initial.close()

		const worker = new ScriptedWorker()
		const scheduler = new ChapterScheduler(project.database, worker)
		scheduler.start(ref.workId, [ref.chapterId])
		scheduler.confirmVisual(ref.workId)
		await scheduler.idle()
		worker.hold(`write:${ref.chapterId}`)
		scheduler.redoChapter(ref.workId, ref.chapterId)
		const task = project.database.prepare(
			"SELECT task_id, status FROM task WHERE work_id = ? AND kind = 'chapter'",
		)
		const running = task.get(ref.workId)
		expect(running).toMatchObject({ status: 'running' })
		const now = Date.now()
		project.database
			.prepare(`INSERT INTO proposal
				(proposal_id, work_id, session_id, kind, prompt, payload, status, created_at, resolved_at)
				VALUES ('redo-at-shutdown', ?, ?, 'redoChapter', 'Redo chapter', ?, 'approved', ?, ?)`)
			.run(
				ref.workId,
				sessionId,
				JSON.stringify({
					chapterIds: [ref.chapterId],
					payload: {
						kind: 'redoChapter',
						chapterId: ref.chapterId,
						expectedRevision: 'r1',
					},
					job: { jobId: `redoChapter:${ref.chapterId}` },
				}),
				now,
				now,
			)

		if (reason === 'stopped') scheduler.stop(ref.workId)
		scheduler.dispose()
		await scheduler.idle()
		const restarted = new ChapterScheduler(
			project.database,
			new ScriptedWorker(),
		)
		expect(task.get(ref.workId)).toEqual({ ...running, status: 'interrupted' })
		expect(
			project.database
				.prepare('SELECT status, pause_reason FROM work WHERE work_id = ?')
				.get(ref.workId),
		).toEqual({ status: 'paused', pause_reason: reason })

		const config = createConfigStore(
			join(directory, 'profile'),
			createTestCipher(),
			true,
		)
		await config.update({
			models: { main: { ...model, maxOutputTokens: 128, inheritFast: false } },
		})
		const chat = await projectChat(
			project,
			ref.workId,
			config,
			directory,
			{
				mode: 'replay',
				fetch: async () =>
					new Response(
						'data: {"choices":[{"index":0,"delta":{"content":"好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
						{ headers: { 'content-type': 'text/event-stream' } },
					),
			},
			() => {},
		)
		const results = () =>
			chat
				.get(sessionId)
				.entries.flatMap((entry) =>
					entry.kind === 'message' && entry.role === 'user'
						? entry.parts.flatMap((part) =>
								part.type === 'text' ? [part.text] : [],
							)
						: [],
				)
		try {
			await setImmediate()
			if (reason === 'crashed') {
				expect(results()).toEqual([])
				restarted.continue(ref.workId)
				await restarted.idle()
				expect(task.get(ref.workId)).toEqual({ ...running, status: 'done' })
			}
			const status = reason === 'crashed' ? 'done' : 'cancelled'
			await vi.waitFor(
				() => {
					expect(results()).toEqual([
						expect.stringContaining(`status="${status}"`),
					])
				},
				{ timeout: 4500 },
			)
		} finally {
			await chat.close()
			restarted.dispose()
		}
	},
	10000,
)

test('project proposal preparation stamps current Bible revision without writing, including empty patches', async () => {
	const actions = projectProposals(project, ref.workId)
	const signal = new AbortController().signal
	const before = await readBible(project)
	const change = {
		id: 'boat',
		original: 'boat',
		written: 'Boat',
		category: 'object',
		status: 'candidate' as const,
	}
	const prepared = await actions.prepare(
		{
			kind: 'glossary',
			volumeId: ref.volumeId,
			changes: [change],
			reason: 'Fix terminology',
		},
		signal,
	)
	expect(prepared).toEqual({
		prompt: 'Fix terminology',
		chapterIds: [ref.chapterId],
		payload: {
			kind: 'glossary',
			volumeId: ref.volumeId,
			changes: [change],
			expectedRevision: bibleRevision(before),
		},
	})
	expect(
		await actions.prepare(
			{
				kind: 'bible',
				volumeId: ref.volumeId,
				changes: [],
				reason: 'No changes',
			},
			signal,
		),
	).toMatchObject({
		payload: {
			kind: 'bible',
			changes: [],
			expectedRevision: bibleRevision(before),
		},
	})
	expect(await readBible(project)).toEqual(before)
})

test('project proposal preparation rejects foreign work and cancellation', async () => {
	const signal = new AbortController().signal
	const intent = {
		kind: 'bible' as const,
		volumeId: ref.volumeId,
		changes: [],
		reason: 'Test',
	}
	await expect(
		projectProposals(project, 'foreign').prepare(intent, signal),
	).rejects.toMatchObject({ code: 'not_found' })
	const actions = projectProposals(project, ref.workId)
	const controller = new AbortController()
	controller.abort()
	await expect(
		actions.prepare(intent, controller.signal),
	).rejects.toMatchObject({ name: 'AbortError' })
	expect(
		project.database.prepare('SELECT COUNT(*) AS n FROM proposal').get(),
	).toEqual({ n: 0 })
})

test('requirements proposal prepares with the current notes and applies them at the stamped revision', async () => {
	const actions = projectProposals(project, ref.workId)
	const signal = new AbortController().signal
	const prepared = await actions.prepare(
		{
			kind: 'requirements',
			text: 'Use present tense.',
			reason: 'Tighter prose',
		},
		signal,
	)
	expect(prepared.prompt).toBe('Tighter prose')
	expect(prepared.chapterIds).toEqual([ref.chapterId])
	expect(prepared.payload).toMatchObject({
		kind: 'requirements',
		previous: '',
		next: 'Use present tense.',
	})
	if (prepared.payload.kind !== 'requirements') throw new Error('wrong kind')
	const proposal = {
		workId: ref.workId,
		id: 'prop-requirements',
		sessionId: null,
		prompt: prepared.prompt,
		chapterIds: prepared.chapterIds,
		payload: prepared.payload,
		status: 'pending' as const,
	}
	expect(await actions.applyIfCurrent(proposal, signal)).toEqual({
		status: 'applied',
	})
	const work = await project.read(projectFiles.work(ref.volumeId, ref.workId))
	expect(work.settings.requirements).toBe('Use present tense.')
	// The settings revision moved: replaying the same proposal is stale.
	expect(await actions.applyIfCurrent(proposal, signal)).toEqual({
		status: 'stale',
	})
	// The write is audited in the edit history.
	const rows = project.database
		.prepare(
			"SELECT kind, origin FROM history WHERE work_id = ? AND kind = 'requirements'",
		)
		.all(ref.workId)
	expect(rows).toEqual([{ kind: 'requirements', origin: 'agent' }])
})

test.each(['requirements', 'rule', 'bible'] as const)(
	'recovers a %s approval interrupted after writing its first file',
	async (kind) => {
		const file = projectFiles.work(ref.volumeId, ref.workId)
		const scope = { level: 'series' } as const
		const character = projectFiles.character(scope, 'ada')
		const location = projectFiles.location(scope, 'room')
		const signal = new AbortController().signal
		const createChat = () =>
			new ChatService({
				database: project.database,
				workId: ref.workId,
				cacheDir: directory,
				mainModel() {
					throw new Error('Network forbidden')
				},
				proposals: projectProposals(project, ref.workId),
				emit() {},
				onError() {},
			})
		const { prompt, payload, chapterIds } = await projectProposals(
			project,
			ref.workId,
		).prepare(
			kind === 'requirements'
				? { kind, text: 'Use present tense.', reason: 'Tighter prose' }
				: kind === 'rule'
					? {
							kind,
							scope: 'work',
							rule: 'No flashbacks.',
							reason: 'Tighter prose',
						}
					: {
							kind,
							volumeId: ref.volumeId,
							reason: 'Add settings',
							changes: [
								{
									kind: 'character',
									op: 'add',
									entry: {
										id: 'ada',
										name: 'Ada',
										aliases: [],
										status: 'candidate',
									},
								},
								{
									kind: 'location',
									op: 'add',
									entry: {
										id: 'room',
										name: 'Room',
										description: 'A room.',
										status: 'candidate',
									},
								},
							],
						},
			signal,
		)
		const id = 'approval-kill-point'
		new ChatStore(project.database, ref.workId).recordStandaloneProposal(
			{
				id,
				workId: ref.workId,
				sessionId: null,
				status: 'pending',
				prompt,
				payload,
				chapterIds,
			},
			{
				path: file.path,
				revision: sourceRevision(
					JSON.parse((await project.readFile(file.path)).toString()),
				),
				bases: [
					{ kind: 'character', id: 'ada', revision: sourceRevision([]) },
					{ kind: 'location', id: 'room', revision: sourceRevision([]) },
				],
			},
		)
		const decision = {
			workId: ref.workId,
			proposalId: id,
			decision: { kind: 'approve' },
		} as const
		const chat = createChat()
		const write = project.writeFile.bind(project)
		vi.spyOn(project, 'writeFile').mockImplementation(
			async (path, content, install) => {
				await write(path, content, install)
				if (path === (kind === 'bible' ? character.path : file.path))
					throw new Error('simulated process exit')
			},
		)
		await expect(chat.resolve(decision, signal)).rejects.toThrow(
			'simulated process exit',
		)
		if (kind === 'bible')
			await expect(project.readFile(location.path)).rejects.toMatchObject({
				code: 'ENOENT',
			})
		await chat.close()
		for (let i = 0; i < 2; i++) {
			project.close()
			project = await Project.open(join(directory, 'project'))
			const restarted = createChat()
			try {
				expect(await restarted.resolve(decision, signal)).toMatchObject({
					status: 'resolved',
					proposal: { status: 'approved' },
				})
				if (kind === 'bible') {
					expect((await project.read(character)).entries).toMatchObject([
						{ id: 'ada' },
					])
					expect((await project.read(location)).entries).toMatchObject([
						{ id: 'room' },
					])
				} else {
					const { settings } = await project.read(file)
					if (kind === 'requirements')
						expect(settings.requirements).toBe('Use present tense.')
					else expect(settings.rules).toEqual(['No flashbacks.'])
					expect(
						project.database
							.prepare('SELECT count(*) AS n FROM history WHERE kind = ?')
							.get(kind === 'rule' ? 'rules' : kind)?.n,
					).toBe(1)
					expect(
						project.database
							.prepare('SELECT settings_rev FROM work WHERE work_id = ?')
							.get(ref.workId)?.settings_rev,
					).toBe(1)
				}
				expect(
					project.database
						.prepare('SELECT count(*) AS n FROM file_write_intent')
						.get()?.n,
				).toBe(0)
			} finally {
				await restarted.close()
			}
		}
	},
)

test.each([
	'on restart',
	'with a captured replay',
	'before an older edit is installed',
	'with a proposal prepared before the older approval',
] as const)(
	'does not replay an older Bible edit over a newer approval (%s)',
	async (mode) => {
		const root = join(directory, 'project')
		using replayProject =
			mode === 'with a captured replay' ? await Project.open(root) : undefined
		const file = projectFiles.character({ level: 'series' }, 'ada')
		const preparedBefore =
			mode === 'with a proposal prepared before the older approval'
		const beforeInstall =
			mode === 'before an older edit is installed' || preparedBefore
		if (beforeInstall)
			await project.write(file, {
				formatVersion,
				entries: [
					{
						id: 'ada',
						name: 'Ada originally',
						aliases: [],
						status: 'confirmed',
					},
				],
			})
		const workFile = projectFiles.work(ref.volumeId, ref.workId)
		const signal = new AbortController().signal
		const actions = projectProposals(project, ref.workId)
		const store = new ChatStore(project.database, ref.workId)
		const chat = new ChatService({
			database: project.database,
			workId: ref.workId,
			cacheDir: directory,
			mainModel() {
				throw new Error('Network forbidden')
			},
			proposals: actions,
			emit() {},
			onError() {},
		})
		const source = {
			path: workFile.path,
			revision: sourceRevision(
				JSON.parse((await project.readFile(workFile.path)).toString()),
			),
		}
		const prepare = async (
			id: string,
			name: string,
			op: 'add' | 'update',
			characterId = 'ada',
		) => {
			const entry = {
				id: characterId,
				name,
				aliases: [],
				status: 'candidate' as const,
			}
			const prepared = await actions.prepare(
				{
					kind: 'bible',
					volumeId: ref.volumeId,
					reason: name,
					changes: [{ kind: 'character', op, entry }],
				},
				signal,
			)
			const bible = await readBible(project)
			store.recordStandaloneProposal(
				{
					...prepared,
					id,
					workId: ref.workId,
					sessionId: null,
					status: 'pending',
				},
				{
					...source,
					bases: [
						{
							kind: 'character',
							id: characterId,
							revision: sourceRevision(
								bible.character.filter(
									(character) => character.id === characterId,
								),
							),
						},
					],
				},
			)
		}
		const resolve = (id: string) =>
			chat.resolve(
				{ workId: ref.workId, proposalId: id, decision: { kind: 'approve' } },
				signal,
			)
		const write = project.writeFile.bind(project)
		const captured = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		let recovery: Promise<number> | undefined
		try {
			if (preparedBefore) await prepare('newer', 'Bea', 'add', 'bea')
			await prepare(
				'older',
				beforeInstall ? 'Ada revised' : 'Ada',
				beforeInstall ? 'update' : 'add',
			)
			const spy = vi
				.spyOn(project, 'writeFile')
				.mockImplementation(async (...args) => {
					if (beforeInstall && args[0] === file.path)
						throw new Error('interrupted before installing intent')
					await write(...args)
					if (args[0] === file.path)
						throw new Error('interrupted before clearing intent')
				})
			await expect(resolve('older')).rejects.toThrow(
				beforeInstall
					? 'interrupted before installing intent'
					: 'interrupted before clearing intent',
			)
			spy.mockRestore()
			expect(store.proposal('older').proposal.status).toBe('approved')
			if (beforeInstall)
				expect((await project.read(file)).entries[0]?.name).toBe(
					'Ada originally',
				)
			if (replayProject) {
				const replayWrite = replayProject.writeFile.bind(replayProject)
				vi.spyOn(replayProject, 'writeFile').mockImplementation(
					async (...args) => {
						if (args[0] === file.path) {
							captured.resolve()
							await release.promise
						}
						await replayWrite(...args)
					},
				)
				recovery = reconcileAuditedWrites(replayProject)
				await Promise.race([
					captured.promise,
					recovery.then(() => {
						throw new Error('Replay did not select the old intent')
					}),
				])
			}
			if (!preparedBefore) {
				if (beforeInstall) await prepare('newer', 'Bea', 'add', 'bea')
				else await prepare('newer', 'Ada revised', 'update')
			}
			expect(await resolve('newer')).toMatchObject({
				proposal: { status: 'approved' },
			})
			if (beforeInstall)
				expect(
					(
						await project.read(
							projectFiles.character({ level: 'series' }, 'bea'),
						)
					).entries[0]?.name,
				).toBe('Bea')
			expect((await project.read(file)).entries[0]?.name).toBe('Ada revised')
		} finally {
			release.resolve()
			await chat.close()
			await recovery
		}
		expect((await project.read(file)).entries[0]?.name).toBe('Ada revised')
		project.close()
		project = await Project.open(root)
		expect((await project.read(file)).entries[0]?.name).toBe('Ada revised')
		expect(
			new ChatStore(project.database, ref.workId).proposal('newer').proposal
				.status,
		).toBe('approved')
	},
)

test('rule proposal validates scope, prepares with chapter impact, and appends the rule once', async () => {
	const actions = projectProposals(project, ref.workId)
	const signal = new AbortController().signal
	await expect(
		actions.prepare(
			{
				kind: 'rule',
				scope: 'chapter',
				rule: 'No flashbacks.',
				reason: 'Test',
			},
			signal,
		),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await expect(
		actions.prepare(
			{
				kind: 'rule',
				scope: 'chapter',
				chapterId: 'missing-chapter',
				rule: 'No flashbacks.',
				reason: 'Test',
			},
			signal,
		),
	).rejects.toMatchObject({ code: 'not_found' })
	const prepared = await actions.prepare(
		{
			kind: 'rule',
			scope: 'chapter',
			chapterId: ref.chapterId,
			rule: 'No flashbacks.',
			reason: 'Keep the scene linear',
		},
		signal,
	)
	expect(prepared.chapterIds).toEqual([ref.chapterId])
	expect(prepared.payload).toMatchObject({
		kind: 'rule',
		scope: 'chapter',
		chapterId: ref.chapterId,
		rule: 'No flashbacks.',
	})
	const proposal = {
		workId: ref.workId,
		id: 'prop-rule',
		sessionId: null,
		prompt: prepared.prompt,
		chapterIds: prepared.chapterIds,
		payload: prepared.payload,
		status: 'pending' as const,
	}
	expect(await actions.applyIfCurrent(proposal, signal)).toEqual({
		status: 'applied',
	})
	const work = await project.read(projectFiles.work(ref.volumeId, ref.workId))
	expect(work.settings.chapterRules[ref.chapterId]).toEqual(['No flashbacks.'])
	expect(await actions.applyIfCurrent(proposal, signal)).toEqual({
		status: 'stale',
	})
})

test('work-scoped rule proposal lands in work rules and duplicates are rejected at prepare', async () => {
	const actions = projectProposals(project, ref.workId)
	const signal = new AbortController().signal
	const prepared = await actions.prepare(
		{
			kind: 'rule',
			scope: 'work',
			rule: 'Write in present tense.',
			reason: 'Style',
		},
		signal,
	)
	expect(prepared.chapterIds).toEqual([ref.chapterId])
	const proposal = {
		workId: ref.workId,
		id: 'prop-rule-work',
		sessionId: null,
		prompt: prepared.prompt,
		chapterIds: prepared.chapterIds,
		payload: prepared.payload,
		status: 'pending' as const,
	}
	expect(await actions.applyIfCurrent(proposal, signal)).toEqual({
		status: 'applied',
	})
	const work = await project.read(projectFiles.work(ref.volumeId, ref.workId))
	expect(work.settings.rules).toEqual(['Write in present tense.'])
	await expect(
		actions.prepare(
			{
				kind: 'rule',
				scope: 'work',
				rule: 'Write in present tense.',
				reason: 'Again',
			},
			signal,
		),
	).rejects.toMatchObject({ code: 'invalid_config' })
})

test.each(['done', 'failed'] as const)(
	'owner restart picks up queued re-synthesis and records %s without rerunning terminal jobs',
	async (terminal) => {
		const { workId, volumeId } = ref
		const id = 'durable-resynthesis'
		const actions = projectProposals(project, workId)
		const signal = new AbortController().signal
		const prepared = await actions.prepare(
			{ kind: 'resynthesizeVolume', volumeId, reason: 'Source changed' },
			signal,
		)
		if (prepared.payload.kind !== 'resynthesizeVolume')
			throw new Error('wrong kind')
		const file = projectFiles.work(volumeId, workId)
		await project.write(file, { ...(await project.read(file)), chapterIds: [] })
		const store = new ChatStore(project.database, workId)
		const proposal = {
			...prepared,
			id,
			workId,
			sessionId: null,
			status: 'pending' as const,
		}
		store.recordStandaloneProposal(proposal, { path: file.path, revision: '' })
		const config = createConfigStore(directory, createTestCipher(), true)
		if (terminal === 'done')
			await config.update({
				models: {
					main: { ...model, maxOutputTokens: 128, inheritFast: false },
				},
			})
		const openOwner = () =>
			createProduction(
				directory,
				config,
				undefined,
				() => {},
				() => {},
			)
		const owner = openOwner()
		const select = project.database.prepare(
			'SELECT status FROM resynthesis_job WHERE proposal_id = ?',
		)
		try {
			await owner.remember(workId, project.root)
			await expect(
				owner.resynthesizeVolume(
					project,
					workId,
					volumeId,
					signal,
					id,
					prepared.payload.expectedRevision,
					() => {
						throw new Error('approval transaction stopped')
					},
				),
			).rejects.toThrow('approval transaction stopped')
			expect(select.get(id)).toBeUndefined()
			expect(store.proposal(id).proposal.status).toBe('pending')
		} finally {
			await owner.close()
		}
		project.database.exec('BEGIN')
		approvePending(project.database, proposal)
		project.database
			.prepare(
				'INSERT INTO resynthesis_job (proposal_id, work_id, volume_id) VALUES (?, ?, ?)',
			)
			.run(id, workId, volumeId)
		project.database.exec('COMMIT')
		expect(select.get(id)).toEqual({ status: 'queued' })
		const restarted = openOwner()
		const unavailable =
			terminal === 'failed'
				? vi
						.spyOn(config, 'resolveRoleModel')
						.mockRejectedValueOnce(new Error('model unavailable'))
				: undefined
		try {
			await restarted.getQueue()
			await expect.poll(() => select.get(id)).toEqual({ status: terminal })
		} finally {
			unavailable?.mockRestore()
			await restarted.close()
		}
		const next = openOwner()
		const models = vi.spyOn(config, 'resolveRoleModel')
		try {
			await next.getQueue()
		} finally {
			await next.close()
		}
		expect(models).not.toHaveBeenCalled()
		expect(store.proposal(id).proposal.status).toBe('approved')
	},
)

test.each([
	['queued', 'done', 'registered'],
	['queued', 'failed', 'registered'],
	['missing', 'cancelled', 'registered'],
	['done', 'done', 'registered'],
	['failed', 'failed', 'registered'],
	['queued', 'done', 'unregistered'],
	['done', 'done', 'unregistered'],
] as const)(
	'recovers re-synthesis chat job after restart: %s → %s (%s)',
	async (initial, expected, registration) => {
		const { workId, volumeId } = ref
		const id = 'resynthesis-chat-at-shutdown'
		const jobId = `resynthesizeVolume:${volumeId}`
		const signal = new AbortController().signal
		const proposed = await projectProposals(project, workId).prepare(
			{ kind: 'resynthesizeVolume', volumeId, reason: 'Source changed' },
			signal,
		)
		const file = projectFiles.work(volumeId, workId)
		await project.write(file, { ...(await project.read(file)), chapterIds: [] })
		const store = new ChatStore(project.database, workId)
		const { sessionId } = store.create('Resynthesis')
		const now = Date.now()
		project.database
			.prepare(`INSERT INTO proposal
		(proposal_id, work_id, session_id, kind, prompt, payload, status, created_at, resolved_at)
		VALUES (?, ?, ?, 'resynthesizeVolume', ?, ?, 'approved', ?, ?)`)
			.run(
				id,
				workId,
				sessionId,
				proposed.prompt,
				JSON.stringify(
					registration === 'unregistered'
						? proposed
						: { ...proposed, job: { jobId } },
				),
				now,
				now,
			)
		if (initial !== 'missing')
			project.database
				.prepare(`INSERT INTO resynthesis_job
			(proposal_id, work_id, volume_id, status) VALUES (?, ?, ?, ?)`)
				.run(id, workId, volumeId, initial)
		await mkdir(join(directory, 'projects'))
		await writeFile(join(directory, 'projects', workId), project.root)
		const openRuntime = () =>
			createCreatorRuntime({
				dataDir: directory,
				generation: 1,
				cipher: createTestCipher(),
				keychainAvailable: true,
			})
		const runtime = openRuntime()
		const release = Promise.withResolvers<void>()
		const resolveModel = runtime.config.resolveRoleModel.bind(runtime.config)
		const models = vi
			.spyOn(runtime.config, 'resolveRoleModel')
			.mockImplementation(async (role) => {
				if (role === 'organizer') {
					await release.promise
					if (expected === 'failed') throw new Error('model unavailable')
				}
				return resolveModel(role)
			})
		const results = () =>
			store.entries(sessionId).flatMap((entry) => {
				const message = store.project(entry)
				return message.kind === 'message' && message.role === 'user'
					? message.parts.flatMap((part) =>
							part.type === 'text' ? [part.text] : [],
						)
					: []
			})
		try {
			await runtime.config.update({
				models: {
					main: { ...model, maxOutputTokens: 128, inheritFast: false },
				},
			})
			if (initial === 'queued') {
				await runtime.registry.run('production.getQueue', {}, signal)
				await vi.waitFor(() => expect(models).toHaveBeenCalledWith('organizer'))
			}
			await runtime.registry.run('chat.get', { workId, sessionId }, signal)
			if (initial === 'queued') expect(results()).toEqual([])
			release.resolve()
			await expect
				.poll(results)
				.toEqual([
					expect.stringContaining(
						`<job-result job="${jobId}" status="${expected}">`,
					),
				])
			if (initial === 'queued')
				expect(
					project.database
						.prepare('SELECT status FROM resynthesis_job WHERE proposal_id = ?')
						.get(id),
				).toEqual({ status: expected })
		} finally {
			release.resolve()
			models.mockRestore()
			await runtime.shutdown()
		}
		if (registration === 'unregistered') {
			const restarted = openRuntime()
			try {
				await restarted.registry.run('chat.get', { workId, sessionId }, signal)
			} finally {
				await restarted.shutdown()
			}
			expect(results()).toHaveLength(1)
			expect(store.jobs()).toEqual([])
		}
	},
)

test('resynthesizeVolume proposal prepares with the volume chapters and reports a job when applied', async () => {
	const outcome = {
		status: 'done' as const,
		summary: '卷「第一卷」重新综合完成',
	}
	const actions = projectProposals(project, ref.workId, undefined, {
		async resynthesizeVolume(volumeId) {
			expect(volumeId).toBe(ref.volumeId)
			return {
				status: 'applied' as const,
				job: {
					jobId: `resynthesizeVolume:${volumeId}`,
					summary: '重新综合已开始',
					watch: async () => outcome,
				},
			}
		},
		async watchChapterRedo() {
			throw new Error('not used here')
		},
	})
	const signal = new AbortController().signal
	const prepared = await actions.prepare(
		{
			kind: 'resynthesizeVolume',
			volumeId: ref.volumeId,
			reason: 'Source changed',
		},
		signal,
	)
	expect(prepared.chapterIds).toEqual([ref.chapterId])
	expect(prepared.payload).toMatchObject({
		kind: 'resynthesizeVolume',
		volumeId: ref.volumeId,
	})
	const proposal = {
		workId: ref.workId,
		id: 'prop-resynth',
		sessionId: null,
		prompt: prepared.prompt,
		chapterIds: prepared.chapterIds,
		payload: prepared.payload,
		status: 'pending' as const,
	}
	const applied = await actions.applyIfCurrent(proposal, signal)
	expect(applied.status).toBe('applied')
	if (applied.status !== 'applied') throw new Error('not applied')
	expect(applied.job?.jobId).toBe(`resynthesizeVolume:${ref.volumeId}`)
	expect(await applied.job?.watch(signal)).toEqual(outcome)
	// Foreign volumes cannot be prepared for this work.
	await expect(
		actions.prepare(
			{
				kind: 'resynthesizeVolume',
				volumeId: 'foreign-volume',
				reason: 'Test',
			},
			signal,
		),
	).rejects.toMatchObject({ code: 'not_found' })
})

test('resynthesizeVolume approval comes back stale without inserting a job when the bible changed', async () => {
	const { workId, volumeId } = ref
	const signal = new AbortController().signal
	const config = createConfigStore(directory, createTestCipher(), true)
	const owner = createProduction(
		directory,
		config,
		undefined,
		() => {},
		() => {},
	)
	const actions = projectProposals(project, workId, undefined, {
		resynthesizeVolume: (...args) =>
			owner.resynthesizeVolume(project, workId, ...args),
		async watchChapterRedo() {
			throw new Error('not used here')
		},
	})
	try {
		await owner.remember(workId, project.root)
		const prepared = await actions.prepare(
			{ kind: 'resynthesizeVolume', volumeId, reason: 'Source changed' },
			signal,
		)
		if (prepared.payload.kind !== 'resynthesizeVolume')
			throw new Error('wrong kind')
		const proposal = {
			...prepared,
			id: 'stale-resynthesis',
			workId,
			sessionId: null,
			status: 'pending' as const,
		}
		const store = new ChatStore(project.database, workId)
		store.recordStandaloneProposal(proposal, {
			path: projectFiles.work(volumeId, workId).path,
			revision: '',
		})
		// A concurrent bible approval lands between preparation and this
		// approval: the stamped revision no longer matches the committed bible.
		const bible = await actions.prepare(
			{
				kind: 'glossary',
				volumeId,
				reason: 'Terminology moved on',
				changes: [
					{
						id: 'ark',
						original: 'ark',
						written: 'Ark',
						category: 'object',
						status: 'candidate' as const,
					},
				],
			},
			signal,
		)
		const glossaryProposal = {
			...bible,
			id: 'concurrent-glossary',
			workId,
			sessionId: null,
			status: 'pending' as const,
		}
		store.recordStandaloneProposal(glossaryProposal, {
			path: projectFiles.glossary({ level: 'series' }).path,
			revision: sourceRevision(
				JSON.parse(
					(
						await project.readFile(
							projectFiles.glossary({ level: 'series' }).path,
						)
					).toString(),
				),
			),
			bases: [{ kind: 'glossary', id: 'ark', revision: sourceRevision([]) }],
		})
		const applied = await actions.applyIfCurrent(glossaryProposal, signal)
		expect(applied.status).toBe('applied')
		expect(
			bibleRevision(await readBible(project)) !==
				prepared.payload.expectedRevision,
		).toBe(true)

		let committed = false
		const stale = await actions.applyIfCurrent(proposal, signal, () => {
			committed = true
		})
		expect(stale).toEqual({ status: 'stale' })
		expect(committed).toBe(false)
		expect(
			project.database
				.prepare('SELECT status FROM resynthesis_job WHERE proposal_id = ?')
				.get(proposal.id),
		).toBeUndefined()
	} finally {
		await owner.close()
	}
})
