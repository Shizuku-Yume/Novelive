import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { bibleRevision } from '../../packages/creator/src/bible/editing'
import { ChatService } from '../../packages/creator/src/chat'
import {
	projectChat,
	projectProposals,
} from '../../packages/creator/src/chat/project'
import { createConfigStore } from '../../packages/creator/src/config'
import { Project } from '../../packages/creator/src/project'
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

test('resynthesizeVolume proposal prepares with the volume chapters and reports a job when applied', async () => {
	const outcome = {
		status: 'done' as const,
		summary: '卷「第一卷」重新综合完成',
	}
	const actions = projectProposals(project, ref.workId, undefined, {
		async resynthesizeVolume(volumeId) {
			expect(volumeId).toBe(ref.volumeId)
			return {
				jobId: `resynthesizeVolume:${volumeId}`,
				summary: '重新综合已开始',
				watch: async () => outcome,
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
