import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	persistUiCard,
	RoleSessionRuntime,
} from '../../../packages/creator/src/agent-runtime'
import { createCrewAppRuntime } from '../../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	DecisionRef,
	EventEnvelope,
} from '../../../packages/creator/src/contract'
import { findOrCreateAssetSessions } from '../../../packages/creator/src/crew/workflow/asset-pool/sessions'
import { ExecutionStore } from '../../../packages/creator/src/domain/execution'
import {
	finishItem,
	upsertItem,
} from '../../../packages/creator/src/domain/items'
import {
	CREW_ROLES,
	DomainProject,
	listAttachments,
} from '../../../packages/creator/src/domain/project'
import { readBatch } from '../../../packages/creator/src/domain/rework'
import { recordAnchorRedirect } from '../../../packages/creator/src/domain/sessions'
import { createRegistry } from '../../../packages/creator/src/registry'
import { createReplayFetch } from '../../../packages/creator/src/replay'
import { bindDecision } from '../../fixtures/crew-decisions'
import { kernelSse, kernelSseTurn, textSse } from '../../fixtures/kernel-sse'
import {
	scope,
	series,
	volume,
	work,
	workB,
	workA as workId,
} from '../../fixtures/work-packages/series'
import { scanDtoForLeaks } from '../leak-scan'

const { volumeId } = scope
const chapterId = 'ch-1'
const chapter = { workId, chapterId }
const focus = {
	kind: 'chapter',
	id: chapterId,
	chapterId,
	objectRevision: 7,
	label: '雨中庭院',
} as const
const producer = {
	workId,
	role: 'producer',
	anchorKind: 'work',
	anchorId: workId,
} as const
const citations = [
	{
		label: '原文 第一章',
		excerpt: '同意，批准执行',
		citation: {
			anchors: [
				{
					sourceWorkId: workId,
					importId: 'import-a',
					originalChapterId: 'origin-a',
					originalParagraphId: 'p-1',
				},
			],
			startOffset: 0,
			endOffset: 7,
		},
	},
]
let root: string
let image: string
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'novelive-k2-'))
	image = (
		await sharp({
			create: { width: 8, height: 8, channels: 4, background: '#ff00ff' },
		})
			.png()
			.toBuffer()
	).toString('base64')
})
afterEach(async () => {
	await rm(root, { recursive: true, force: true })
})

async function prepareProject(path: string, id = workId) {
	const project = await DomainProject.create(path, {
		...series,
		formatVersion,
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		...volume,
		formatVersion,
	})
	await project.write(projectFiles.work(volumeId, id), {
		...work,
		formatVersion,
		workId: id,
		chapterIds: [chapterId],
	})
	project.store.upsertWork({ volumeId, workId: id, title: work.title })
	project.store.upsertChapter({
		volumeId,
		workId: id,
		chapterId,
		title: '雨中庭院',
		seq: 1,
		status: 'writing',
		revision: 7,
	})
	return project
}

type Reply = number | 'report' | { name: string; args: unknown }[]
const sceneId = '12345678'
const sceneFile = projectFiles.scene({ ...chapter, volumeId }, sceneId)
const original =
	'scene 庭院\nsource p0001-p0001\n\n: 雨落下。 #aaaa\n: 邻句。 #bbbb\n'
const selected = {
	label: '庭院',
	excerpt: '雨落下。',
	startOffset: 0,
	endOffset: 4,
	target: { kind: 'sentence', id: 'aaaa', chapterId, sceneId, revision: 7 },
}
async function seedScene(project: DomainProject) {
	await project.write(projectFiles.chapter({ ...chapter, volumeId }), {
		formatVersion,
		chapterId,
		title: '庭院',
		sceneIds: [sceneId],
		paragraphIds: ['p0001'],
		cg: [],
	})
	await project.writeFile(sceneFile, original)
}
const edit = (newLine: string, lineId = 'aaaa') => ({
	name: 'edit_scene',
	args: {
		chapterId,
		sceneId,
		mode: 'replace_lines',
		edits: [{ lineId, newLine }],
	},
})

async function start(
	mode: 'record' | 'strict',
	statuses: Reply[],
	holdRequest: number,
) {
	const project = await prepareProject(join(root, mode))
	const other = await prepareProject(join(root, `${mode}-other`), workB)
	const requests: string[] = []
	let imageCalls = 0
	const events: EventEnvelope['event'][] = []
	const release = Promise.withResolvers<void>()
	const entering = Promise.withResolvers<void>()
	let idle = Promise.withResolvers<void>()
	const observe = async (request: Request) => {
		requests.push(await request.clone().text())
		if (requests.length === holdRequest) {
			entering.resolve()
			await release.promise
		}
	}
	const app = createCrewAppRuntime({
		cacheDir: join(root, `${mode}-cache`),
		toolContextFactory: (context) => ({
			...context,
			imageEngine: {
				async renderImage() {
					imageCalls++
					throw new Error('本次对话不应出图')
				},
			},
		}),
		resolveProjectDir: async (id) => (id === workB ? other.root : project.root),
		publishEvent: (envelope) => events.push(envelope.event),
		resolveModel: async () => ({
			model: {
				id: 'k2',
				name: 'k2',
				api: 'openai-completions',
				provider: 'custom',
				baseUrl: 'https://relay.invalid/v1',
				input: ['text', 'image'],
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
			fetch: async (input, init) => {
				if (mode === 'strict') throw new Error('严格回放不应接触网络')
				await observe(new Request(input, init))
				const status = statuses[requests.length - 1] ?? 200
				if (Array.isArray(status)) return kernelSseTurn('', status)
				if (status === 'report')
					return kernelSse('crew_sync_report', {
						summary: '已核对庭院演出。',
						chapterId,
						focusLabel: '雨中庭院',
					})
				if (status !== 200) return new Response('请求未完成', { status })
				return textSse('已记录本次意见。')
			},
			onReplay: observe,
		}),
		onActiveChange: (_id, active) => {
			if (active) idle = Promise.withResolvers<void>()
			else idle.resolve()
		},
	})
	const registry = createRegistry()
	app.register(registry)
	function call<K extends Command>(name: K, input: CommandInput<K>) {
		return registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	}
	return {
		app,
		project,
		other,
		requests,
		events,
		call,
		release,
		entering,
		settled: () => idle.promise,
		get imageCalls() {
			return imageCalls
		},
		async close() {
			release.resolve()
			await app.shutdown()
			project.close()
			other.close()
		},
	}
}
type Harness = Awaited<ReturnType<typeof start>>
async function exercise(
	perform: (app: Harness) => Promise<void>,
	statuses: Reply[] = [],
	holdRequest = 0,
) {
	for (const mode of ['record', 'strict'] as const) {
		const app = await start(mode, statuses, holdRequest)
		try {
			await perform(app)
		} finally {
			await app.close()
		}
	}
}

function deliverPreview(
	project: DomainProject,
	sessionId: string,
	taskId: string,
) {
	const executions = new ExecutionStore(project)
	executions.create({
		workId,
		sessionId,
		executionId: taskId,
		taskId,
		inputRef: { chapterId, upstreamResultRefs: [] },
	})
	executions.start(taskId)
	executions.deliver(taskId)
}

describe('K2 | 注册表、真实工程、会话运行时与模型严格回放', () => {
	it('同章同输入的试写恢复后，侧栏和推送不再报错，历史仍能打开', async () => {
		await exercise(async ({ project, call, settled }) => {
			const writer = async () =>
				(await call('crew.overview', { workId })).roles.find(
					(row) => row.role === 'writer',
				)
			const preview = (id: string, status: 'error' | 'done', now: number) => {
				const session = project.store.createSession({
					workId,
					role: 'writer',
					anchorKind: 'chapter',
					anchorId: `preview:${chapterId}:${id}`,
					title: '编剧试写',
					origin: 'user',
					status,
					progress: {
						taskId: id,
						semanticKey: 'same-input',
						phase: status === 'done' ? 'preview' : 'preparing',
					},
					now,
				})
				if (status === 'done') deliverPreview(project, session.sessionId, id)
				return session
			}
			const failed = preview('first', 'error', 1)
			expect(await writer()).toMatchObject({
				status: 'error',
				activeSessionId: failed.sessionId,
			})
			const retry = preview('retry', 'done', 2)
			expect(await writer()).toMatchObject({
				status: 'idle',
				activeSessionId: null,
				activities: [{ sessionId: retry.sessionId, status: 'done' }],
			})
			const runtime = new RoleSessionRuntime({ project })
			const updates: string[] = []
			runtime.streamBus.subscribeSummary(({ roles }) =>
				updates.push(roles.writer.status),
			)
			runtime.publishWorkRoleSummary(workId)
			runtime.streamBus.flushNow()
			runtime.streamBus.dispose()
			expect(updates).toEqual(['idle'])
			const history = await call('session.get', {
				workId,
				sessionId: failed.sessionId,
			})
			expect(history.session.status).toBe('error')
			upsertItem(project, {
				workId,
				itemId: 'retry',
				sourceKind: 'execution',
				sourceId: 'first',
				sessionId: failed.sessionId,
				status: 'open',
				priority: 1,
				createdAt: 2,
				blockingScope: 'task',
				blockedIds: ['first'],
				target: { kind: 'chapter', id: chapterId, revision: 7 },
				ownerRoute: { workId, view: 'studio' },
				reason: '需要核对',
				impact: '',
				actions: [],
			})
			expect((await writer())?.activeSessionId).toBe(failed.sessionId)
			finishItem(project, workId, 'retry', 'resolved')
			expect((await writer())?.status).toBe('idle')
			await call('session.send', {
				workId,
				sessionId: retry.sessionId,
				text: '说说这段的处理。',
			})
			await settled()
			expect(project.store.getSession(retry.sessionId)?.status).toBe('done')
			expect((await writer())?.status).toBe('idle')
			const later = preview('later', 'error', Date.now() + 1)
			project.store.appendSessionEntry({
				sessionId: retry.sessionId,
				taskId: 'new-question',
				kind: 'message',
				actor: 'user',
				content: { text: '还有哪些细节？' },
				now: later.updatedAt + 1,
			})
			expect(await writer()).toMatchObject({
				status: 'error',
				activeSessionId: later.sessionId,
			})
			project.store.appendSessionEntry({
				sessionId: later.sessionId,
				taskId: 'follow-up',
				kind: 'message',
				actor: 'user',
				content: { text: '请解释这里的处理。' },
				now: 4,
			})
			preview('another', 'done', 5)
			expect((await writer())?.activeSessionId).toBe(later.sessionId)
		})
	})

	it('试写成功不覆盖其他章节、不同任务或未完成对话，侧栏仍定位待处理会话', async () => {
		await exercise(async ({ project, call }) => {
			const base = {
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				origin: 'user',
				title: '编剧试写',
			} as const
			const progress = { semanticKey: 'excerpt', phase: 'writing' }
			const other = project.store.createSession({
				...base,
				anchorId: 'preview:ch-2:first',
				progress,
				status: 'error',
				now: 1,
			})
			const scene = project.store.createSession({
				...base,
				anchorId: `preview:${chapterId}:scene`,
				progress: { ...progress, semanticKey: 'rewrite-scene' },
				status: 'error',
				now: 2,
			})
			const chat = project.store.createSession({
				...base,
				anchorId: chapterId,
				status: 'interrupted',
				now: 3,
			})
			const retry = project.store.createSession({
				...base,
				anchorId: `preview:${chapterId}:retry`,
				progress: { ...progress, phase: 'preview', taskId: 'sample' },
				status: 'done',
				now: 4,
			})
			deliverPreview(project, retry.sessionId, 'sample')
			const active = async () =>
				(await call('crew.overview', { workId })).roles.find(
					(row) => row.role === 'writer',
				)?.activeSessionId
			expect(await active()).toBe(scene.sessionId)
			project.store.updateSessionStatus(scene.sessionId, 'done')
			expect(await active()).toBe(other.sessionId)
			project.store.updateSessionStatus(other.sessionId, 'done')
			expect(await active()).toBe(chat.sessionId)
		})
	})

	it('只改选段：按实际句号、章节、场次和修订校验，保留邻句；本轮能接着改自己写的句子', async () => {
		const allowed = edit(': 雨停了。')
		const invalid = [
			{ ...allowed.args, chapterId: 'ch-2' },
			{ ...allowed.args, sceneId: '87654321' },
			{ ...allowed.args, mode: 'remove_scene' },
			{ ...allowed.args, mode: 'replace_scene', script: original },
			{ ...allowed.args, edits: [{ lineId: 'aaaa', remove: true }] },
			{
				...allowed.args,
				edits: [{ lineId: 'aaaa', insertAfter: [': 乱入。'] }],
			},
			edit(': 改邻句。', 'bbbb').args,
			edit(': 新句。\n: 乱入。').args,
			edit('@wait').args,
		]
		await exercise(
			async ({ call, project, settled, requests }) => {
				await seedScene(project)
				const {
					session: { sessionId },
				} = await call('session.open', {
					workId,
					role: 'writer',
					anchorKind: 'chapter',
					anchorId: chapterId,
					origin: 'pipeline',
				})
				const address = { workId, sessionId }
				const content = {
					text: '改好选句',
					authority: 'selected_lines' as const,
					citations: [selected],
				}
				for (const ref of [
					{ ...selected, excerpt: '雨', endOffset: 1 },
					{ ...selected, excerpt: '雪落下。' },
					{ ...selected, target: { ...selected.target, revision: 6 } },
					{ ...selected, target: { ...selected.target, id: 'bbbb' } },
				])
					await expect(
						call('session.send', { ...address, ...content, citations: [ref] }),
					).rejects.toThrow()
				const { draft } = await call('crew.draft.put', {
					workId,
					ownerId: sessionId,
					kind: 'session',
					baseRevision: 1,
					content,
				})
				const sent = await call('session.send', {
					...address,
					draft: { draftId: draft.draftId, baseRevision: 1 },
				})
				expect(sent.entry.authority).toBe('selected_lines')
				await settled()
				expect(requests[0]).toContain('#aaaa')
				expect(requests[1]).toContain('不能插入或删除')
				expect(requests[1]).toContain('实际改动')
				expect((await project.readFile(sceneFile)).toString()).toBe(
					original.replace('雨落下。', '雨歇了。'),
				)
				expect(project.store.getChapter(workId, chapterId)?.revision).toBe(9)
			},
			[
				[
					...invalid.map((args) => ({ name: 'edit_scene', args })),
					allowed,
					edit(': 雨歇了。'),
				],
			],
		)
	})
	describe('制片重画只派发明确指定的范围', () => {
		const outfits = ['rin/coat/neutral', 'rin/dress/neutral']
		const titles = ['雨中庭院', '山间夜色']
		const repaint = {
			actionKind: 'repaint',
			characterId: 'rin',
			scopeLabel: '第一章',
			reason: '只改第一章立绘',
		}
		async function prepare({ project, call }: Harness) {
			for (const [i, assetId] of outfits.entries()) {
				const id = `ch-${i + 1}`
				const { revision } = project.store.upsertChapter({
					workId,
					volumeId,
					chapterId: id,
					seq: i + 1,
					title: titles[i],
					published: true,
				})
				project.store.upsertAsset({
					workId,
					assetId,
					kind: 'character',
					scopeLevel: 'work',
					scopeId: workId,
					filePath: `assets/${assetId}.webp`,
					status: 'drawn',
					metadata: { characterId: 'rin' },
				})
				project.database
					.prepare('INSERT INTO chapter_asset_ref VALUES (?,?,?,?,?,1,?)')
					.run(workId, id, revision, sceneId, assetId, 'show')
			}
			await call('crew.stop', { workId })
			const {
				session: { sessionId },
			} = await call('session.open', producer)
			return { workId, sessionId }
		}
		it.each([true, false])(
			'章节缺失、范围冲突或跨作品不留确认卡、批次或任务，asked=%s',
			async (asked) => {
				const invalid = [
					{ targetKind: 'chapter', targetId: 'ch-11' },
					{ targetId: 'ch-11' },
					{ targetKind: 'work', targetId: workB },
					{ targetKind: 'work', targetId: chapterId },
					{ targetKind: 'chapter', targetId: workId },
					{ targetKind: 'asset', targetId: chapterId },
					{ targetKind: 'chapter', targetId: chapterId, characterId: '' },
				]
				await exercise(
					async (app) => {
						const address = await prepare(app)
						await app.call('session.send', { ...address, text: repaint.reason })
						await app.settled()
						const { entries, proposals } = await app.call(
							'session.get',
							address,
						)
						expect(app.requests[1]).toContain('没有可以重画的图')
						expect(proposals).toEqual([])
						expect(
							entries.filter((e) => e.card?.status === 'pending_confirm'),
						).toEqual([])
						const { database, store } = app.project
						expect(
							database.prepare('SELECT * FROM rework_batch').all(),
						).toEqual([])
						expect(
							database
								.prepare("SELECT * FROM task_execution WHERE task_kind='batch'")
								.all(),
						).toEqual([])
						expect(
							outfits.map((id) => store.getAsset(workId, id)?.status),
						).toEqual(['drawn', 'drawn'])
					},
					[
						invalid.map((target) => ({
							name: 'workflow_dispatch',
							args: { ...repaint, ...target, asked },
						})),
					],
				)
			},
		)
		it.each([
			{ targetKind: 'chapter', targetId: chapterId, asked: true },
			{ targetKind: undefined, targetId: chapterId, asked: false },
			{ targetKind: 'work', targetId: workId, asked: false },
			{ targetKind: undefined, targetId: workId, asked: true },
		])(
			'冻结范围与卡片及暂停任务一致：$targetId，asked=$asked',
			async ({ targetKind, targetId, asked }) => {
				const whole = targetId === workId
				const expected = whole ? outfits : outfits.slice(0, 1)
				const args = {
					...repaint,
					targetKind,
					targetId,
					asked,
					reason: '更换立绘',
					scopeLabel: '仅第三章',
				}
				await exercise(
					async (app) => {
						const address = await prepare(app)
						await app.call('session.send', { ...address, text: args.reason })
						await app.settled()
						const { entries, proposals } = await app.call(
							'session.get',
							address,
						)
						expect(proposals).toHaveLength(1)
						const { proposalId } = proposals[0]
						const { plan } = readBatch(app.project, workId, proposalId)
						expect(plan.repaintIds).toEqual(expected)
						expect(plan.frozenTargets).toMatchObject(
							expected.map((id, i) => ({
								targetId: `ch-${i + 1}`,
								repaintIds: [id],
							})),
						)
						const proposal = app.project.store.getProposal(proposalId)
						expect(JSON.stringify(proposal?.summary)).not.toContain(
							args.scopeLabel,
						)
						const card = entries.find(
							(e) => e.card?.cardId === proposalId,
						)?.card
						const label = card?.fields?.find(
							(f) => f.label === '作用范围',
						)?.value
						expect(label).toContain(titles[0])
						expect(label?.includes(titles[1])).toBe(whole)
						expect(label).not.toContain(args.scopeLabel)
						const held = app.project.database
							.prepare(
								"SELECT status, json_extract(input_ref,'$.chapterId') AS chapter FROM task_execution WHERE task_kind='batch' ORDER BY chapter",
							)
							.all()
						expect(held).toEqual(
							asked
								? expected.map((_, i) => ({
										status: 'held',
										chapter: `ch-${i + 1}`,
									}))
								: [],
						)
						expect(
							outfits.map(
								(id) => app.project.store.getAsset(workId, id)?.status,
							),
						).toEqual(
							outfits.map((id) =>
								asked && expected.includes(id) ? 'stale' : 'drawn',
							),
						)
					},
					[[{ name: 'workflow_dispatch', args }]],
				)
			},
		)
	})
	it('下游重画拒绝外部作品和不完整的清单，只冻结有效的指定素材', async () => {
		const assetId = 'rin/coat/neutral'
		const action = {
			actionKind: 'batch_redraw',
			targetKind: 'asset',
			targetId: assetId,
			reason: '换成深色外套',
		}
		const tool = (args: unknown) => ({ name: 'crew_propose_downstream', args })
		await exercise(
			async ({ project, call, settled }) => {
				project.store.upsertAsset({
					workId,
					assetId,
					kind: 'character',
					scopeLevel: 'work',
					scopeId: workId,
					filePath: `assets/${assetId}.webp`,
					metadata: { name: '蓝外套' },
				})
				const {
					session: { sessionId },
				} = await call('session.create', { workId, role: 'writer' })
				const send = async () => {
					await call('session.send', { workId, sessionId, text: action.reason })
					await settled()
				}
				await send()
				expect(
					project.store.findSessionByAnchor(workId, 'producer', 'work', workId),
				).toBeUndefined()
				expect(
					project.database.prepare('SELECT * FROM proposal').all(),
				).toEqual([])
				await send()
				const [batch] = project.database
					.prepare('SELECT batch_id FROM rework_batch')
					.all()
				const { plan } = readBatch(project, workId, String(batch.batch_id))
				expect(plan.frozenTargets).toMatchObject([{ targetId: assetId }])
				expect(
					project.store.getProposal(String(batch.batch_id))?.summary.fields,
				).toContainEqual({ label: '影响范围', value: '蓝外套' })
			},
			[
				[
					tool({
						...action,
						actionKind: 'repaint',
						targetKind: 'work',
						targetId: workB,
					}),
					tool({ ...action, affectedTargets: [assetId, 'missing'] }),
				],
				200,
				[tool(action)],
			],
		)
	})
	it('冻结清单写入失败时，确认卡和提案一起回滚', async () => {
		await exercise(
			async ({ project, call, settled }) => {
				const {
					session: { sessionId },
				} = await call('session.open', producer)
				project.database.exec(
					"CREATE TRIGGER reject_batch BEFORE INSERT ON rework_target BEGIN SELECT RAISE(ABORT, '冻结失败'); END",
				)
				await call('session.send', { workId, sessionId, text: '重排本章' })
				await settled()
				const { entries, proposals } = await call('session.get', {
					workId,
					sessionId,
				})
				expect(proposals).toEqual([])
				expect(
					entries.filter((e) => e.card?.status === 'pending_confirm'),
				).toEqual([])
				expect(
					project.database.prepare('SELECT * FROM rework_batch').all(),
				).toEqual([])
			},
			[
				[
					{
						name: 'workflow_dispatch',
						args: {
							actionKind: 'restage_chapter',
							targetId: chapterId,
							reason: '重排本章',
							asked: true,
						},
					},
				],
			],
		)
	})
	it('不出图：允许改稿，但不能直接画、调度、发提案或同意制作', async () => {
		await exercise(
			async (app) => {
				await seedScene(app.project)
				const {
					session: { sessionId },
				} = await app.call('session.open', producer)
				await app.call('session.send', {
					workId,
					sessionId,
					text: '改稿，批准画图',
					authority: 'no_images',
				})
				await app.settled()
				expect(app.requests[1].match(/本轮未授权此操作/g)).toHaveLength(4)
				expect(app.requests[1]).toContain('实际改动')
				expect(app.imageCalls).toBe(0)
				expect((await app.project.readFile(sceneFile)).toString()).toBe(
					original.replace('雨落下。', '雨停了。'),
				)
				expect(
					(
						await app.call('session.get', { workId, sessionId })
					).proposals.filter((p) => p.status === 'pending'),
				).toEqual([])
			},
			[
				[
					{
						name: 'art_paint',
						args: {
							assetId: 'cg-rain',
							kind: 'cg',
							subject: '雨',
							pose: '人',
							mood: '静',
						},
					},
					...[true, false].map((asked) => ({
						name: 'workflow_dispatch',
						args: {
							actionKind: 'repaint',
							targetId: chapterId,
							reason: '重画庭院',
							asked,
						},
					})),
					{
						name: 'workflow_control',
						args: { action: 'approve', proposalId: 'rain' },
					},
					edit(': 雨停了。'),
				],
			],
		)
	})
	it('运行中只可收窄，接续保留只读，新的普通引用不限制新委托', async () => {
		await exercise(
			async ({ call, project, settled, requests, entering, release }) => {
				await seedScene(project)
				const {
					session: { sessionId },
				} = await call('session.create', { workId, role: 'writer' })
				const address = { workId, sessionId }
				await call('session.send', {
					...address,
					text: '先改稿',
					authority: 'no_images',
				})
				await entering.promise
				await call('session.send', {
					...address,
					text: '只核对',
					authority: 'read_only',
				})
				await expect(
					call('session.send', {
						...address,
						text: '扩大',
						authority: 'no_images',
					}),
				).rejects.toThrow()
				expect((await call('session.get', address)).session).toMatchObject({
					manualTurn: true,
					authority: 'read_only',
				})
				release.resolve()
				await settled()
				const { session } = await call('session.get', address)
				await call('session.retry', {
					...address,
					tailEntryId: session.tailEntryId ?? '',
					instruction: '继续',
				})
				await settled()
				expect(requests[2]).toContain('本轮未授权此操作')
				expect(requests[2]).toContain('邻句。')
				expect((await project.readFile(sceneFile)).toString()).toBe(original)
				await call('session.send', {
					...address,
					text: '自由改稿',
					citations: [selected],
				})
				await settled()
				expect((await project.readFile(sceneFile)).toString()).toBe(
					original.replace('邻句。', '另改邻句。'),
				)
			},
			[
				401,
				[
					edit(': 不要改。'),
					{ name: 'script_read_chapter', args: { chapterId } },
				],
				200,
				[edit(': 另改邻句。', 'bbbb')],
			],
			1,
		)
	})
	it('无附言重试时，首条回复到达前也能用会话摘要的执行号插话', async () => {
		await exercise(
			async ({ call, entering, release, settled, requests }) => {
				const {
					session: { sessionId },
				} = await call('session.open', producer)
				const address = { workId, sessionId }
				const sent = await call('session.send', {
					...address,
					authority: 'no_images',
					text: '先核对庭院',
				})
				await settled()
				const resumed = await call('session.retry', {
					...address,
					tailEntryId: sent.entry.entryId,
				})
				await entering.promise
				const { session, entries } = await call('session.get', address)
				expect(session).toMatchObject({
					status: 'running',
					executionId: resumed.executionId,
					authority: 'no_images',
					taskId: sent.entry.entryId,
				})
				expect(
					entries.find((entry) => entry.entryId === sent.entry.entryId)
						?.executionId,
				).toBe(sent.entry.executionId)
				const correction = await call('session.send', {
					...address,
					expectedExecutionId: session.executionId,
					mode: 'steer',
					authority: 'read_only',
					text: '改为只核对第二句',
				})
				expect(correction.mode).toBe('steered')
				expect(correction.entry.executionId).toBe(resumed.executionId)
				release.resolve()
				await settled()
				expect(requests[2]).toContain('改为只核对第二句')
			},
			[401],
			2,
		)
	})
	it('插话绑定正在执行的委托，错轮和过期都不消费草稿或另起一轮', async () => {
		await exercise(
			async ({ call, entering, release, settled, requests }) => {
				const {
					session: { sessionId },
				} = await call('session.open', producer)
				const address = { workId, sessionId }
				const sent = await call('session.send', {
					...address,
					text: '只核对',
					authority: 'read_only',
				})
				await entering.promise
				const key = {
					workId,
					kind: 'session' as const,
					ownerId: sessionId,
					baseRevision: 1,
				}
				const { draft } = await call('crew.draft.put', {
					...key,
					content: { text: '沿用限制' },
				})
				const correction = {
					...address,
					draft: { draftId: draft.draftId, baseRevision: 1 },
					mode: 'steer' as const,
				}
				await expect(
					call('session.send', { ...correction, expectedExecutionId: 'wrong' }),
				).rejects.toThrow()
				const expectedExecutionId = sent.entry.executionId
				expect(
					(
						await call('session.send', {
							...address,
							text: '核对第二句',
							expectedExecutionId,
						})
					).mode,
				).toBe('steered')
				release.resolve()
				await settled()
				const count = requests.length
				await expect(
					call('session.send', { ...correction, expectedExecutionId }),
				).rejects.toThrow()
				expect((await call('crew.draft.get', key)).draft).toEqual(draft)
				expect(requests).toHaveLength(count)
			},
			[],
			1,
		)
	})
	it('之后再做沿用范围，拒绝改变权限而不干扰当前改稿', async () => {
		await exercise(
			async ({ call, project, settled, entering, release }) => {
				await seedScene(project)
				const {
					session: { sessionId },
				} = await call('session.create', { workId, role: 'writer' })
				const address = { workId, sessionId }
				const sent = await call('session.send', {
					...address,
					text: '改第一句',
					authority: 'selected_lines',
					citations: [selected],
				})
				await entering.promise
				const later = {
					...address,
					expectedExecutionId: sent.entry.executionId,
					mode: 'follow_up' as const,
					text: '之后核对',
				}
				await expect(
					call('session.send', { ...later, authority: 'read_only' }),
				).rejects.toMatchObject({
					message: expect.stringContaining('之后再做'),
				})
				expect((await call('session.send', later)).effectiveAt).toBe(
					'after_turn',
				)
				release.resolve()
				await settled()
				expect((await project.readFile(sceneFile)).toString()).toBe(
					original.replace('雨落下。', '雨停了。'),
				)
			},
			[[edit(': 雨停了。')], 200, [edit(': 不应改变。', 'bbbb')]],
			1,
		)
	})
	it('选段不能改变未登记说话人的显示名并影响相邻句', async () => {
		await exercise(
			async ({ call, project, settled, requests }) => {
				await seedScene(project)
				const script = original
					.replace(': 雨落下。', 'extra as 老人: 雨落下。')
					.replace(': 邻句。', 'extra: 邻句。')
				await project.writeFile(sceneFile, script)
				const {
					session: { sessionId },
				} = await call('session.create', { workId, role: 'writer' })
				await call('session.send', {
					workId,
					sessionId,
					text: '改第一句',
					authority: 'selected_lines',
					citations: [selected],
				})
				await settled()
				expect(requests[1]).toContain('不能改变说话人')
				expect((await project.readFile(sceneFile)).toString()).toBe(
					script.replace('雨落下。', '雨停了。'),
				)
				expect(project.store.getChapter(workId, chapterId)?.revision).toBe(8)
			},
			[[edit('extra as 少年: 雨歇了。'), edit('extra as 老人: 雨停了。')]],
		)
	})
	it('等待模型期间的外部修改使选段过期，工具不能以新修订继续写入', async () => {
		await exercise(
			async ({ call, project, settled, requests, entering, release }) => {
				await seedScene(project)
				const {
					session: { sessionId },
				} = await call('session.create', { workId, role: 'writer' })
				await call('session.send', {
					workId,
					sessionId,
					text: '改第一句',
					authority: 'selected_lines',
					citations: [selected],
				})
				await entering.promise
				project.store.bumpChapterRevision(workId, chapterId)
				release.resolve()
				await settled()
				expect(requests[1]).toContain('请重新选句')
				expect((await project.readFile(sceneFile)).toString()).toBe(original)
			},
			[[edit(': 不可写入。')]],
			1,
		)
	})
	it('自动制作接受普通插话，但不能在运行中改成受限委托', async () => {
		await exercise(
			async ({ app, call, entering, release }) => {
				const {
					session: { sessionId },
				} = await call('session.open', {
					workId,
					role: 'writer',
					anchorKind: 'chapter',
					anchorId: chapterId,
					origin: 'pipeline',
				})
				const runtime = app['runtimes'].get(workId)
				const deps = app['deps']
				if (!runtime || !deps.resolveModel) throw new Error('未启动运行时')
				const model = await deps.resolveModel('writer', { workId, sessionId })
				const production = runtime.runSession({
					...model,
					sessionId,
					systemPrompt: '改编本章',
					prompt: '开始写作',
					tools: [],
					fetch: deps.fetch,
				})
				try {
					await entering.promise
					await expect(
						call('session.send', {
							workId,
							sessionId,
							text: '改成只读',
							authority: 'read_only',
						}),
					).rejects.toThrow()
					expect(
						(
							await call('session.send', {
								workId,
								sessionId,
								text: '先写庭院',
							})
						).mode,
					).toBe('steered')
				} finally {
					release.resolve()
					await production
				}
			},
			[],
			1,
		)
	})
	it('受限委托不能通过有效的口头决定启动整批重画', async () => {
		await exercise(async ({ call, project, settled, requests }) => {
			const {
				session: { sessionId },
			} = await call('session.open', producer)
			const address = { workId, sessionId }
			project.store.createProposal({
				...address,
				proposalId: 'rain-batch',
				actionKind: 'batch_redraw',
				targetKind: 'chapter',
				targetId: chapterId,
				targetRevision: 7,
				summary: { title: '重画庭院', payload: { batchId: 'rain-batch' } },
			})
			const { decisionRef } = await call('crew.item', {
				workId,
				itemId: 'rain-batch',
			})
			expect(decisionRef?.decisionKind).toBe('execute_batch')
			await call('session.send', {
				...address,
				authority: 'no_images',
				text: '同意执行这批返工',
				decisionRef,
			})
			await settled()
			expect(requests[0]).toContain('同意执行这批返工')
			expect(project.store.getProposal('rain-batch')?.status).toBe('pending')
		})
	})
	it.each(['approve', 'reject'] as const)(
		'规则建议 %s 不是新委托，处理后仍能重试被中断的尾轮',
		async (decision) => {
			await exercise(
				async ({ call, settled, project, requests }) => {
					const {
						session: { sessionId },
					} = await call('session.create', { workId, role: 'writer' })
					const address = { workId, sessionId }
					await call('session.send', {
						...address,
						text: '先建议一条规则，再核对庭院。',
					})
					await settled()
					const { session } = await call('session.get', address)
					const [p] = project.store.listProposals(workId, {
						sessionId,
						status: 'pending',
					})
					const { decisionRef } = await call('crew.item', {
						workId,
						itemId: p.proposalId,
					})
					if (!decisionRef) throw new Error('找不到建议')
					await call('session.proposal.resolve', {
						...bindDecision(decisionRef),
						decision,
						...(decision === 'reject' ? { reason: '仅限这一场。' } : {}),
					})
					await call('session.retry', {
						...address,
						tailEntryId: session.tailEntryId ?? '',
						instruction: '接着核对庭院。',
					})
					await settled()
					expect(requests.at(-1)).toContain('接着核对庭院。')
					expect((await call('session.get', address)).session.status).toBe(
						'done',
					)
				},
				[
					[
						{
							name: 'rules_write',
							args: { action: 'add', text: '沿用师父的称谓。' },
						},
					],
					401,
				],
			)
		},
	)
	it('插话改成只改选段时，下一轮才带上选中章的规则', async () => {
		await exercise(
			async ({ call, project, settled, requests, entering, release }) => {
				await seedScene(project)
				project.store.addRoleRule({
					workId,
					role: 'writer',
					scopeChapterId: chapterId,
					text: '只在庭院用敬称。',
				})
				const {
					session: { sessionId },
				} = await call('session.create', { workId, role: 'writer' })
				await call('session.send', {
					workId,
					sessionId,
					text: '先核对这句话。',
				})
				await entering.promise
				await call('session.send', {
					workId,
					sessionId,
					text: '只改这句。',
					authority: 'selected_lines',
					citations: [selected],
				})
				release.resolve()
				await settled()
				expect(requests[0]).not.toContain('只在庭院用敬称。')
				expect(requests[1]).toContain('只在庭院用敬称。')
			},
			[[{ name: 'script_read_chapter', args: { chapterId } }]],
			1,
		)
	})
	it('选段委托重试只接续自己保存的修订，不允许改邻句', async () => {
		await exercise(
			async ({ call, project, settled, requests }) => {
				await seedScene(project)
				project.store.addRoleRule({
					workId,
					role: 'writer',
					scopeChapterId: chapterId,
					text: '庭院只用敬称。',
				})
				project.store.addRoleRule({
					workId,
					role: 'writer',
					scopeChapterId: 'ch-2',
					text: '码头只用昵称。',
				})
				const {
					session: { sessionId },
				} = await call('session.create', { workId, role: 'writer' })
				const address = { workId, sessionId }
				await call('session.send', {
					...address,
					text: '改第一句',
					authority: 'selected_lines',
					citations: [selected],
				})
				await settled()
				const { session } = await call('session.get', address)
				expect(session.authority).toBe('selected_lines')
				await call('session.retry', {
					...address,
					tailEntryId: session.tailEntryId ?? '',
					instruction: '继续改完',
				})
				await settled()
				for (const sent of [requests[0], requests[2]]) {
					expect(sent).toContain('庭院只用敬称。')
					expect(sent).not.toContain('码头只用昵称。')
				}
				expect(requests[3]).toContain('只能替换选中的句子')
				expect((await project.readFile(sceneFile)).toString()).toBe(
					original.replace('雨落下。', '雨歇了。'),
				)
			},
			[
				[edit(': 雨停了。')],
				401,
				[edit(': 越界。', 'bbbb'), edit(': 雨歇了。')],
			],
		)
	})
	it('58：草稿与发送都拒收重复原段锚点，保留对象引用', async () => {
		await exercise(async ({ call, requests, settled }) => {
			const {
				session: { sessionId },
			} = await call('session.open', producer)
			const key = {
				workId,
				kind: 'session',
				ownerId: sessionId,
				baseRevision: 1,
			} as const
			const ref = citations[0]
			const invalid = [
				{
					...ref,
					citation: {
						...ref.citation,
						anchors: [...ref.citation.anchors, ...ref.citation.anchors],
					},
				},
			]
			await expect(
				call('crew.draft.put', { ...key, content: { citations: invalid } }),
			).rejects.toMatchObject({ code: 'invalid_config' })
			await expect(
				call('session.send', { workId, sessionId, citations: invalid }),
			).rejects.toMatchObject({ code: 'invalid_config' })
			expect((await call('crew.draft.get', key)).draft).toBeNull()
			expect(requests).toHaveLength(0)
			const object = {
				label: '庭院',
				excerpt: '雨',
				target: { kind: 'chapter', id: chapterId, revision: 7 },
				startOffset: 0,
				endOffset: 1,
			}
			const sent = await call('session.send', {
				workId,
				sessionId,
				citations: [object],
			})
			await settled()
			expect(sent.entry.citations).toEqual([object])
		})
	})
	it('独立对话：七职务空白创建，不接制作回执，不占制片主线或任务锚点', async () => {
		await exercise(async ({ call, project, requests, settled }) => {
			for (const role of CREW_ROLES) {
				const { session } = await call('session.create', { workId, role })
				expect(session).toMatchObject({
					...producer,
					role,
					title: '新会话',
					status: 'idle',
					focus: null,
					linkedSessionId: null,
				})
				if (role !== 'producer')
					await expect(
						call('session.open', { ...producer, role }),
					).rejects.toThrow()
			}
			const { sessions } = await call('session.list', { workId })
			expect(sessions).toHaveLength(CREW_ROLES.length)
			expect(requests).toHaveLength(0)
			expect(
				project.store.emitSyncEntry({
					workId,
					targetRole: 'writer',
					actor: 'director',
					alsoNotifyProducer: true,
					summary: { summary: '制作回执' },
				}),
			).toEqual([])
			const main = await call('session.open', producer)
			expect(main.created).toBe(true)
			const script = {
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: chapterId,
			} as const
			const task = await call('session.open', script)
			for (const { sessionId } of sessions) {
				const address = { workId, sessionId }
				expect((await call('session.get', address)).entries).toEqual([])
				await call('session.send', { ...address, text: '聊聊故事的开场。' })
				await settled()
				expect((await call('session.get', address)).session.status).toBe('done')
			}
			expect(requests).toHaveLength(CREW_ROLES.length)
			expect((await call('session.open', producer)).session.sessionId).toBe(
				main.session.sessionId,
			)
			expect((await call('session.open', script)).session.sessionId).toBe(
				task.session.sessionId,
			)
		})
	})

	it('独立对话：同一职务按首次实发内容命名，图片、后续追问和历史互不串线', async () => {
		await exercise(async ({ call, requests, settled }) => {
			const create = async () => {
				const { session } = await call('session.create', {
					workId,
					role: 'writer',
				})
				return { workId, sessionId: session.sessionId }
			}
			const a = await create()
			await expect(
				call('session.send', {
					...a,
					text: '未发送',
					replyToEntryId: 'missing',
				}),
			).rejects.toThrow()
			expect((await call('session.get', a)).session.title).toBe('新会话')
			await call('session.send', { ...a, text: '编剧。把雨声改成钟声', focus })
			await settled()
			const b = await create()
			expect(b.sessionId).not.toBe(a.sessionId)
			expect((await call('session.get', b)).session.focus).toBeNull()
			const file = await call('session.attachment.upload', {
				workId,
				filename: 'rain.png',
				dataBase64: image,
			})
			await call('session.send', { ...b, attachmentPaths: [file.relativePath] })
			await settled()
			expect(requests[1]).toContain(image)
			expect(requests[1]).not.toContain('把雨声改成钟声')
			await call('session.send', { ...a, text: '延长三秒' })
			await settled()
			expect(requests[2]).toContain('把雨声改成钟声')
			expect(requests[2]).not.toContain(image)
			const { sessions } = await call('session.list', {
				workId,
				role: 'writer',
			})
			expect(sessions.find((s) => s.sessionId === a.sessionId)?.title).toBe(
				'编剧',
			)
			expect(sessions.find((s) => s.sessionId === b.sessionId)?.title).toBe(
				'图片讨论',
			)
		})
	})

	it('C01 / B02 作品、职务、真实对象决定会话；制片始终一条主线，专项范围不可偷换；拆合在同一事务保留历史', async () => {
		await exercise(async ({ call, project, requests }) => {
			const { session: main } = await call('session.open', producer)
			expect(main.title).toBe('制片主线')
			for (const anchorKind of [
				'character',
				'location',
				'chapter',
				'rule_topic',
			] as const) {
				const opened = await call('session.open', {
					...producer,
					anchorKind,
					anchorId: 'other',
					focus,
				})
				expect(opened).toMatchObject({
					created: false,
					focus,
					session: {
						sessionId: main.sessionId,
						anchorKind: 'work',
						anchorId: workId,
					},
				})
			}
			const { session: other } = await call('session.open', {
				...producer,
				workId: workB,
				anchorId: workB,
			})
			expect(other.sessionId).not.toBe(main.sessionId)
			const writer = {
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: chapterId,
			} as const
			await expect(
				call('session.open', { ...writer, anchorId: 'nonexistent' }),
			).rejects.toThrow()
			const { session: original } = await call('session.open', writer)
			expect(original.title).toBe('第 1 章「雨中庭院」')
			expect(
				(
					await call('session.open', {
						...writer,
						focus: { ...focus, sceneId: 'scene-b' },
					})
				).session.sessionId,
			).toBe(original.sessionId)
			expect(
				(await call('session.open', { ...writer, role: 'director' })).session
					.sessionId,
			).not.toBe(original.sessionId)
			const topic = {
				...writer,
				anchorKind: 'rule_topic',
				anchorId: 'topic-a',
			} as const
			await expect(call('session.open', topic)).rejects.toThrow()
			await expect(
				call('session.open', {
					...topic,
					scopeRefs: [{ kind: 'style', id: 'palette', revision: 1 }],
				}),
			).rejects.toThrow()
			const scopeRefs = [{ kind: 'chapter', id: chapterId, revision: 7 }]
			const { session: special } = await call('session.open', {
				...topic,
				title: '对白节奏',
				scopeRefs,
			})
			expect(special.scopeRefs).toEqual(scopeRefs)
			expect(
				(await call('session.open', { ...topic, scopeRefs })).session,
			).toMatchObject({ sessionId: special.sessionId, title: '对白节奏' })
			await expect(
				call('session.open', {
					...topic,
					scopeRefs: [{ ...scopeRefs[0], revision: 8 }],
				}),
			).rejects.toThrow()
			const redirect = {
				workId,
				kind: 'chapter' as const,
				oldId: chapterId,
				oldLabel: '雨中庭院',
				successorIds: ['ch-2', 'ch-3'],
			}
			expect(() => recordAnchorRedirect(project, redirect)).toThrow()
			expect(() =>
				project.store.runInTransaction(() => {
					recordAnchorRedirect(project, redirect)
					throw new Error('回滚')
				}),
			).toThrow('回滚')
			expect(
				(await call('session.open', writer)).session.redirect,
			).toBeUndefined()
			project.store.runInTransaction(() =>
				recordAnchorRedirect(project, redirect),
			)
			expect(
				(await call('session.get', { workId, sessionId: original.sessionId }))
					.session,
			).toMatchObject({
				sessionId: original.sessionId,
				anchorId: chapterId,
				redirect: { oldLabel: '雨中庭院', successorIds: ['ch-2', 'ch-3'] },
			})
			await expect(call('session.open', writer)).rejects.toMatchObject({
				code: 'not_found',
			})
			project.store.upsertChapter({
				workId,
				volumeId,
				chapterId: 'ch-3',
				seq: 3,
				title: '庭院深处',
				status: 'writing',
			})
			expect(await call('session.open', writer)).toMatchObject({
				created: false,
				session: {
					sessionId: original.sessionId,
					anchorId: 'ch-3',
					redirect: { oldLabel: '雨中庭院', successorIds: ['ch-2', 'ch-3'] },
				},
			})
			await expect(
				call('session.open', { ...writer, role: 'reviewer' }),
			).rejects.toThrow()
			expect(requests).toEqual([])
		})
	})

	it('旧会话按原对象补出主题，列表和详情一致且不改存档', async () => {
		await exercise(async ({ project, call, requests }) => {
			const { sessionId } = project.store.createSession({
				workId,
				role: 'reviewer',
				anchorKind: 'chapter',
				anchorId: chapterId,
				title: '审稿',
				origin: 'pipeline',
			})
			const { sessions } = await call('session.list', { workId })
			const { session } = await call('session.get', { workId, sessionId })
			expect(session.title).toBe('第 1 章「雨中庭院」')
			expect(sessions.find((s) => s.sessionId === sessionId)?.title).toBe(
				session.title,
			)
			expect(project.store.getSession(sessionId)?.title).toBe('审稿')
			const opened = await call('session.open', {
				workId,
				role: 'archivist',
				anchorKind: 'volume',
				anchorId: volumeId,
			})
			expect(opened.session.title).toContain(volume.title)
			expect(requests).toEqual([])
		})
	})

	it('C01 素材池、正式写入、章节链和角色页按同一结构化资产身份定位，不截取素材键', async () => {
		await exercise(async ({ project, call }) => {
			const task = {
				assetId: 'wrong/costume/rain',
				characterId: 'actual',
				kind: 'expression' as const,
				chapterId,
			}
			await project.write(projectFiles.character(scope, task.characterId), {
				formatVersion,
				entries: [
					{
						id: task.characterId,
						name: '小雨',
						aliases: [],
						status: 'confirmed',
						firstSeenChapter: chapterId,
					},
				],
			})
			const { painterSession, supervisorSession } =
				await findOrCreateAssetSessions(project, workId, task)
			expect(painterSession.title).toBe('角色立绘：小雨')
			expect(supervisorSession.title).toBe('角色立绘验收：小雨')
			expect(painterSession).toMatchObject({
				anchorKind: 'character',
				anchorId: 'actual',
			})
			expect(supervisorSession.linkedSessionId).toBe(painterSession.sessionId)
			project.store.upsertAsset({
				workId,
				assetId: task.assetId,
				kind: task.kind,
				scopeLevel: 'work',
				scopeId: workId,
				filePath: 'assets/expression.webp',
				status: 'pending',
				revision: 1,
				metadata: { chapterId, characterId: task.characterId },
			})
			await call('bibleAssets.replaceUpload', {
				workId,
				assetId: task.assetId,
				targetRevision: 1,
				dataBase64: image,
			})
			const { session } = await call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'style',
				anchorId: workId,
				focus: { kind: 'asset', id: task.assetId, assetId: task.assetId },
			})
			expect(session.sessionId).toBe(painterSession.sessionId)
			const { entries } = await call('session.get', {
				workId,
				sessionId: session.sessionId,
			})
			expect(entries).toContainEqual(
				expect.objectContaining({
					kind: 'card',
					card: expect.objectContaining({
						kind: 'asset_preview',
						change: expect.objectContaining({
							kind: 'image',
							after: expect.stringContaining('data:image/webp;base64,'),
						}),
					}),
				}),
			)
			const chain = await call('workflow.chapter.chain', chapter)
			expect(chain.assets).toContainEqual(
				expect.objectContaining({
					assetId: task.assetId,
					painter: expect.objectContaining({
						sessionId: painterSession.sessionId,
					}),
					artSupervisor: expect.objectContaining({
						sessionId: supervisorSession.sessionId,
					}),
				}),
			)
			const stored = project.store.getAsset(workId, task.assetId)
			expect(stored?.metadata.characterId).toBe('actual')
			expect(stored?.depicts).toEqual({ characters: ['actual'] })
			const registry = await project.read(projectFiles.assetRegistry(scope))
			expect(registry.entries).toContainEqual(
				expect.objectContaining({ id: task.assetId, depicts: stored?.depicts }),
			)
			const old = project.store.createSession({
				workId,
				role: 'painter',
				origin: 'pipeline',
				anchorKind: 'character',
				anchorId: task.characterId,
				title: '原画师',
			})
			expect(
				(await call('session.get', { workId, sessionId: old.sessionId }))
					.session.title,
			).toBe(painterSession.title)
			// 继承登记里明确的多人图不能被单一会话归属覆盖。
			const depicts = { characters: ['actual', 'guest'] }
			const groupId = 'actors/scene/group'
			await project.write(projectFiles.assetRegistry({ level: 'series' }), {
				formatVersion,
				entries: [
					{
						id: groupId,
						type: 'character',
						status: 'drawn',
						path: 'assets/group.webp',
						aliases: [],
						depicts,
					},
				],
			})
			await call('bibleAssets.replaceUpload', {
				workId,
				assetId: groupId,
				anchorId: 'actual',
				kind: 'character',
				targetRevision: 0,
				dataBase64: image,
			})
			expect(project.store.getAsset(workId, groupId)?.depicts).toEqual(depicts)
			expect(
				(await project.read(projectFiles.assetRegistry(scope))).entries,
			).toContainEqual(expect.objectContaining({ id: groupId, depicts }))
			for (const [kind, anchorKind, anchorId] of [
				['variant', 'location', 'alley'],
				['cg', 'chapter', chapterId],
				['style', 'style', workId],
			] as const) {
				const sessions = await findOrCreateAssetSessions(project, workId, {
					assetId: `wrong/${kind}`,
					kind,
					locationId: 'alley',
					chapterId,
				})
				expect(sessions.anchor).toEqual({ anchorKind, anchorId })
			}
			await expect(
				findOrCreateAssetSessions(project, workId, {
					assetId: 'wrong/missing',
					kind: 'expression',
				}),
			).rejects.toThrow()
			await expect(
				call('session.open', {
					workId,
					role: 'painter',
					anchorKind: 'cg',
					anchorId: 'not-found',
				}),
			).rejects.toThrow()
			await expect(
				call('session.open', {
					workId,
					role: 'painter',
					anchorKind: 'character',
					anchorId: 'not-found',
				}),
			).rejects.toThrow()
			expect(
				project.store.listSessions(workId).some((s) => s.anchorId === 'wrong'),
			).toBe(false)
		})
	})

	it('B07 / S26 / S35 首次落笔固定决定、原装束与回复；跨作品上传、放弃或换对象 不得误投或覆盖', async () => {
		await exercise(async ({ call, project, other, requests, settled }) => {
			const {
				session: { sessionId },
			} = await call('session.open', producer)
			const address = { workId, sessionId }
			const original = persistUiCard(project, sessionId, {
				kind: 'proposal',
				status: 'pending_confirm',
				title: '更改雨衣',
				summary: '确认颜色',
				change: { kind: 'text', before: '蓝色', after: '黄色' },
			})
			const proposal = project.store.createProposal({
				...address,
				entryId: original.entryId,
				actionKind: 'change_costume',
				targetKind: 'asset',
				targetId: 'coat',
				targetRevision: 7,
				summary: { title: '更改装束' },
			})
			const decisionRef: DecisionRef = {
				workId,
				itemId: 'item-coat',
				partId: 'part-yellow',
				proposalId: proposal.proposalId,
				decisionKind: 'costume',
				target: { kind: 'asset', id: 'coat', revision: 7 },
				resultRevision: 9,
				allowedActions: ['approve', 'reject'],
			}
			const coat = {
				kind: 'asset',
				id: 'coat',
				assetId: 'coat',
				label: '黄色雨衣',
				objectRevision: 7,
				contentRef: { contentId: 'coat-revision', path: 'assets/coat.webp' },
			} as const
			const dress = {
				kind: 'asset',
				id: 'dress',
				assetId: 'dress',
				label: '蓝色裙子',
			} as const
			const key = {
				workId,
				kind: 'session',
				ownerId: sessionId,
				partId: decisionRef.partId,
				baseRevision: 7,
			} as const
			const originalContext = {
				focus: coat,
				decisionRef,
				replyToEntryId: original.entryId,
				page: { view: 'costumes', workId },
			}
			const { draft } = await call('crew.draft.put', {
				...key,
				content: { ...originalContext, text: '改一改' },
			})
			const ref = {
				draftId: draft.draftId,
				baseRevision: 7,
				partId: key.partId,
			}
			const switched = await call('crew.draft.put', {
				...key,
				content: {
					focus: dress,
					text: '改一改袖口',
					citations,
					decisionRef: { ...decisionRef, itemId: 'item-dress' },
				},
			})
			expect(switched.draft.content).toEqual({
				...originalContext,
				citations,
				text: '改一改袖口',
			})
			const target = { ...address, ref }
			const upload = {
				workId: workB,
				draft: target,
				filename: 'coat.png',
				mimeType: 'image/png',
				dataBase64: image,
			}
			const attachment = await call('session.attachment.upload', upload)
			expect(attachment.url).toContain(workId)
			expect(await listAttachments(project)).toEqual([attachment.relativePath])
			expect(await listAttachments(other)).toEqual([])
			const saved = (await call('crew.draft.get', key)).draft
			expect(saved?.content).toMatchObject({
				...originalContext,
				attachmentPaths: [attachment.relativePath],
			})
			expect(
				(await call('crew.draft.get', { ...key, baseRevision: 8 })).draft,
			).toBeNull()
			await expect(
				call('session.send', {
					...address,
					draft: { ...ref, draftId: 'stale' },
				}),
			).rejects.toThrow()
			expect((await call('crew.draft.get', key)).draft).toEqual(saved)
			const sent = await call('session.send', { ...address, draft: ref })
			await settled()
			expect(sent.entry).toMatchObject({
				...originalContext,
				citations,
				text: '改一改袖口',
				attachments: [expect.objectContaining({ url: attachment.url })],
			})
			expect(sent.entry.text).not.toContain('会话上下文')
			expect(requests[0]).toContain('黄色雨衣')
			expect(requests[0]).not.toContain('蓝色裙子')
			expect(requests[0]).toContain('同意，批准执行')
			expect(requests[0]).toContain('不能作为批准')
			expect(requests[0]).toContain(image)
			expect((await call('crew.draft.get', key)).draft).toBeNull()
			await expect(call('session.attachment.upload', upload)).rejects.toThrow()
			const reopened = await call('session.get', address)
			expect(
				reopened.entries.find((e) => e.entryId === sent.entry.entryId),
			).toEqual(sent.entry)
			expect(reopened.entries[0].card?.change).toEqual({
				kind: 'text',
				before: '蓝色',
				after: '黄色',
			})
			expect(reopened.proposals[0]).toMatchObject({
				proposalId: proposal.proposalId,
				status: 'pending',
			})
			const next = await call('crew.draft.put', {
				...key,
				content: { ...originalContext, text: '明确换对象' },
			})
			const changed = await call('crew.draft.put', {
				...key,
				retarget: true,
				content: { focus: dress, text: '只改裙摆' },
			})
			expect(changed.draft.draftId).not.toBe(next.draft.draftId)
			expect(changed.draft.content).toEqual({ focus: dress, text: '只改裙摆' })
			await expect(
				call('session.attachment.upload', {
					...upload,
					draft: { ...target, ref: { ...ref, draftId: next.draft.draftId } },
				}),
			).rejects.toThrow()
			expect(await listAttachments(project)).toEqual([attachment.relativePath])
			expect((await call('crew.draft.discard', key)).discarded).toBe(true)
			expect((await call('crew.draft.get', key)).draft).toBeNull()
			expect(requests).toHaveLength(1)
		})
	})

	it('通用 crew_draft 同一对象按种类、子项和修订隔离；空稿可随页面切换，附件失败不清稿，手动移除后可发', async () => {
		await exercise(async ({ call, requests, settled }) => {
			const {
				session: { sessionId },
			} = await call('session.open', producer)
			const keys = (['session', 'script', 'settings', 'review'] as const).map(
				(kind) => ({
					kind,
					workId,
					ownerId: sessionId,
					partId: 'one',
					baseRevision: 'draft-v1',
				}),
			)
			for (const key of keys)
				await call('crew.draft.put', {
					...key,
					content: { text: key.kind === 'session' ? '' : key.kind, focus },
				})
			for (const key of keys.slice(1)) {
				expect((await call('crew.draft.get', key)).draft?.content.text).toBe(
					key.kind,
				)
				expect(
					(await call('crew.draft.get', { ...key, partId: 'two' })).draft,
				).toBeNull()
			}
			const key = keys[0]
			const newFocus = { ...focus, sceneId: 's-2' }
			const { draft } = await call('crew.draft.put', {
				...key,
				content: {
					focus: newFocus,
					text: '换场',
					attachmentPaths: ['attachments/not-here.png'],
				},
			})
			expect(draft.content.focus).toEqual(newFocus)
			const ref = {
				baseRevision: key.baseRevision,
				partId: key.partId,
				draftId: draft.draftId,
			}
			await expect(
				call('session.send', { workId, sessionId, draft: ref }),
			).rejects.toThrow()
			expect((await call('crew.draft.get', key)).draft).toEqual(draft)
			await call('crew.draft.put', {
				...key,
				content: { text: '换场', attachmentPaths: [] },
			})
			const sent = await call('session.send', { workId, sessionId, draft: ref })
			await settled()
			expect(sent.entry.focus).toEqual(newFocus)
			expect(sent.entry.attachments).toBeUndefined()
			expect((await call('crew.draft.get', keys[1])).draft?.content.text).toBe(
				'script',
			)
			expect(requests).toHaveLength(1)
			expect(requests[0]).toContain('换场')
		})
	})

	it('R:620 仅图或仅引用不合成正文、不批准；展示有进度和差异，模型仅见引用、图片和制片紧凑快照', async () => {
		await exercise(async ({ call, project, requests, events, settled }) => {
			const {
				session: { sessionId },
			} = await call('session.open', producer)
			const address = { workId, sessionId }
			await call('session.subscribe', address)
			const proposal = project.store.createProposal({
				...address,
				actionKind: 'rewrite_scene',
				targetKind: 'chapter',
				targetId: chapterId,
				targetRevision: 7,
				summary: { title: '改写第一场' },
			})
			const progress = persistUiCard(project, sessionId, {
				kind: 'tool_progress',
				status: 'running',
				title: '正在整理',
				summary: '透明蝴蝶进度标记',
			})
			const change = {
				kind: 'text' as const,
				before: '这里下雨',
				after: '这里下雪',
			}
			persistUiCard(project, sessionId, {
				kind: 'tool_result',
				status: 'success',
				title: '改动',
				summary: '预览对比',
				change,
			})
			await expect(
				call('session.send', {
					...address,
					text: '   ',
					citations: [],
					attachmentPaths: [],
				}),
			).rejects.toThrow()
			await expect(
				call('session.send', {
					...address,
					text: '回复',
					replyToEntryId: 'missing',
				}),
			).rejects.toThrow()
			const attachment = await call('session.attachment.upload', {
				workId,
				filename: 'rain.png',
				dataBase64: image,
			})
			const imageSend = await call('session.send', {
				...address,
				focus,
				attachmentPaths: [attachment.relativePath],
			})
			await settled()
			expect(imageSend.entry.text).toBeUndefined()
			expect(imageSend.entry.attachments?.[0].url).toBe(attachment.url)
			expect(requests[0]).toContain(image)
			expect(requests[0]).toContain('current-state')
			expect(requests[0]).not.toContain('透明蝴蝶进度标记')
			expect((await call('session.get', address)).proposals[0].status).toBe(
				'pending',
			)
			const cited = await call('session.send', {
				...address,
				citations,
				focus,
				replyToEntryId: progress.entryId,
			})
			await settled()
			expect(cited.entry.text).toBeUndefined()
			expect(cited.entry.citations).toEqual(citations)
			expect(requests[1]).toContain(image)
			expect(requests[1]).toContain('原文 第一章')
			expect(requests[1]).toContain('同意，批准执行')
			expect(requests[1]).not.toContain('透明蝴蝶进度标记')
			const { entries, proposals } = await call('session.get', address)
			expect(entries[0].card?.summary).toBe('透明蝴蝶进度标记')
			expect(entries[1].card?.change).toEqual(change)
			expect(
				entries.filter((e) => e.actor === 'user').map((e) => e.text),
			).toEqual([undefined, undefined])
			expect(proposals).toContainEqual(
				expect.objectContaining({
					proposalId: proposal.proposalId,
					status: 'pending',
				}),
			)
			const identity = {
				...address,
				origin: 'user',
				executorRole: 'producer',
				focus,
				taskId: cited.entry.entryId,
				executionId: cited.entry.executionId,
			}
			expect(cited.entry.executionId).toBeTruthy()
			const { sessions } = await call('session.list', { workId })
			expect(sessions[0]).toMatchObject({
				...identity,
				anchorKind: 'work',
				anchorId: workId,
				lastEntryId: entries.at(-1)?.entryId,
			})
			const { roles } = await call('crew.overview', { workId })
			expect(
				roles.find((r) => r.role === 'producer')?.activities,
			).toContainEqual(expect.objectContaining(identity))
			await expect
				.poll(() => events)
				.toContainEqual({
					type: 'session.delta',
					payload: expect.objectContaining({
						...identity,
						entryId: expect.any(String),
					}),
				})
			await expect
				.poll(() => events)
				.toContainEqual({
					type: 'crew.summary',
					payload: expect.objectContaining({
						roles: expect.arrayContaining([
							expect.objectContaining({
								role: 'producer',
								activities: expect.arrayContaining([
									expect.objectContaining(identity),
								]),
							}),
						]),
					}),
				})
			expect(requests).toHaveLength(2)
			const uuid = cited.entry.entryId
			expect(
				scanDtoForLeaks({
					lastEntryId: uuid,
					taskId: uuid,
					executionId: uuid,
					anchors: [
						{
							sourceWorkId: uuid,
							importId: uuid,
							originalChapterId: 'ch0001',
							originalParagraphId: 'p0001',
						},
					],
				}),
			).toEqual([])
			expect(
				scanDtoForLeaks({
					text: `来源 ${uuid}`,
					lastResult: 'chapterId',
					executionId: `多余文字 ${uuid}`,
					label: '原文 ch0001 p0001',
					importId: `来自 ${uuid}`,
					originalParagraphId: '读取 p0001',
				}),
			).toEqual([
				expect.stringContaining('UUID @text'),
				expect.stringContaining('内部字段名 @lastResult'),
				expect.stringContaining('UUID @executionId'),
				expect.stringContaining('章节编号 @label'),
				expect.stringContaining('段落编号 @label'),
				expect.stringContaining('UUID @importId'),
				expect.stringContaining('段落编号 @originalParagraphId'),
			])
		})
	})

	it('R:620 实际运行中 auto / steer 在工具循环下一轮生效；follow_up 待循环结束，三次插话都保留本轮执行身份', async () => {
		await exercise(
			async ({ app, call, requests, settled, entering, release, events }) => {
				const {
					session: { sessionId },
				} = await call('session.open', producer)
				const address = { workId, sessionId }
				await call('session.subscribe', address)
				const first = await call('session.send', {
					...address,
					focus,
					text: '初始消息',
				})
				expect(first).toMatchObject({ mode: 'started', effectiveAt: 'now' })
				await entering.promise
				const pending = await call('session.get', address)
				expect(pending.session).toMatchObject({
					status: 'running',
					currentAction: '处理中',
				})
				expect(pending.session.lastResult).toBeUndefined()
				expect(first.entry.executionId).toBeTruthy()
				const identity = {
					taskId: first.entry.entryId,
					executionId: first.entry.executionId,
					executorRole: 'producer',
					origin: 'user',
				}
				// 在真实注册表的入口读取写入方的 SQLite 状态，仍交给原方法和 pi 队列。
				const runtime = app['runtimes'].get(workId)
				if (!runtime) throw new Error('会话运行时未启动')
				const { registry, project } = runtime
				const dispatches: [string, boolean][] = []
				for (const name of ['steer', 'followUp'] as const) {
					const deliver = registry[name].bind(registry)
					registry[name] = (id, message) => {
						dispatches.push([name, project.database.isTransaction])
						return deliver(id, message)
					}
				}
				// 写入已结束但 COMMIT 才失败：消息与草稿消费一起回滚，pi 不能收到它们。
				const key = {
					workId,
					kind: 'session' as const,
					ownerId: sessionId,
					baseRevision: 1,
				}
				const { draft } = await call('crew.draft.put', {
					...key,
					content: { text: '不应进入队列' },
				})
				project.database.exec(`CREATE TABLE reject_dispatch(id TEXT REFERENCES session(session_id) DEFERRABLE INITIALLY DEFERRED);
					CREATE TRIGGER reject_live AFTER INSERT ON session_entry WHEN NEW.actor='user'
					BEGIN INSERT INTO reject_dispatch VALUES('missing'); END`)
				for (const mode of ['steer', 'follow_up'] as const)
					await expect(
						call('session.send', {
							...address,
							mode,
							draft: { draftId: draft.draftId, baseRevision: 1 },
						}),
					).rejects.toThrow()
				project.database.exec(
					'DROP TRIGGER reject_live; DROP TABLE reject_dispatch',
				)
				expect(dispatches).toEqual([])
				expect((await call('crew.draft.get', key)).draft).toEqual(draft)
				expect((await call('session.get', address)).entries).toEqual(
					pending.entries,
				)
				for (const [mode, text] of [
					['auto', '默认插话'],
					['steer', '主动插话'],
					['follow_up', '稍后追问'],
				] as const) {
					const live = await call('session.send', {
						...address,
						text,
						mode,
						focus,
						citations,
					})
					const effectiveAt = mode === 'follow_up' ? 'after_turn' : 'next_turn'
					expect(live).toMatchObject({
						mode: mode === 'follow_up' ? 'follow_up' : 'steered',
						effectiveAt,
						entry: {
							...identity,
							text,
							focus,
							citations,
							requestedMode: mode,
							effectiveAt,
						},
					})
					await expect
						.poll(() => events)
						.toContainEqual({
							type: 'session.delta',
							payload: expect.objectContaining({
								...identity,
								entryId: live.entry.entryId,
								effectiveAt,
							}),
						})
				}
				expect(dispatches).toEqual([
					['steer', false],
					['steer', false],
					['followUp', false],
				])
				expect(requests).toHaveLength(1)
				expect(requests[0]).not.toContain('默认插话')
				release.resolve()
				await settled()
				expect(requests[1]).toContain('默认插话')
				expect(requests[1]).toContain('原文 第一章')
				expect(requests[1]).not.toContain('稍后追问')
				const steered = requests.findIndex((r) => r.includes('主动插话'))
				expect(steered).toBeGreaterThan(0)
				expect(
					requests.findIndex((r) => r.includes('稍后追问')),
				).toBeGreaterThan(steered)
				const timeline = await call('session.get', address)
				expect(
					timeline.entries.filter((e) => e.actor === 'user').map((e) => e.text),
				).toEqual(['初始消息', '默认插话', '主动插话', '稍后追问'])
				expect(timeline.session.steered).toBe(true)
				expect(timeline.session).toMatchObject({
					status: 'done',
					lastResult: '已记录本次意见。',
				})
			},
			[],
			1,
		)
	})

	it('C01 制作计划会话内的创作者插入任务，同步主线与工具卡都保留发起人和实际执行职务', async () => {
		await exercise(
			async ({ call, requests, settled }) => {
				const main = await call('session.open', {
					...producer,
					origin: 'producer',
				})
				const { session } = await call('session.open', {
					workId,
					role: 'director',
					anchorKind: 'chapter',
					anchorId: chapterId,
					origin: 'pipeline',
				})
				expect(session.origin).toBe('pipeline')
				const address = { workId, sessionId: session.sessionId }
				const sent = await call('session.send', {
					...address,
					focus,
					text: '汇报本场演出',
				})
				await settled()
				expect(requests).toHaveLength(2)
				const identity = {
					executorRole: 'director',
					origin: 'user',
					taskId: sent.entry.entryId,
					executionId: sent.entry.executionId,
				}
				const delivered = await call('session.get', address)
				expect(delivered.entries).toContainEqual(
					expect.objectContaining({
						...identity,
						kind: 'card',
						card: expect.objectContaining({
							kind: 'sync_notice',
							status: 'success',
						}),
					}),
				)
				const { entries } = await call('session.get', {
					workId,
					sessionId: main.session.sessionId,
				})
				expect(entries).toContainEqual(
					expect.objectContaining({
						...identity,
						kind: 'sync',
						syncSummary: '已核对庭院演出。',
					}),
				)
				const chain = await call('workflow.chapter.chain', chapter)
				expect(chain.director).toMatchObject({
					...identity,
					...address,
					focus,
					status: 'done',
				})
			},
			['report', 200],
		)
	})

	it('R:620 停止真实在途会话，迟到回复不能把未交付任务记为完成', async () => {
		// 先录完离线响应。严格回放暂停在请求已发、响应尚未交给运行时的位置。
		for (const mode of ['record', 'strict'] as const) {
			const app = await start(mode, [], mode === 'strict' ? 1 : 0)
			try {
				const { call, requests, entering, release, settled } = app
				const {
					session: { sessionId },
				} = await call('session.open', producer)
				const address = { workId, sessionId }
				await call('session.send', {
					...address,
					focus,
					text: '本次只检查停止',
				})
				if (mode === 'strict') {
					await entering.promise
					expect((await call('session.abort', address)).aborted).toBe(true)
					release.resolve()
				}
				await settled()
				const { session } = await call('session.get', address)
				expect(session.status).toBe(mode === 'record' ? 'done' : 'interrupted')
				if (mode === 'strict') {
					expect(session.lastResult).toBeUndefined()
					expect(
						new ExecutionStore(app.project).listResumeRefs(workId),
					).toContainEqual(expect.objectContaining({ sessionId }))
				}
				expect(requests).toHaveLength(1)
			} finally {
				await app.close()
			}
		}
	})

	it('S33 / R:620 只恢复指定失败尾轮的冻结输入；旧尾、错执行、未知回执与已完成轮均不重发', async () => {
		await exercise(
			async ({ call, project, requests, settled }) => {
				const executions = new ExecutionStore(project)
				async function fail(role: 'producer' | 'reviewer' | 'director') {
					const {
						session: { sessionId },
					} = await call('session.open', {
						workId,
						role,
						anchorKind: 'chapter',
						anchorId: chapterId,
					})
					const sent = await call('session.send', {
						workId,
						sessionId,
						focus,
						text: `说明意见 ${role}`,
					})
					await settled()
					const interrupted = executions
						.listResumeRefs(workId)
						.find((e) => e.sessionId === sessionId)
					expect(interrupted?.taskId).toBe(sent.entry.entryId)
					return {
						workId,
						sessionId,
						tailEntryId: sent.entry.entryId,
						interruptedExecutionId: sent.entry.executionId,
					}
				}
				const one = await fail('producer')
				const two = await fail('reviewer')
				const unknown = await fail('director')
				project.database
					.prepare(
						"UPDATE model_request SET state='unknown',retry_approved_at=NULL WHERE execution_id=?",
					)
					.run(unknown.interruptedExecutionId ?? '')
				await expect(
					call('session.retry', { ...one, tailEntryId: two.tailEntryId }),
				).rejects.toThrow()
				await expect(
					call('session.retry', {
						...one,
						interruptedExecutionId: two.interruptedExecutionId,
					}),
				).rejects.toThrow()
				await expect(
					call('session.retry', {
						...unknown,
						interruptedExecutionId: undefined,
					}),
				).rejects.toMatchObject({
					message: expect.stringContaining('还没有结果'),
				})
				expect(requests).toHaveLength(3)
				project.store.bumpChapterRevision(workId, chapterId)
				const resumed = await call('session.retry', {
					...one,
					instruction: '接续先前意见',
				})
				await settled()
				expect(resumed.resumesExecutionId).toBe(one.interruptedExecutionId)
				expect(resumed.executionId).not.toBe(one.interruptedExecutionId)
				expect(executions.get(resumed.executionId)).toMatchObject({
					sessionId: one.sessionId,
					status: 'delivered',
					taskId: one.tailEntryId,
					inputRef: { chapterId, inputChapterRevision: 7 },
				})
				expect(requests[3]).toContain('接续先前意见')
				expect(requests[3]).toContain('雨中庭院')
				expect(requests[3]).not.toContain('说明意见 reviewer')
				expect(
					executions
						.listResumeRefs(workId)
						.map((e) => e.sessionId)
						.sort(),
				).toEqual([two.sessionId, unknown.sessionId].sort())
				await expect(call('session.retry', one)).rejects.toThrow()
				expect(requests).toHaveLength(4)
			},
			[401, 401, 401, 200],
		)
	})
})
