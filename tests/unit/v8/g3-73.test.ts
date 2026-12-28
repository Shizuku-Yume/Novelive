import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import {
	AgentRuntimeError,
	classifyRuntimeError,
	imageFailureInfo,
	persistUiCard,
	presentCrewToolCall,
} from '../../../packages/creator/src/agent-runtime'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import { createCrewToolContextFactory } from '../../../packages/creator/src/app/host/crew-bridge'
import { createConfigStore } from '../../../packages/creator/src/config'
import type {
	Command,
	CommandInput,
	CommandOutput,
} from '../../../packages/creator/src/contract'
import type { WorkflowStepDto } from '../../../packages/creator/src/contract/workflow'
import { createArtPaintTool } from '../../../packages/creator/src/crew/tools/art/paint'
import { adoptFormalAssetCandidate } from '../../../packages/creator/src/domain/assets'
import { initialOutfits } from '../../../packages/creator/src/domain/gates/visual'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	noChapterModel,
	prepareVisualResult,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	chapterId,
	paint,
	pending,
	start,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import { bo } from '../../fixtures/v8-w2/outfits'

const text = { providerId: 'local', modelId: 'text' }
const image = { providerId: 'local', modelId: 'image' }
const connections: CommandInput<'config.update'> = {
	providers: [
		{
			id: 'local',
			name: '离线接口',
			baseUrl: 'https://offline.invalid/v1',
			apiKey: 'local-fixture',
			format: 'openai-completions',
			compat: 'openai',
			models: [
				{
					id: 'text',
					kind: 'text',
					name: 'offline-text',
					vision: true,
					contextWindow: 128000,
				},
				{ id: 'image', kind: 'image', name: 'offline-image' },
			],
		},
	],
	assignments: { fast: text, main: text, writing: text, visual: text },
}

it('73 · 开工和恢复都消费同一预检：图片、必需工具、章节覆盖；失败不改变队列或停止意图', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-g3-73-'))
	const runtime = createCreatorRuntime({
		dataDir: join(root, 'app'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		runtime.registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	try {
		const sourcePath = join(root, '庭院.txt')
		await writeFile(
			sourcePath,
			'第一章 雨夜\n\n灯下，雨声渐远。\n\n第二章 石桥\n\n风吹过庭院。',
		)
		const book = await call('import.file', {
			sourcePath,
			title: '庭院',
			folder: root,
			encoding: 'utf-8',
		})
		if (book.status !== 'ready') throw new Error(JSON.stringify(book))
		const { workId } = book
		const input = { workId }
		const queue = () => call('crew.queue', {})
		const kickoff = () => call('crew.start', { workId, autoStart: false })
		await call('config.update', connections)
		const empty = await queue()
		const initial = await call('config.preflight', input)
		expect(initial.ok).toBe(false)
		expect(initial.problems?.[0]).toMatchObject({
			role: 'image',
			settingRoute: 'settings/models/image',
			actions: ['open_connection'],
		})
		await expect(kickoff()).rejects.toMatchObject({
			code: 'invalid_config',
			message: expect.stringContaining('设置'),
			preflight: initial.problems?.[0],
		})
		await expect(call('crew.resume', input)).rejects.toMatchObject({
			code: 'invalid_config',
			preflight: initial.problems?.[0],
		})
		expect(await queue()).toEqual(empty)
		await call('config.update', {
			assignments: { ...connections.assignments, image },
		})
		const reviewer = await call('crew.roleSettings.get', {
			workId,
			role: 'reviewer',
		})
		await call('crew.roleSettings.save', {
			workId,
			role: 'reviewer',
			revision: reviewer.revision,
			patch: { toolPermissions: { review_submit: false } },
		})
		const blocked = await call('config.preflight', input)
		expect(blocked.problems).toEqual([
			{
				stepId: 'chapter_review',
				role: 'reviewer',
				capability: 'review_submit',
				code: 'tool_disabled',
				actions: ['enable_tool'],
				settingRoute: 'settings/crew/reviewer',
			},
		])
		await expect(kickoff()).rejects.toMatchObject({
			code: 'invalid_config',
			message: expect.stringContaining('设置'),
			preflight: blocked.problems?.[0],
		})
		expect(await queue()).toEqual(empty)
		const review = {
			stepId: 'chapter_review',
			role: 'reviewer',
			gate: 'auto',
		} as const
		await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [{ ...review, enabled: false }],
		})
		expect((await call('config.preflight', input)).ok).toBe(true)
		expect((await kickoff()).queued).toBe(true)
		await call('crew.stop', input)
		const paused = await queue()
		expect(paused.entries[0]).toMatchObject({
			manualStop: true,
			eligible: false,
		})
		const [a, b] = (await call('crew.chapters', input)).rows
		await call('workflow.update', {
			workId,
			scopeKind: 'chapter',
			scopeId: a.chapterId,
			steps: [{ ...review, enabled: true }],
		})
		const scoped = await call('config.preflight', {
			workId,
			chapterId: a.chapterId,
		})
		expect(scoped.problems).toEqual(blocked.problems)
		expect(
			(await call('config.preflight', { workId, chapterId: b.chapterId })).ok,
		).toBe(true)
		expect((await call('config.preflight', input)).problems).toEqual(
			blocked.problems,
		)
		for (const op of [
			kickoff,
			() => call('crew.resume', { workId, chapterId: a.chapterId }),
			() => call('crew.resume', { workId, chapterId: b.chapterId }),
			() => call('crew.resume', input),
			() => call('crew.prioritize', { workId, preemptActive: true }),
			() => call('workflow.chapter.retry', { workId, chapterId: a.chapterId }),
		]) {
			await expect(op()).rejects.toMatchObject({
				code: 'invalid_config',
				preflight: blocked.problems?.[0],
			})
			expect(await queue()).toEqual(paused)
		}
		expect((await call('crew.chapters', input)).rows[0].revision).toBe(
			a.revision,
		)
		await expect(
			call('crew.resume', { workId, chapterId: 'missing-chapter' }),
		).rejects.toMatchObject({
			message: expect.stringContaining('目标章节不属于本作'),
		})
		expect(await queue()).toEqual(paused)
		await expect(
			call('workflow.chapter.retry', { workId, chapterId: b.chapterId }),
		).resolves.toMatchObject({ chapterId: b.chapterId, queued: false })
		const [unchangedA, retriedB] = (await call('crew.chapters', input)).rows
		expect(unchangedA.revision).toBe(a.revision)
		expect(retriedB.revision).toBe(b.revision)
	} finally {
		await runtime.shutdown()
		await rm(root, { recursive: true, force: true })
	}
})

it('71 + 73 · 已采用画风且关闭章节绘图，未登记的首章造型仍需图片模型', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-g3-integration-'))
	const runtime = createCreatorRuntime({
		dataDir: join(root, 'app'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		runtime.registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	try {
		const sourcePath = join(root, '庭院.txt')
		await writeFile(
			sourcePath,
			'第一章 雨夜\n\n灯下，雨声渐远。\n\n第二章 石桥\n\n风吹过庭院。',
		)
		const book = await call('import.file', {
			sourcePath,
			title: '庭院',
			folder: root,
			encoding: 'utf-8',
		})
		if (book.status !== 'ready') throw new Error(JSON.stringify(book))
		const { workId, projectDir } = book
		using p = await DomainProject.open(projectDir)
		const work = p.store.getWork(workId)
		if (!work) throw new Error('找不到已导入作品')
		const vol = work.volumeId
		const { asset, candidate } = await prepareVisualResult({
			project: p,
			workId,
			volumeId: vol,
		})
		await adoptFormalAssetCandidate(p, {
			workId,
			volumeId: vol,
			assetId: asset.assetId,
			candidateId: candidate.candidateId,
			targetRevision: asset.revision,
		})
		expect(p.store.getAsset(workId, 'main_visual')).toMatchObject({
			status: 'drawn',
			currentContent: expect.any(Object),
		})
		await call('workflow.applyPreset', { workId, preset: 'full_auto' })
		await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				...noChapterModel.filter((s) => s.stepId !== 'chapter_paint'),
				{
					stepId: 'first_chapter_visual',
					role: 'painter',
					gate: 'manual',
					enabled: true,
				},
				{
					stepId: 'chapter_paint',
					role: 'painter',
					gate: 'auto',
					enabled: false,
				},
				{
					stepId: 'chapter_inspect',
					role: 'art_supervisor',
					gate: 'auto',
					enabled: false,
				},
			],
		})
		await call('config.update', connections)
		const input = { workId }
		const queue = () => call('crew.queue', {})
		await p.write(projectFiles.character({ level: 'series' }, 'bo'), {
			formatVersion,
			entries: [
				{
					...bo,
					costumes: [{ id: 'wrap', description: '灰布', eventOnly: true }],
				},
			],
		})
		expect(initialOutfits(p, workId)).toEqual({ outfits: [], missing: [] })
		expect((await call('config.preflight', input)).ok).toBe(true)
		expect(
			(await call('crew.start', { workId, autoStart: false })).queued,
		).toBe(true)
		await call('crew.stop', input)
		const paused = await queue()
		await p.write(projectFiles.character({ level: 'series' }, 'bo'), {
			formatVersion,
			entries: [bo],
		})
		expect(initialOutfits(p, workId).missing).toMatchObject([
			{ characterId: 'bo', outfitId: 'default' },
		])
		expect(p.store.getAsset(workId, 'bo/default/neutral')).toBeFalsy()
		const report = await call('config.preflight', input)
		expect(report.ok).toBe(false)
		expect(report.problems?.[0]).toMatchObject({
			role: 'image',
			settingRoute: 'settings/models/image',
		})
		for (const op of [
			() => call('crew.start', { workId, autoStart: false }),
			() => call('crew.resume', input),
		]) {
			await expect(op()).rejects.toMatchObject({
				code: 'invalid_config',
				preflight: report.problems?.[0],
			})
			expect(await queue()).toEqual(paused)
		}
		expect(p.store.getAsset(workId, 'bo/default/neutral')).toBeFalsy()
	} finally {
		await runtime.shutdown()
		await rm(root, { recursive: true, force: true })
	}
})

const check = (stepId: string, requirement: string): WorkflowStepDto => ({
	stepId,
	kind: 'custom_check',
	role: 'reviewer',
	enabled: true,
	gate: 'auto',
	maxRetries: 0,
	requirement,
})
const first = check('check-context', '核对庭院上下文')
const second = check('check-rhythm', '核对句尾节奏')
it('73 · 两个同职务检查按有效计划逐个显示，真实交付和重启后两张看板一致', () =>
	replayScenario(
		async (h, p) => {
			await prepareVisualResult({ project: p, workId, volumeId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					{ stepId: 'outline', role: 'archivist', gate: 'auto', enabled: true },
					{
						stepId: 'first_chapter_visual',
						role: 'painter',
						gate: 'auto',
						enabled: true,
					},
					{
						stepId: 'ch1_playtest',
						role: 'producer',
						gate: 'auto',
						enabled: true,
					},
					...noChapterModel,
					{
						stepId: 'chapter_inspect',
						role: 'art_supervisor',
						gate: 'auto',
						enabled: false,
					},
				],
			})
			const plan = await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				steps: [noChapterModel[0], first, second, noChapterModel[1]],
			})
			async function view(status: 'pending' | 'completed') {
				const [a, b] = (await h.call('crew.chapters', { workId })).rows
				const chain = await h.call('workflow.chapter.chain', {
					workId,
					chapterId,
				})
				expect(a.steps).toEqual(chain.steps)
				expect(a.steps.map((s) => s.stepId)).toEqual([
					...plan.steps
						.filter(
							(s) =>
								s.stepId.startsWith('chapter_') || s.kind === 'custom_check',
						)
						.map((s) => s.stepId),
					'chapter_publish',
					'ch1_playtest',
				])
				expect(b.steps.map((s) => s.stepId)).not.toContain(first.stepId)
				expect(b.steps.map((s) => s.stepId)).not.toContain(second.stepId)
				expect(b.steps.map((s) => s.stepId)).not.toContain('ch1_playtest')
				expect(a.steps.find((s) => s.stepId === 'chapter_review')?.status).toBe(
					'disabled',
				)
				for (const step of [first, second]) {
					const row = a.steps.find((s) => s.stepId === step.stepId)
					expect(row).toMatchObject({
						status,
						role: 'reviewer',
						action: step.requirement,
					})
					if (status === 'completed')
						expect(row).toMatchObject({
							executionId: expect.any(String),
							sessionId: expect.any(String),
							lastResult: `${step.requirement}通过`,
						})
				}
			}
			await view('pending')
			expect((await start(h)).entries[0].state).toBe('done')
			expect(h.requests.filter((s) => s.includes('只读检查'))).toHaveLength(2)
			await view('completed')
			await h.restart()
			await view('completed')
			// 同一实例改了要求，旧回执不能证明新要求已通过，另一项仍有效。
			const changed = check(first.stepId, '核对相邻章节的上下文')
			await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				steps: [noChapterModel[0], changed, second, noChapterModel[1]],
			})
			const { steps } = await h.call('workflow.chapter.chain', {
				workId,
				chapterId,
			})
			expect((await h.call('crew.chapters', { workId })).rows[0].steps).toEqual(
				steps,
			)
			expect(steps.find((s) => s.stepId === first.stepId)).toEqual({
				stepId: first.stepId,
				role: 'reviewer',
				status: 'pending',
				action: changed.requirement,
			})
			expect(steps.find((s) => s.stepId === second.stepId)).toMatchObject({
				status: 'completed',
				lastResult: `${second.requirement}通过`,
			})
		},
		() => ({
			offlineTurn(_n, body) {
				const prompt = JSON.stringify(JSON.parse(body).messages.at(-1).content)
				if (prompt.includes('只读检查'))
					return textSse({
						verdict: 'pass',
						summary: `${
							prompt.includes('只读检查：核对句尾')
								? second.requirement
								: first.requirement
						}通过`,
					})
			},
		}),
	))

it('真实 HTTP 拒绝到失败卡：数字码、带点码和鉴权码重开仍在，凭据、地址和非结构化原文不落库', async () => {
	const cases = [
		[401, 'invalid_api_key', 'Basic dXNlcjpwYXNz'],
		[404, 'model_not_found', 'private-sample'],
		[400, 'content_filter', 'https://private.invalid/v1'],
		[400, 'InvalidParameter.UnsupportedParameter', 'relay:8443'],
		[400, 402, 'Basic dXNlcjpwYXNz'],
		[400, 'PRIVATE.INVALID', 'relay:8443', 'Api.Example.Com'],
		[400, undefined, 'unstructured private-sample'],
	] as const
	const expected = cases.map(([, code]) => {
		if (code === undefined) return undefined
		if (code === 'PRIVATE.INVALID') return { providerMessage: 'Rejected.' }
		return { providerCode: String(code), providerMessage: 'Rejected.' }
	})
	let requests = 0
	const server = createServer((req, res) => {
		req.resume()
		const [status, code, tail, type] = cases[requests++]
		if (code === undefined) {
			res.writeHead(status).end(tail)
			return
		}
		res.writeHead(status, { 'content-type': 'application/json' }).end(
			JSON.stringify({
				error: {
					code,
					type,
					message: `Rejected. ${tail}`,
					request: { prompt: 'private-request' },
				},
			}),
		)
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const address = server.address()
		if (!address || typeof address === 'string')
			throw new Error('离线服务没有分配端口')
		await replayScenario(async (h, project, _, mode) => {
			const { session } = await h.call('session.create', {
				workId,
				role: 'painter',
			})
			const config = createConfigStore(project.root, createTestCipher(), true)
			await config.update({
				models: {
					image: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						apiKey: 'private-sample',
						model: 'gpt-image-2',
					},
				},
			})
			const context = {
				project,
				workId,
				volumeId,
				role: 'painter' as const,
				sessionId: session.sessionId,
			}
			for (const [index, [status]] of cases.entries()) {
				const assetId = `cg-shore-${index}`
				pending(project, assetId)
				const factory = createCrewToolContextFactory({
					config,
					strictReplayOptions: () => ({
						mode,
						directory: join(project.root, '..', '..', assetId),
					}),
				})
				const { imageEngine } = await factory(context)
				const tool = createArtPaintTool({ ...context, imageEngine })
				const args = {
					assetId,
					kind: 'cg' as const,
					subject: '河岸',
					pose: '远景',
					mood: '静谧',
				}
				const result = await tool.execute('draw', args)
				const card = presentCrewToolCall(tool, args, result, {
					toolName: 'art_paint',
					toolCallId: 'draw',
					status: 'error',
				})
				expect(card.error?.statusCode, card.summary).toBe(status)
				expect(card.summary).not.toContain('Rejected.')
				expect(card.error?.diagnostic).toEqual(expected[index])
				persistUiCard(project, session.sessionId, card, { actor: 'tool' })
			}
			const saved = project.store.listSessionEntries(session.sessionId)
			expect(JSON.stringify(saved)).not.toMatch(
				/private-sample|private-request|private\.invalid|api\.example\.com|unstructured|Basic|dXNlcjpwYXNz|relay:8443|127\.0\.0\.1/i,
			)
			await h.restart()
			const { entries } = await h.call('session.get', {
				workId,
				sessionId: session.sessionId,
			})
			const failures = entries.flatMap((entry) =>
				entry.card?.error ? [entry.card.error] : [],
			)
			expect(failures.map((failure) => failure.diagnostic)).toEqual(expected)
		})
		expect(requests).toBe(cases.length)
	} finally {
		server.closeAllConnections()
		await server[Symbol.asyncDispose]()
	}
})

function refusal(details: Record<string, string | number>) {
	return new AgentRuntimeError({
		code: 'rate_limited',
		title: '图片服务未受理绘制',
		message: '图片服务限流。原话：不应出现在概要里。',
		suggestion: '稍后再试。',
		actions: [],
		retryable: false,
		statusCode: 429,
		details,
	})
}

it('图片失败卡只保留脱敏的服务原文，重开后仍能查看，不带请求或内部详情', async () => {
	const assetId = 'cg-river'
	await replayScenario(
		async (h, project) => {
			pending(project, assetId)
			const { session } = await h.call('session.create', {
				workId,
				role: 'painter',
			})
			const target = { workId, sessionId: session.sessionId }
			await h.call('session.send', { ...target, text: '画一张河面。' })
			await h.settled()
			const saved = project.store.listSessionEntries(session.sessionId)
			expect(JSON.stringify(saved)).not.toMatch(
				/private-sample|不应出现在概要里|private\.invalid/,
			)
			await h.restart()
			const { entries } = await h.call('session.get', target)
			const card = entries.find(
				(entry) => entry.card?.kind === 'asset_preview' && entry.card.error,
			)?.card
			expect(card?.summary).toBe('图片服务限流。')
			expect(card?.error?.statusCode).toBe(429)
			expect(card?.error?.diagnostic).toEqual({
				providerCode: 'rate_limit_exceeded',
				providerType: 'requests',
				providerMessage: 'Too many requests. Retry in 30s.',
			})
		},
		() => ({
			offlineTurn: (n) =>
				n === 1 ? paint(assetId) : textSse('已经停止绘制。'),
			imageEngine: {
				async renderImage(req) {
					req.onRefusal?.()
					throw refusal({
						providerCode: 'rate_limit_exceeded',
						providerType: 'requests',
						providerMessage:
							'Too many requests. Retry in 30s. Authorization: Bearer private-sample',
						url: 'https://private.invalid/v1',
						request: '{"prompt":"private-sample"}',
					})
				},
			},
		}),
	)
})

it('无结构化原文不猜测，凭据、地址与请求不得混入任一字段', () => {
	expect(imageFailureInfo({})).toBeUndefined()
	expect(
		imageFailureInfo(refusal({ message: 'private-sample' }).structured),
	).toEqual({
		statusCode: 429,
	})
	for (const tail of [
		'Bearer private-sample',
		'Basic dXNlcjpwYXNz',
		'relay:8443',
		'sk-private-sample',
		'api_key=private-sample',
		'https://private.invalid/v1',
		'private.invalid/v1',
		'127.0.0.1:8800/v1',
		'prompt: private-sample',
		'请求体：private-sample',
		'{"prompt":"private-sample"}',
	]) {
		expect(
			imageFailureInfo(
				refusal({
					providerCode: 'sk-private-sample',
					providerType: 'private.invalid',
					providerMessage: `Quota exhausted. ${tail}`,
				}).structured,
			),
		).toEqual({
			statusCode: 429,
			diagnostic: { providerMessage: 'Quota exhausted.' },
		})
	}
	expect(
		imageFailureInfo(
			refusal({ providerCode: 402, providerType: 'insufficient_quota' })
				.structured,
		)?.diagnostic,
	).toEqual({
		providerCode: '402',
		providerType: 'insufficient_quota',
	})
})

it('73 · 429 限流、503 服务故障和断网不可混为一类，额度不足优先，不输出供应商原文', () => {
	expect(
		classifyRuntimeError({ status: 429, error: { code: 'insufficient_quota' } })
			.code,
	).toBe('insufficient_balance')
	expect(classifyRuntimeError(new Error('HTTP 429'))).toMatchObject({
		code: 'rate_limited',
		actions: ['retry', 'open_settings'],
	})
	expect(classifyRuntimeError({ response: { status: 503 } })).toMatchObject({
		code: 'service_unavailable',
		actions: ['switch_model', 'retry'],
	})
	expect(
		classifyRuntimeError(
			new Error('fetch failed', { cause: { code: 'ECONNRESET' } }),
		),
	).toMatchObject({ code: 'network_error', actions: ['retry'] })
	// 中转还在、模型背后没有账号：说清楚要换模型，不混成普通的服务抖动。
	for (const message of [
		'auth_unavailable: no auth available (providers=codex)',
		'当前分组 default 下对于模型 x 无可用渠道',
		'The gateway found no eligible account for this request.',
	]) {
		const info = classifyRuntimeError({ status: 503, message })
		expect(info).toMatchObject({
			code: 'service_unavailable',
			title: '所选模型现在用不了',
			actions: ['switch_model', 'retry'],
		})
		expect(info.message).not.toContain('codex')
	}
	// 中转站自己断开时也说 canceled，不能当成用户取消而放弃重试。
	expect(
		classifyRuntimeError({ status: 502, errorMessage: 'context canceled' }),
	).toMatchObject({ code: 'service_unavailable', statusCode: 502 })
	expect(
		classifyRuntimeError(new Error('stream aborted'), false, false).code,
	).toBe('network_error')
	expect(classifyRuntimeError(new Error('aborted')).code).toBe('aborted')
})

it('73 · 临时故障只在本次回复内重试，耗尽后卡片指向原执行，401 等用户处理', () =>
	replayScenario(
		async (h, p) => {
			const failed = async (
				role: 'reviewer' | 'writer' | 'director',
				code: string,
				actions: string[],
			) => {
				const {
					session: { sessionId },
				} = await h.call('session.open', {
					workId,
					role,
					anchorKind: 'chapter',
					anchorId: chapterId,
				})
				await h.call('session.subscribe', { workId, sessionId })
				const { entry } = await h.call('session.send', {
					workId,
					sessionId,
					text: `${role} 的意见`,
				})
				await h.settled()
				const { entries, session } = await h.call('session.get', {
					workId,
					sessionId,
				})
				const error = entries.find((e) => e.card?.error)
				const request = p.database
					.prepare('SELECT request_key FROM model_request WHERE execution_id=?')
					.get(entry.executionId ?? '')
				expect(request?.request_key).toEqual(expect.any(String))
				expect(JSON.stringify(error?.card)).not.toContain(
					String(request?.request_key),
				)
				const execution = {
					workId,
					sessionId,
					executionId: entry.executionId,
					taskId: entry.entryId,
					resultUnknown: false,
				}
				expect(error, JSON.stringify(entries)).toMatchObject({
					executionId: entry.executionId,
					sessionId,
					card: {
						error: {
							code,
							actions,
							execution,
							retryable: code !== 'auth_failed',
							diagnostic: { attempts: code === 'auth_failed' ? 1 : 3 },
						},
					},
				})
				await expect
					.poll(() => h.events)
					.toContainEqual({
						type: 'session.delta',
						payload: expect.objectContaining({
							sessionId,
							executionId: entry.executionId,
							cards: expect.arrayContaining([
								expect.objectContaining({
									error: expect.objectContaining({ code, actions, execution }),
								}),
							]),
						}),
					})
				expect(session.executionId).toBe(entry.executionId)
				expect(error?.card?.actions?.map((a) => a.actionType)).toEqual(actions)
				for (const action of error?.card?.actions ?? [])
					expect(action.payload).toMatchObject({
						workId,
						sessionId,
						executionId: entry.executionId,
					})
				return {
					workId,
					sessionId,
					tailEntryId: entry.entryId,
					interruptedExecutionId: entry.executionId,
				}
			}
			const selected = await failed('writer', 'auth_failed', [
				'open_settings',
				'switch_model',
				'retry',
			])
			await failed('reviewer', 'service_unavailable', ['retry', 'switch_model'])
			await failed('director', 'rate_limited', ['retry', 'switch_model'])
			expect(h.requests).toHaveLength(7)
			const resume = await h.call('session.retry', selected)
			await h.settled()
			expect(resume.resumesExecutionId).toBe(selected.interruptedExecutionId)
			expect(h.requests).toHaveLength(8)
			expect(h.requests[7]).toContain('writer 的意见')
			expect(h.requests[7]).not.toContain('reviewer 的意见')
			expect(h.requests[7]).not.toContain('director 的意见')
			const history = () =>
				p.database
					.prepare('SELECT request_key,state FROM model_request ORDER BY rowid')
					.all()
			const actual = history()
			expect(actual.map((x) => x.state)).toEqual([
				'rejected',
				'unknown',
				'unknown',
				'unknown',
				'rejected',
				'rejected',
				'rejected',
				'delivered',
			])
			expect(new Set(actual.map((x) => x.request_key))).toHaveLength(8)
			await h.restart()
			expect(history()).toEqual(actual)
			expect(h.requests).toHaveLength(8)
			const after = await h.call('session.get', {
				sessionId: selected.sessionId,
				workId,
			})
			expect(
				after.entries.find((e) => e.card?.error)?.card?.error?.execution
					?.executionId,
			).toBe(selected.interruptedExecutionId)
			expect(after.session.executionId).not.toBe(
				selected.interruptedExecutionId,
			)
		},
		() => ({ statuses: [401, 503, 503, 503, 429, 429, 429, 200] }),
	))
