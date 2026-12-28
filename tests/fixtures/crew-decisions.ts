import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { expect } from 'vitest'
import type { CrewAppDependencies } from '../../packages/creator/src/app'
import { createCrewAppRuntime } from '../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	DecisionRef,
	EventEnvelope,
} from '../../packages/creator/src/contract'
import type {
	DecisionSelection,
	ResolutionInput,
} from '../../packages/creator/src/contract/decisions'
import {
	evaluateWorkflowPlan,
	reviewGate,
} from '../../packages/creator/src/crew'
import { registerPainterCandidate } from '../../packages/creator/src/domain/assets'
import { gateParts, readGate } from '../../packages/creator/src/domain/gates'
import { decisionRefFor } from '../../packages/creator/src/domain/items'
import { DomainProject } from '../../packages/creator/src/domain/project'
import { publishChapter } from '../../packages/creator/src/domain/publication'
import { indexImportedSource } from '../../packages/creator/src/domain/source'
import { createRegistry } from '../../packages/creator/src/registry'
import { createReplayFetch } from '../../packages/creator/src/replay'
import { textSse } from './kernel-sse'
import { series, volume, work, workA, workB } from './work-packages/series'

export function bindDecision(
	ref: DecisionRef,
	selection?: DecisionSelection,
): ResolutionInput {
	const {
		workId,
		itemId,
		gateId,
		partId,
		proposalId,
		target,
		resultRevision: expectedRevision,
	} = ref
	return {
		workId,
		itemId,
		gateId,
		partId,
		proposalId,
		target,
		expectedRevision,
		decisionId: randomUUID(),
		decision: 'approve',
		...(selection ? { selection } : {}),
	}
}
export async function proposalInput(
	dir: string,
	workId: string,
	proposalId: string,
): Promise<ResolutionInput> {
	const project = await DomainProject.open(dir)
	try {
		const ref = decisionRefFor(project, workId, proposalId)
		if (!ref) throw new Error(`缺少决定对象：${proposalId}`)
		const part = ref.gateId
			? gateParts(project, readGate(project, workId, ref.gateId)).find(
					(p) => p.partId === ref.partId,
				)
			: undefined
		if (ref.decisionKind === 'outline')
			return bindDecision(ref, {
				baseRevisions: [
					{ workId, outlineRevision: Number(ref.target.revision) },
				],
			})
		if (part?.publicationId)
			return bindDecision(ref, { publicationId: part.publicationId })
		if (part?.candidates[0]) {
			const { assetId, candidateId } = part.candidates[0]
			return bindDecision(ref, {
				assetId,
				candidateId,
				...(part.styleRef ? { styleRef: part.styleRef } : {}),
			})
		}
		return bindDecision(ref)
	} finally {
		project.close()
	}
}
// 关闭写稿步骤的门禁/队列夹具也必须提供真实台词；这里绝不直接写发布标记。
export async function authorChapters(project: DomainProject, workId: string) {
	for (const c of project.store.listChapters(workId)) {
		const doc = projectFiles.chapter(c)
		const chapter = await project.readOptional(doc)
		if (chapter?.sceneIds.length) continue
		const paragraphIds = chapter?.paragraphIds.length
			? chapter.paragraphIds
			: ['p0001']
		await project.write(doc, {
			formatVersion,
			chapterId: c.chapterId,
			title: c.title,
			cg: [],
			...chapter,
			paragraphIds,
			sceneIds: ['12345678'],
		})
		await project.writeFile(
			projectFiles.scene(c, '12345678'),
			`scene 庭院\nsource ${paragraphIds[0]}-${paragraphIds.at(-1)}\n\n: 灯下，雨声渐远。 #aaaa\n`,
		)
	}
}
// 现有路由用例先用真的门禁求值器发提案；不再凭门禁名写入批准。
export async function setupGate(
	dir: string,
	workId: string,
	stepId: 'outline' | 'bible' | 'ch1_playtest',
) {
	const project = await DomainProject.open(dir)
	try {
		const work = project.store.getWork(workId)
		if (!work) throw new Error('缺少测试作品')
		const chapter =
			stepId === 'ch1_playtest'
				? project.store.listChapters(workId)[0]
				: undefined
		if (chapter) {
			await authorChapters(project, workId)
			const { publication } = await publishChapter(
				project,
				chapter,
				'production',
				chapter.revision,
			)
			if (!publication.playable) throw new Error('试玩门禁没有可编译的场次。')
		}
		if (stepId === 'bible')
			project.store.upsertWorkflowPlan({
				workId,
				scopeKind: 'work',
				scopeId: workId,
				steps: [{ stepId, role: 'archivist', enabled: true, gate: 'manual' }],
				updatedBy: 'user',
			})
		const plan = evaluateWorkflowPlan(project, {
			workId,
			volumeId: work.volumeId,
			chapterId: chapter?.chapterId,
		})
		reviewGate({ project, emit() {} }, workId, plan, stepId, stepId, chapter)
		const p = project.store
			.listProposals(workId, { status: 'pending' })
			.find((p) => p.targetId === stepId)
		if (!p) throw new Error(`没有生成待确认提案：${stepId}`)
		return await proposalInput(dir, workId, p.proposalId)
	} finally {
		project.close()
	}
}

// 直接调度器的旧集成用例也必须经注册表提交。执行仍由原先拥有该槽的调度器负责。
export async function resolvePendingGate(
	project: DomainProject,
	workId: string,
	gateKey: string,
) {
	const app = createCrewAppRuntime({
		cacheDir: join(project.root, 'cache'),
		resolveProjectDir: async () => project.root,
		publishEvent() {},
	})
	const registry = createRegistry()
	app.register(registry)
	try {
		const pending = project.store
			.listProposals(workId, { status: 'pending' })
			.filter((p) => p.summary.gateKey === gateKey)
		if (!pending.length) throw new Error(`缺少待确认提案：${gateKey}`)
		for (const p of pending)
			await registry.run(
				'session.proposal.resolve',
				await proposalInput(project.root, workId, p.proposalId),
				new AbortController().signal,
			)
	} finally {
		await app.shutdown()
	}
}

export async function prepareVisualResult(boot: {
	project: DomainProject
	workId: string
	volumeId: string
}) {
	const imageData = await sharp({
		create: { width: 64, height: 64, channels: 3, background: '#6489a0' },
	})
		.png()
		.toBuffer()
	return registerPainterCandidate(boot.project, {
		workId: boot.workId,
		volumeId: boot.volumeId,
		kind: 'style',
		assetId: 'main_visual',
		imageData,
		inspectionSummary: '画风符合要求',
	})
}

export const volumeId = 'vol-a'
export async function makeProject(dir: string, workId = workA, count = 2) {
	const project = await DomainProject.create(dir, {
		...series,
		formatVersion,
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		...volume,
		formatVersion,
		workIds: [workId],
	})
	const chapterIds = Array.from({ length: count }, (_, i) => `ch-${i + 1}`)
	await project.write(projectFiles.work(volumeId, workId), {
		...work,
		formatVersion,
		workId,
		chapterIds,
	})
	project.store.upsertWork({ workId, volumeId, title: work.title })
	for (const [i, chapterId] of chapterIds.entries()) {
		const title = `雨中庭院 ${i + 1}`
		project.store.upsertChapter({
			workId,
			chapterId,
			volumeId,
			title,
			seq: i + 1,
		})
		await project.write(projectFiles.chapter({ workId, volumeId, chapterId }), {
			formatVersion,
			chapterId,
			title,
			sceneIds: [],
			cg: [],
			paragraphIds: ['p0001'],
		})
	}
	indexImportedSource(project.database, [
		{
			workId,
			volumeId,
			chapters: project.store
				.listChapters(workId)
				.map(({ chapterId, title }) => ({
					chapterId,
					title,
					paragraphs: [{ id: 'p0001', text: '灯下，雨声渐远。' }],
				})),
		},
	])
	await authorChapters(project, workId)
	await readyOutline(project, workId)
	return project
}
export async function readyOutline(project: DomainProject, workId: string) {
	const work = project.store.getWork(workId)
	if (!work) throw new Error('缺少作品。')
	const volumeId = work.volumeId
	await project.write(projectFiles.skeleton(volumeId), {
		formatVersion,
		volumeId,
		overview: '雨中的庭院。',
		chapters: project.store
			.listChapters(workId)
			.map((c) => ({ chapterId: c.chapterId, progress: '看见了石桥。' })),
	})
	await project.write(projectFiles.digest(volumeId), {
		formatVersion,
		volumeId,
		summary: '在庭院相遇。',
	})
}
type Recording = 'record' | 'strict'
type Options = {
	statuses?: number[]
	offlineTurn?: (requestNumber: number, body: string) => Response | undefined
	imageEngine?: import('../../packages/creator/src/crew').ArtImageEngine
	beforeModel?: (workId: string, role: string) => Promise<void>
	modelId?: (role: string) => string
	verify?: CrewAppDependencies['verifyModelRequest']
	toolContextFactory?: CrewAppDependencies['toolContextFactory']
	readCrewConfig?: CrewAppDependencies['readCrewConfig']
	readImagePause?: CrewAppDependencies['readImagePause']
	resumeImageQuota?: CrewAppDependencies['resumeImageQuota']
}
/** 制片主动说明是旁路请求，不计入流程请求，也不进录制。 */
export const isProducerUpdate = (body: string) =>
	body.includes('主动向创作者说明刚发生的事')
export const producerUpdateSse = async () =>
	new Response(
		(await textSse('流程有新进展。').text()).replace(
			/,"usage":\{[^}]+\}/gu,
			'',
		),
		{ headers: { 'content-type': 'text/event-stream' } },
	)
export function crewHarness(
	root: string,
	mode: Recording,
	projects: Map<string, DomainProject>,
	options: Options = {},
) {
	const requests: string[] = []
	const events: EventEnvelope['event'][] = []
	let settled = Promise.withResolvers<void>()
	const completed = Promise.withResolvers<void>()
	const cacheDir = join(root, mode, 'cache')
	const observe = async (req: Request) => {
		const body = await req.clone().text()
		const number = requests.push(body)
		return { body, number }
	}
	const replay = createReplayFetch({
		mode,
		directory: join(root, 'cassette'),
		normalizeIds: true,
		rebindIds: true,
		fetch: async (input, init) => {
			if (mode === 'strict') throw new Error('严格回放不得访问网络')
			const { body, number } = await observe(new Request(input, init))
			const status = options.statuses?.[number - 1] ?? 200
			return status === 200
				? (options.offlineTurn?.(number, body) ?? textSse('已核对庭院。'))
				: new Response('请求未完成', { status })
		},
		onReplay: async (request) => {
			await observe(request)
		},
	})
	const start = () => {
		const app = createCrewAppRuntime({
			cacheDir,
			resolveProjectDir: async (id) => projects.get(id)?.root ?? null,
			listBoundWorkIds: async () => [...projects.keys()],
			verifyModelRequest: options.verify,
			readImagePause: options.readImagePause,
			resumeImageQuota: options.resumeImageQuota,
			toolContextFactory: options.toolContextFactory,
			readCrewConfig: options.readCrewConfig,
			...(options.imageEngine
				? {
						toolContextFactory: ({ project, workId, volumeId }) => ({
							project,
							workId,
							volumeId,
							imageEngine: options.imageEngine,
						}),
					}
				: {}),
			publishEvent: ({ event }) => {
				events.push(event)
				if (
					event.type === 'crew.queueChanged' &&
					!event.payload.activeWorkId &&
					event.payload.entries.some((e) => e.state === 'done')
				)
					completed.resolve()
			},
			resolveModel: async (_role, context) => {
				await options.beforeModel?.(context.workId, _role)
				const id = options.modelId?.(_role) ?? 'decision-replay'
				return {
					model: {
						id,
						name: id,
						api: 'openai-completions',
						provider: 'custom',
						baseUrl: 'https://offline.invalid/v1',
						input:
							options.imageEngine || options.toolContextFactory
								? ['text', 'image']
								: ['text'],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						reasoning: false,
						contextWindow: 128000,
						maxTokens: 4096,
					},
					apiKey: 'offline-fixture',
				}
			},
			fetch: async (input, init) => {
				const request = new Request(input, init)
				return isProducerUpdate(await request.clone().text())
					? producerUpdateSse()
					: replay(request)
			},
			onActiveChange: (_id, active) => {
				if (active) settled = Promise.withResolvers<void>()
				else settled.resolve()
			},
		})
		const registry = createRegistry()
		app.register(registry)
		return { app, registry }
	}
	let current = start()
	function call<K extends Command>(name: K, input: CommandInput<K>) {
		return current.registry.run(
			name,
			input,
			new AbortController().signal,
		) as Promise<CommandOutput<K>>
	}
	async function idle() {
		await expect
			.poll(async () => (await call('crew.queue', {})).activeWorkId, {
				timeout: 10_000,
			})
			.toBeNull()
		return call('crew.queue', {})
	}
	async function item(workId = workA) {
		const rows = await call('crew.items', { workId })
		const target = rows.items.find((i) => i.decisionRef)
		if (!target?.decisionRef || !target.sessionId)
			throw new Error(
				'没有待决定的提案：' +
					JSON.stringify([rows, await call('crew.queue', {})]),
			)
		return {
			...target,
			decisionRef: target.decisionRef,
			sessionId: target.sessionId,
		}
	}
	return {
		call,
		idle,
		item,
		events,
		requests,
		settled: () => settled.promise,
		completed: completed.promise,
		cacheDir,
		async restart() {
			await current.app.shutdown()
			current = start()
			return call('crew.queue', {})
		},
		shutdown: () => current.app.shutdown(),
	}
}

export type Harness = ReturnType<typeof crewHarness>
export async function replayScenario(
	run: (
		h: Harness,
		p: DomainProject,
		b: DomainProject,
		mode: Recording,
	) => Promise<void>,
	setup?: (
		p: DomainProject,
		b: DomainProject,
		mode: Recording,
	) => Promise<Options> | Options,
) {
	const root = await mkdtemp(join(tmpdir(), 'novelive-13-'))
	try {
		let count = 0
		for (const mode of ['record', 'strict'] as const) {
			await mkdir(join(root, mode), { recursive: true })
			const p = await makeProject(join(root, mode, 'a'))
			const b = await makeProject(join(root, mode, 'b'), workB)
			const h = crewHarness(
				root,
				mode,
				new Map([
					[workA, p],
					[workB, b],
				]),
				await setup?.(p, b, mode),
			)
			try {
				await run(h, p, b, mode)
				if (mode === 'record') count = h.requests.length
				else expect(h.requests).toHaveLength(count)
			} finally {
				await h.shutdown()
				p.close()
				b.close()
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}
export const noChapterModel = [
	{ stepId: 'chapter_write', role: 'writer', enabled: false, gate: 'auto' },
	{ stepId: 'chapter_review', role: 'reviewer', enabled: false, gate: 'auto' },
	{ stepId: 'chapter_direct', role: 'director', enabled: false, gate: 'auto' },
	{ stepId: 'chapter_paint', role: 'painter', enabled: false, gate: 'auto' },
] as const
