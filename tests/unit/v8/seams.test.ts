import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	utimes,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { compile } from '@earendil-works/pi-schema'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	createCreatorRuntime,
	createCrewAppRuntime,
} from '../../../packages/creator/src/app'
import {
	type Command,
	type CommandInput,
	type CommandOutput,
	candidateGroupRefSchema,
	decisionRefSchema,
	inputRefSchema,
	routeSchema,
} from '../../../packages/creator/src/contract'
import {
	ExecutionStore,
	readModelRequest,
	resolveModelRequest,
	startModelRequest,
} from '../../../packages/creator/src/domain/execution'
import {
	commitDomainWrite,
	DomainProject,
	dispatchExecutions,
} from '../../../packages/creator/src/domain/project'
import {
	createRegistry,
	type Registry,
} from '../../../packages/creator/src/registry'
import { createReplayFetch } from '../../../packages/creator/src/replay'
import { textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	scope,
	series,
	volume,
	work,
	workA as workId,
} from '../../fixtures/work-packages/series'

const { volumeId } = scope
const chapterId = 'ch-1'
const signal = new AbortController().signal
let root: string

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'novelive-seams-'))
})

afterEach(async () => {
	await rm(root, { recursive: true, force: true })
})

function call<K extends Command>(
	registry: Registry,
	name: K,
	input: CommandInput<K>,
) {
	return registry.run(name, input, signal) as Promise<CommandOutput<K>>
}

async function prepareProject(name: string) {
	const project = await DomainProject.create(join(root, name), {
		...series,
		formatVersion,
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		...volume,
		formatVersion,
	})
	await project.write(projectFiles.work(volumeId, workId), {
		...work,
		formatVersion,
		workId,
		chapterIds: [chapterId],
	})
	project.store.upsertWork({ volumeId, workId, title: work.title })
	project.store.upsertChapter({
		volumeId,
		workId,
		chapterId,
		title: '庭院',
		seq: 1,
		status: 'writing',
		revision: 7,
	})
	return project
}

function openSession(registry: Registry) {
	return call(registry, 'session.open', {
		workId,
		role: 'producer',
		anchorKind: 'work',
		anchorId: workId,
	})
}

function host() {
	return createCreatorRuntime({
		dataDir: join(root, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
}

function demand(executionId: string, sessionId?: string) {
	return {
		workId,
		taskId: 'task',
		executionId,
		sessionId,
		batchId: 'batch',
		inputRef: {
			chapterId,
			inputChapterRevision: 7,
			chapterSnapshotRef: {
				contentId: 'chapter-7',
				path: 'stage/chapter.json',
			},
			baseRef: { contentId: 'base-12', path: 'stage/base.webp' },
			styleRef: { contentId: 'style-5', path: 'stage/style.json' },
			upstreamResultRefs: [
				{ contentId: 'outline-3', path: 'stage/outline.json' },
			],
		},
	}
}

describe('共同身份与领域写入接缝', () => {
	async function verifyRequestReceipts(status: number) {
		for (const mode of ['record', 'strict'] as const) {
			const project = await prepareProject(mode)
			let done = Promise.withResolvers<void>()
			let responses = 0
			const replayed: (string | null)[] = []
			const app = createCrewAppRuntime({
				cacheDir: join(root, `${mode}-cache`),
				resolveProjectDir: async () => project.root,
				publishEvent: () => {},
				resolveModel: async () => ({
					model: {
						id: 'seam',
						name: 'seam',
						api: 'openai-completions',
						provider: 'custom',
						baseUrl: 'https://relay.invalid/v1',
						input: ['text'],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						reasoning: false,
						contextWindow: 128_000,
						maxTokens: 4096,
					},
					apiKey: 'offline-fixture',
				}),
				fetch: createReplayFetch({
					mode,
					directory: join(root, 'cassette'),
					normalizeIds: true,
					rebindIds: true,
					fetch: async () => {
						if (mode === 'strict') throw new Error('严格回放不应访问网络')
						if (++responses === 2)
							return new Response(status === 401 ? '认证失败' : '暂时不可用', {
								status,
							})
						const response = textSse('已记录本章。')
						response.headers.set('x-request-id', 'provider-receipt')
						return response
					},
					onReplay: async (request) => {
						replayed.push(request.headers.get('Idempotency-Key'))
					},
				}),
				onActiveChange: (_id, active) => {
					if (!active) done.resolve()
				},
			})
			const registry = createRegistry()
			app.register(registry)
			try {
				const {
					session: { sessionId },
				} = await openSession(registry)
				const focus = { kind: 'chapter' as const, id: chapterId, chapterId }
				const sent = await call(registry, 'session.send', {
					workId,
					sessionId,
					text: '记录本章',
					focus,
				})
				expect(sent.mode).toBe('started')
				await done.promise
				const { entries } = await call(registry, 'session.get', {
					workId,
					sessionId,
				})
				expect(entries.map((entry) => entry.text)).toEqual([
					'记录本章',
					'已记录本章。',
				])
				const results = project.database
					.prepare('SELECT execution_id, request_key FROM model_request')
					.all()
				expect(results).toHaveLength(1)
				const [{ execution_id, request_key }] = results
				if (mode === 'strict') expect(replayed).toEqual([request_key])
				else
					expect(
						readModelRequest(project, String(request_key))?.providerRef,
					).toBe('provider-receipt')
				const resultRef = entries[1].entryId
				expect(readModelRequest(project, String(request_key))).toMatchObject({
					state: 'delivered',
					targetId: sessionId,
					resultRef,
				})
				const execution = new ExecutionStore(project).get(String(execution_id))
				expect(execution).toMatchObject({
					status: 'delivered',
					sessionId,
					taskId: sent.entry.entryId,
					resultRef,
					tailEntryId: resultRef,
					inputRef: {
						chapterId,
						inputChapterRevision: 7,
						upstreamResultRefs: [],
					},
				})
				const target = { kind: 'chapter', id: chapterId, revision: 7 }
				const route = {
					workId,
					sessionId,
					view: 'session',
					focus,
					resultRef: target,
					publicationRef: {
						workId,
						chapterId,
						publicationId: 'release',
						chapterRevision: 7,
					},
				}
				expect(compile(routeSchema).check(route)).toBe(true)
				expect(
					compile(routeSchema).check({
						...route,
						resultRef: { kind: 'chapter', id: chapterId },
					}),
				).toBe(false)
				expect(
					compile(decisionRefSchema).check({
						workId,
						itemId: 'item',
						proposalId: 'proposal',
						decisionKind: 'chapter',
						target,
						resultRevision: 7,
						allowedActions: ['approve', 'reject', 'return'],
					}),
				).toBe(true)
				expect(
					compile(candidateGroupRefSchema).check({
						workId,
						groupId: 'batch',
						assetIds: ['day', 'night'],
					}),
				).toBe(true)
				// 失败不能悄悄重发；修改当前章节后，只有显式重试才接续原链。
				done = Promise.withResolvers<void>()
				const failed = await call(registry, 'session.send', {
					workId,
					sessionId,
					text: '继续',
					focus,
				})
				await done.promise
				const store = new ExecutionStore(project)
				const [interrupted] = store.listResumeRefs(workId)
				expect(interrupted.taskId).toBe(failed.entry.entryId)
				const requests = project.database.prepare(
					'SELECT request_key,state FROM model_request ORDER BY rowid',
				)
				expect(requests.all().map((row) => row.state)).toEqual([
					'delivered',
					status === 503 ? 'unknown' : 'rejected',
				])
				if (status === 503) {
					await expect(
						call(registry, 'session.retry', {
							workId,
							sessionId,
							tailEntryId: failed.entry.entryId,
							interruptedExecutionId: interrupted.executionId,
						}),
					).rejects.toMatchObject({
						message: expect.stringContaining('凭据'),
					})
					expect(store.get(interrupted.executionId).status).toBe('interrupted')
					expect(requests.all()).toHaveLength(2)
					expect(mode === 'strict' ? replayed.length : responses).toBe(2)
					continue
				}
				expect(mode === 'strict' ? replayed.length : responses).toBe(2)
				project.store.bumpChapterRevision(workId, chapterId)
				done = Promise.withResolvers<void>()
				const retry = await call(registry, 'session.retry', {
					workId,
					sessionId,
					tailEntryId: failed.entry.entryId,
					interruptedExecutionId: interrupted.executionId,
				})
				expect(retry.status).toBe('running')
				expect(retry.resumesExecutionId).toBe(interrupted.executionId)
				await done.promise
				expect(store.listResumeRefs(workId)).toEqual([])
				const next = project.database
					.prepare(
						'SELECT execution_id FROM task_execution WHERE resumes_execution_id = ?',
					)
					.get(interrupted.executionId)
				expect(store.get(String(next?.execution_id))).toMatchObject({
					status: 'delivered',
					taskId: failed.entry.entryId,
					inputRef: { chapterId, inputChapterRevision: 7 },
				})
				const all = requests.all()
				expect(all.map((row) => row.state)).toEqual([
					'delivered',
					'rejected',
					'delivered',
				])
				if (mode === 'strict')
					expect(replayed).toEqual(all.map((row) => row.request_key))
			} finally {
				await app.shutdown()
				project.close()
			}
		}
	}
	it.each([503, 401])(
		'真实命令注册表启动会话，核对严格回放请求键、交付和尾轮重试（HTTP %i）',
		verifyRequestReceipts,
	)

	it('在第一次改名后断电，重开只补缺失文件和清理意图，不重复覆写、修订、投影或派发', async () => {
		const project = await prepareProject('crash')
		const binding = join(root, 'data', 'projects')
		await mkdir(binding, { recursive: true })
		await writeFile(join(binding, workId), project.root)
		const runtime = host()
		const db = project.database
		const existing = 'stage/installed.bin'
		const next = 'stage/next.json'
		const consumed = 'stage/consumed.webp'
		const installedPath = join(project.root, existing)
		const events: string[] = []
		let sessionId: string
		try {
			const opened = await openSession(runtime.registry)
			sessionId = opened.session.sessionId
			await project.writeFile(consumed, 'old bytes')
			db.exec(`CREATE TEMP TRIGGER cut_after_rename BEFORE DELETE ON file_write_intent
				WHEN OLD.path = 'stage/installed.bin'
				BEGIN SELECT RAISE(FAIL, 'power cut after rename'); END`)
			await expect(
				commitDomainWrite(project, {
					files: [
						[existing, Buffer.from([1, 2, 3])],
						[next, '{"revision":8}'],
						[consumed, null],
					],
					record: () => {
						expect(db.isTransaction).toBe(true)
						project.store.updateChapterStatus(
							workId,
							chapterId,
							'illustrating',
							{ bumpRevision: true },
						)
						return project.store.appendSessionEntry({
							sessionId,
							kind: 'message',
							actor: 'user',
							content: {
								format: 'pi-message-v1',
								message: {
									role: 'user',
									content: [{ type: 'text', text: '已派发第八稿' }],
									timestamp: Date.now(),
								},
							},
						})
					},
					executions: [demand('run-8', sessionId)],
					dispatch: (id) => {
						events.push(id)
					},
					emit: () => {
						events.push('emit')
					},
				}),
			).rejects.toThrow('power cut after rename')
			expect(events).toEqual([])
			expect(new ExecutionStore(project).get('run-8').status).toBe('pending')
			expect(dispatchExecutions(db)).toEqual([])
			expect(await project.readFile(existing)).toEqual(Buffer.from([1, 2, 3]))
			await utimes(installedPath, 100, 100)
			await expect(project.readFile(next)).rejects.toMatchObject({
				code: 'ENOENT',
			})
			expect((await project.readFile(consumed)).toString()).toBe('old bytes')
		} finally {
			await runtime.shutdown()
			project.close()
		}

		for (let open = 0; open < 2; ++open) {
			const reopened = host()
			try {
				const { entries } = await call(reopened.registry, 'session.get', {
					workId,
					sessionId,
				})
				expect(entries.map((entry) => entry.text)).toEqual(['已派发第八稿'])
				using database = new DatabaseSync(
					join(project.root, projectFiles.database),
				)
				expect(
					database.prepare('SELECT revision, status FROM chapter').all(),
				).toEqual([{ revision: 8, status: 'illustrating' }])
				expect(
					database.prepare('SELECT status FROM task_execution').all(),
				).toEqual([{ status: 'queued' }])
				expect(
					database.prepare('SELECT * FROM file_write_intent').all(),
				).toEqual([])
				expect(dispatchExecutions(database)).toEqual([])
				expect((await stat(installedPath)).mtimeMs).toBe(100000)
				expect((await readFile(join(project.root, next))).toString()).toBe(
					'{"revision":8}',
				)
				await expect(
					readFile(join(project.root, consumed)),
				).rejects.toMatchObject({
					code: 'ENOENT',
				})
			} finally {
				await reopened.shutdown()
			}
		}
	})

	it('提交之后依次落文件、派发和通知；执行身份冲突则连同投影和文件意图一并回滚', async () => {
		const project = await prepareProject('commit')
		try {
			const events: string[] = []
			const executions = [demand('run')]
			const record = () =>
				project.store.updateChapterStatus(workId, chapterId, 'reviewing', {
					bumpRevision: true,
				})
			const path = 'stage/manifest.json'
			const result = await commitDomainWrite(project, {
				files: [[path, 'one']],
				executions,
				record,
				dispatch: async (id) => {
					expect(project.database.isTransaction).toBe(false)
					expect((await project.readFile(path)).toString()).toBe('one')
					expect(new ExecutionStore(project).get(id).status).toBe('queued')
					events.push(id)
				},
				emit: (chapter) => {
					events.push(`revision:${chapter.revision}`)
				},
			})
			expect(result.revision).toBe(8)
			expect(events).toEqual(['run', 'revision:8'])
			await expect(
				commitDomainWrite(project, {
					files: [[path, 'two']],
					record,
					executions,
				}),
			).rejects.toThrow('UNIQUE')
			expect(project.store.getChapter(workId, chapterId)?.revision).toBe(8)
			expect((await project.readFile(path)).toString()).toBe('one')
			expect(
				project.database.prepare('SELECT * FROM file_write_intent').all(),
			).toEqual([])
		} finally {
			project.close()
		}
	})

	it('未开始的暂停不是中断，接续只用原输入；受理凭据待核实，已交付的结果不重发', async () => {
		const project = await prepareProject('resume')
		try {
			const store = new ExecutionStore(project)
			const original = demand('first')
			const { inputRef } = store.create(original)
			expect(compile(inputRefSchema).check(inputRef)).toBe(true)
			store.hold('first')
			expect(store.get('first')).toMatchObject({
				status: 'held',
				startedAt: null,
				interruptedAt: null,
			})
			expect(store.listResumeRefs(workId)).toEqual([])
			store.start('first')
			const input = {
				executionId: 'first',
				targetId: 'night',
				requestKey: 'first-request',
			}
			const request = startModelRequest(project, input)
			request.accept('provider-42')
			expect(readModelRequest(project, request.requestKey)).toMatchObject({
				state: 'accepted',
				providerRef: 'provider-42',
			})
			request.interrupt('断电')
			const [interrupted] = store.listResumeRefs(workId)
			expect(interrupted).toMatchObject({
				executionId: 'first',
				taskId: 'task',
				reason: '断电',
			})
			expect(interrupted.resumeRef).toBeTruthy()
			expect(() => startModelRequest(project, input)).toThrow('请求已经发出')
			const checks: string[] = []
			const unresolved = await resolveModelRequest(
				project,
				request.requestKey,
				async (ref) => {
					checks.push(ref)
					return undefined
				},
			)
			expect(unresolved.state).toBe('unknown')
			expect(checks).toEqual(['provider-42'])
			original.inputRef.baseRef.contentId = 'replacement'
			project.store.bumpChapterRevision(workId, chapterId)
			const resumed = store.resume('first', 'second')
			expect(resumed).toMatchObject({
				taskId: 'task',
				batchId: 'batch',
				status: 'running',
				resumesExecutionId: 'first',
				inputRef,
			})
			expect(resumed.inputRef.baseRef?.contentId).toBe('base-12')
			expect(resumed.inputRef.inputChapterRevision).toBe(7)
			expect(store.listResumeRefs(workId)).toEqual([])
			expect(() => store.resume('first')).toThrow(
				'这次执行已接续或不在中断状态。',
			)
			store.interrupt('second', '再中断')
			const [second] = store.listResumeRefs(workId)
			expect(second.executionId).toBe('second')
			expect(second.resumeRef).not.toBe(interrupted.resumeRef)
			const third = store.resume('second')
			const retry = startModelRequest(project, {
				executionId: third.executionId,
				targetId: 'night',
			})
			retry.accept('provider-43')
			retry.deliver('candidate-43')
			store.deliver(third.executionId)
			const cached = await resolveModelRequest(
				project,
				retry.requestKey,
				async () => {
					throw new Error('已交付结果不得重查或重发')
				},
			)
			expect(cached).toMatchObject({
				state: 'delivered',
				resultRef: 'candidate-43',
			})
			expect(store.get(third.executionId)).toMatchObject({
				status: 'delivered',
				resultRef: 'candidate-43',
			})
			expect(store.listResumeRefs(workId)).toEqual([])
		} finally {
			project.close()
		}
	})
})
