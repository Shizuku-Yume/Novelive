import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { registerFauxProvider } from '@earendil-works/pi-ai/compat'
import {
	type FauxResponseFactory,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { defaultWorkSettings } from '@novelive/format/model'
import type { CompiledScene } from '@novelive/format/script'
import { compileScript, formatScene } from '@novelive/format/script'
import { describe, expect, it } from 'vitest'
import { createRunExecution } from '../../packages/creator/src/agent'
import type { TextConnection } from '../../packages/creator/src/models/text'
import {
	applyRevisionEdits,
	maxVerifyRounds,
	type ReviewInput,
	type ReviewOptions,
	reviewChapter,
} from '../../packages/creator/src/pipeline/writing/review'
import { openProjectDatabase } from '../../packages/creator/src/project/database'
import { kernelRequest, kernelSse } from '../fixtures/kernel-sse'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const paragraphs = [
	{
		id: 'p0001',
		text: '春はあけぼの。やうやう白くなりゆく山ぎは、すこしあかりて。',
	},
	{
		id: 'p0002',
		text: '紫だちたる雲のほそくたなびきたる。',
	},
]

const chapter: ReviewInput = {
	chapterId: 'ch01',
	language: '中文',
	paragraphs,
	settings: {
		...defaultWorkSettings(),
		fidelityReview: true,
		styleReview: true,
	},
}

function sceneNvs(body: readonly string[]): string {
	return ['scene 春の冒頭', 'source p0001-p0002', '', ...body].join('\n')
}

function compile(input: string) {
	return compileScript(input, {
		paragraphIds: paragraphs.map(({ id }) => id),
		assets: [],
		speakers: ['narrator'],
	})
}

/** Compile one scene's body, return the CompiledScene-bearing draft object. */
function draftOf(body: readonly string[]) {
	const compiled = compile(sceneNvs(body))
	if (!compiled.ok) throw new Error('fixture scene does not compile')
	return { scenes: compiled.scenes }
}

/** The first text line id of a one-scene fixture compile. */
function firstLineId(draft: { scenes: CompiledScene[] }): string {
	const scene = draft.scenes[0].scene as {
		lines: { type: string; id?: string }[]
	}
	const line = scene.lines.find((entry) => entry.type !== 'action' && entry.id)
	if (!line?.id) throw new Error('fixture scene has no line ids')
	return line.id
}

function connection(api: string): TextConnection {
	// The faux provider's api string satisfies the wire-format slot at runtime;
	// the connection type only admits real wire formats, so tests document the
	// deviation at the cast.
	return {
		baseUrl: 'http://faux.invalid/v1',
		apiKey: 'faux',
		model: 'faux-model',
		format: api,
		compat: 'auto',
		contextWindow: 131072,
	} as unknown as TextConnection
}

function options(api: string): ReviewOptions {
	return {
		writer: connection(api),
		reviewer: connection(api),
		script: { assets: [], speakers: ['narrator'] },
	}
}

// ---------------------------------------------------------------------------
// Context-aware scripted responses: the review lanes fire concurrently, so a
// positional queue would be fragile. These helpers answer by inspecting the
// transcript: whichever finish tool the kernel constrains, the factory serves.
// ---------------------------------------------------------------------------

type ToolName =
	| 'submit_review'
	| 'submit_style_review'
	| 'submit_revision'
	| 'verify_fixes'

function constrainedTool(context: {
	messages: readonly unknown[]
}): ToolName | undefined {
	// Tool declarations ride the transcript's system messages, not a top-level
	// field. getCurrentTools replays them into the active set.
	const tools = getCurrentTools(context.messages as never)
	const names = new Set(tools.map((tool) => tool.name))
	for (const name of [
		'submit_review',
		'submit_style_review',
		'submit_revision',
		'verify_fixes',
	] as const)
		if (names.has(name)) return name
	return undefined
}

function answer(tool: ToolName, args: Record<string, unknown>) {
	return fauxAssistantMessage(fauxToolCall(tool, args as never), {
		stopReason: 'toolUse',
	})
}

/**
 * Script responses by finish-tool identity. `handlers` maps the finish tool
 * the model is about to be asked to call to the payload it submits. A missing
 * handler produces an empty/default submission so unexpected extra rounds
 * degrade gracefully instead of erroring the run.
 */
function scripted(
	handlers: Partial<Record<ToolName, (() => unknown) | unknown>>,
): FauxResponseFactory {
	return (context) => {
		const tool = constrainedTool(context)
		if (!tool) return fauxAssistantMessage('(no tool available)')
		const handler = handlers[tool]
		const payload = typeof handler === 'function' ? handler() : handler
		if (payload === undefined) {
			const empty =
				tool === 'submit_revision'
					? { edits: [] }
					: tool === 'verify_fixes'
						? { results: [] }
						: { issues: [] }
			return answer(tool, empty)
		}
		return answer(tool, payload)
	}
}

// One scripted step answers exactly one provider request. Repeat each script
// enough times to cover every round the kernel may take: review lanes each run
// up to 8 turns, and fix/verify pairs iterate per round. 64 copies keeps the
// order context-correct (each copy inspects the live transcript) while never
// running dry.
function repeating(step: FauxResponseStep, copies = 64): FauxResponseStep[] {
	return Array.from({ length: copies }, () => step)
}

const clean = scripted({})

function fidelityIssue(overrides: Record<string, unknown> = {}) {
	return {
		category: 'omission',
		severity: 'blocker',
		sourceRef: { paragraphId: 'p0001', quote: 'やうやう白くなりゆく山ぎは' },
		scriptRef: { lineIds: [] },
		problem: '源段落的山边泛白描写在改编中缺失',
		suggestedFix: '补一行叙述',
		...overrides,
	}
}

// ---------------------------------------------------------------------------
// applyRevisionEdits
// ---------------------------------------------------------------------------

describe('applyRevisionEdits', () => {
	const scene = [
		'scene 标题',
		'source p0001-p0002',
		'',
		'@bg school/ryoute',
		'narrator: 第一行 #aaaa',
		': 第二行 #bbbb',
		'narrator: 第三行 #cccc',
	].join('\n')

	it('replaces a line by id, dropping the old id', () => {
		const out = applyRevisionEdits(scene, [
			{
				op: 'replace',
				lineId: 'bbbb',
				nvs: ': 改后的第二行',
				issueIds: ['rv01'],
			},
		])
		expect(out).toContain(': 改后的第二行')
		expect(out).not.toContain('第二行 #bbbb')
		expect(out).toContain('第一行 #aaaa')
		expect(out.startsWith('scene 标题\nsource p0001-p0002')).toBe(true)
	})

	it('inserts after the anchor without consuming it', () => {
		const out = applyRevisionEdits(scene, [
			{
				op: 'insertAfter',
				lineId: 'aaaa',
				nvs: ': 插入的行',
				issueIds: ['rv02'],
			},
		])
		const lines = out.split('\n')
		const anchor = lines.indexOf('narrator: 第一行 #aaaa')
		expect(lines[anchor + 1]).toBe(': 插入的行')
	})

	it('deletes the anchored line', () => {
		const out = applyRevisionEdits(scene, [
			{ op: 'delete', lineId: 'cccc', issueIds: ['rv03'] },
		])
		expect(out).not.toContain('第三行')
		expect(out).toContain('第一行 #aaaa')
	})

	it('applies multiple edits in one batch without position drift', () => {
		const out = applyRevisionEdits(scene, [
			{ op: 'delete', lineId: 'aaaa', issueIds: ['rv01'] },
			{
				op: 'replace',
				lineId: 'cccc',
				nvs: ': 替换尾行',
				issueIds: ['rv01'],
			},
		])
		expect(out).not.toContain('第一行')
		expect(out).toContain(': 替换尾行')
		expect(out).toContain(': 第二行 #bbbb')
	})

	it('ignores edits anchored on unknown ids', () => {
		const out = applyRevisionEdits(scene, [
			{ op: 'delete', lineId: 'ffff', issueIds: ['rv09'] },
		])
		expect(out).toContain('第一行 #aaaa')
		expect(out).toContain('第三行 #cccc')
	})
})

/**
 * The shared one-scene draft most tests review. Compile once per test so the
 * scripted revision anchors on the line ids the review loop actually sees —
 * `assignScriptIds` allocates random ids, so recompiling the same source text
 * yields different anchors every time.
 */
function standardDraft() {
	return draftOf(['narrator: x', ': y'])
}

function startSceneReview(
	sceneCount: number,
	concurrency: number,
	latencyMs: number,
	respond?: (
		tool: ToolName,
		index: number,
		signal: AbortSignal,
	) => Promise<Response | undefined>,
	reviewOptions?: Pick<ReviewOptions, 'db' | 'workId' | 'execution' | 'signal'>,
) {
	const scenes = Array.from({ length: sceneCount }, (_, index) => ({
		id: (index + 1).toString(16).padStart(8, '0'),
		title: `Parallel fixture ${index}`,
		paragraphId: `p${String(index + 1).padStart(4, '0')}`,
		issueId: `rv${String(index + 1).padStart(2, '0')}`,
	}))
	const source = scenes.map(({ paragraphId }) => ({
		id: paragraphId,
		text: 'Keep this',
	}))
	const script = { assets: [], speakers: ['narrator'] }
	const draft = compileScript(
		scenes
			.map(
				({ title, paragraphId }) =>
					`scene ${title}\nsource ${paragraphId}-${paragraphId}\n\nnarrator: Keep this #aabb\n: Delete this #ccdd`,
			)
			.join('\n\n'),
		{
			...script,
			paragraphIds: source.map(({ id }) => id),
			sceneIds: scenes.map(({ id }) => id),
		},
	)
	if (!draft.ok) throw new Error('parallel scene fixtures do not compile')

	const connection: TextConnection = {
		baseUrl: 'http://faux.invalid/v1',
		apiKey: 'faux',
		model: 'faux-model',
		format: 'openai-completions',
		compat: 'auto',
		contextWindow: 131072,
	}
	const active = { submit_style_review: 0, submit_revision: 0, verify_fixes: 0 }
	const peaks = { ...active, total: 0 }
	const startedAt = performance.now()
	const outcome = reviewChapter(
		{
			...chapter,
			paragraphs: source,
			settings: {
				...defaultWorkSettings(),
				fidelityReview: false,
				styleReview: true,
			},
		},
		draft,
		{
			writer: connection,
			reviewer: connection,
			script,
			concurrency,
			...reviewOptions,
			fetch: async (input, init) => {
				const { tools, text } = kernelRequest(JSON.parse(String(init?.body)))
				const tool = tools[0]
				const index = Number(/scene Parallel fixture (\d+)/.exec(text)?.[1])
				const scene = scenes[index]
				if (
					!scene ||
					(tool !== 'submit_style_review' &&
						tool !== 'submit_revision' &&
						tool !== 'verify_fixes')
				)
					throw new Error('unexpected parallel-review request')
				const response = await respond?.(
					tool,
					index,
					new Request(input, init).signal,
				)
				if (response) return response
				peaks[tool] = Math.max(peaks[tool], ++active[tool])
				peaks.total = Math.max(
					peaks.total,
					active.submit_style_review +
						active.submit_revision +
						active.verify_fixes,
				)
				try {
					await delay(latencyMs + (index % 2 === 0 ? 5 : 0))
					if (tool === 'submit_style_review')
						return kernelSse(tool, {
							issues: [
								{
									severity: 'major',
									scriptRef: { lineIds: ['ccdd'] },
									problem: `Redundant line in ${scene.title}`,
								},
							],
						})
					if (tool === 'submit_revision')
						return kernelSse(tool, {
							edits: [
								{ op: 'delete', lineId: 'ccdd', issueIds: [scene.issueId] },
							],
						})
					return kernelSse(tool, {
						results: [{ issueId: scene.issueId, status: 'fixed' }],
					})
				} finally {
					active[tool]--
				}
			},
		},
	)
	return { outcome, peaks, scenes, draft, startedAt }
}

async function measureSceneReview(
	sceneCount: number,
	concurrency: number,
	latencyMs: number,
) {
	const run = startSceneReview(sceneCount, concurrency, latencyMs)
	const outcome = await run.outcome
	const elapsedMs = performance.now() - run.startedAt
	const { scenes, draft, peaks } = run
	expect(outcome.scenes.map(({ scene }) => [scene.id, scene.title])).toEqual(
		scenes.map(({ id, title }) => [id, title]),
	)
	expect(outcome.issues.map(({ id, sceneId }) => [id, sceneId])).toEqual(
		scenes.map(({ id, issueId }) => [issueId, id]),
	)
	expect(outcome.scenes.map(({ scene }) => formatScene(scene))).toEqual(
		draft.scenes.map(({ scene }) =>
			formatScene({ ...scene, lines: scene.lines.slice(0, 1) }),
		),
	)
	expect(outcome).toMatchObject({
		needsAttention: false,
		revised: true,
		remainingBlockers: [],
		policyBlocked: [],
	})
	return { outcome, elapsedMs, peaks }
}

// ---------------------------------------------------------------------------
// reviewChapter orchestration
// ---------------------------------------------------------------------------

describe('reviewChapter', () => {
	it('cancels and drains first-pass sibling lanes before surfacing a fatal error', async () => {
		using db = openProjectDatabase(':memory:', true)
		const [compiled] = standardDraft().scenes
		const scenes = ['Failing', 'Concurrent', 'Queued'].map((title) => ({
			...compiled,
			scene: { ...compiled.scene, id: title, title },
		}))
		const parent = new AbortController()
		const sameScene = Promise.withResolvers<AbortSignal>()
		const otherScene = Promise.withResolvers<AbortSignal>()
		const releaseSiblings = Promise.withResolvers<void>()
		const calls: string[] = []
		const status = (lane: string, scene: string) =>
			db
				.prepare('SELECT status FROM agent_run WHERE scope_key = ?')
				.get(`review:${lane}:${chapter.chapterId}:${scene}`)?.status
		const outcome = reviewChapter(
			chapter,
			{ scenes },
			{
				...options('openai-completions'),
				db,
				workId: 'review-fixture',
				signal: parent.signal,
				concurrency: 2,
				fetch: async (input, init) => {
					const request = new Request(input, init)
					const { text, tools } = kernelRequest(await request.json())
					const scene = /scene (Failing|Concurrent|Queued)/.exec(text)?.[1]
					const tool = tools.includes('submit_review')
						? 'submit_review'
						: tools[0]
					calls.push(`${tool}:${scene}`)
					if (scene === 'Failing' && tool === 'submit_style_review') {
						await Promise.all([sameScene.promise, otherScene.promise])
						await expect.poll(() => status('fidelity', 'Concurrent')).toBe('ok')
						return Response.json(
							{ error: { message: 'invalid API key' } },
							{ status: 401 },
						)
					}
					const sibling =
						scene === 'Failing'
							? sameScene
							: scene === 'Concurrent' && tool === 'submit_style_review'
								? otherScene
								: undefined
					if (sibling) {
						sibling.resolve(request.signal)
						await releaseSiblings.promise
						request.signal.throwIfAborted()
					}
					return kernelSse(tool, { issues: [] })
				},
			},
		).catch((error: unknown) => ({
			error,
			siblingsAtFailure: [
				status('fidelity', 'Failing'),
				status('style', 'Concurrent'),
			],
		}))

		let aborted: boolean[]
		try {
			await expect.poll(() => status('style', 'Failing')).toBe('interrupted')
			aborted = (
				await Promise.all([sameScene.promise, otherScene.promise])
			).map((signal) => signal.aborted)
		} finally {
			releaseSiblings.resolve()
		}

		const failed = await outcome
		await expect.poll(() => status('style', 'Concurrent')).not.toBe('running')
		await expect.poll(() => status('fidelity', 'Failing')).not.toBe('running')
		expect({ aborted, failed, calls: calls.sort() }).toEqual({
			aborted: [true, true],
			failed: {
				error: expect.objectContaining({ kind: 'model_error', code: 'auth' }),
				siblingsAtFailure: ['interrupted', 'interrupted'],
			},
			calls: [
				'submit_review:Concurrent',
				'submit_review:Failing',
				'submit_style_review:Concurrent',
				'submit_style_review:Failing',
			],
		})
		expect(parent.signal.aborted).toBe(false)
		expect(status('fidelity', 'Concurrent')).toBe('ok')
	})

	it('shares the scheduler retry budget across first-pass scenes', async () => {
		const execution = createRunExecution({
			retryOwner: 'scheduler',
			maxRetries: 1,
		})
		const [compiled] = standardDraft().scenes
		const scenes = ['First', 'Second'].map((title) => ({
			...compiled,
			scene: { ...compiled.scene, id: title, title },
		}))
		const calls: string[] = []
		const reviewOptions = {
			...options('openai-completions'),
			concurrency: 1,
			execution,
			fetch: (async (_input, init) => {
				const { text } = kernelRequest(JSON.parse(String(init?.body)))
				const scene = /scene (First|Second)/.exec(text)?.[1] ?? 'unknown'
				calls.push(scene)
				if (scene === 'First' && calls.length === 2)
					return kernelSse('submit_style_review', { issues: [] })
				return Response.json(
					{ error: { message: 'temporary failure' } },
					{ status: 503, headers: { 'retry-after': '0' } },
				)
			}) satisfies typeof globalThis.fetch,
		}
		try {
			await expect(
				reviewChapter(
					{
						...chapter,
						settings: {
							...defaultWorkSettings(),
							fidelityReview: false,
							styleReview: true,
						},
					},
					{ scenes },
					reviewOptions,
				),
			).rejects.toMatchObject({ kind: 'model_error', code: 'network' })
			expect({ calls, retriesUsed: execution.retriesUsed() }).toEqual({
				calls: ['First', 'First', 'Second'],
				retriesUsed: 1,
			})
		} finally {
			execution.dispose()
		}
	})

	it('shares the scheduler retry budget across initial review, revision, and verification', async () => {
		const execution = createRunExecution({
			retryOwner: 'scheduler',
			maxRetries: 2,
		})
		const calls: ToolName[] = []
		try {
			const { outcome } = startSceneReview(
				1,
				1,
				0,
				async (tool) => {
					const firstAttempt = !calls.includes(tool)
					calls.push(tool)
					if (firstAttempt)
						return Response.json(
							{ error: { message: 'temporary failure' } },
							{ status: 503, headers: { 'retry-after': '0' } },
						)
				},
				{ execution },
			)
			const result = await outcome.catch((error: unknown) => error)
			expect({ result, calls, retriesUsed: execution.retriesUsed() }).toEqual({
				result: expect.objectContaining({
					kind: 'model_error',
					code: 'network',
				}),
				calls: [
					'submit_style_review',
					'submit_style_review',
					'submit_revision',
					'submit_revision',
					'verify_fixes',
				],
				retriesUsed: 2,
			})
		} finally {
			execution.dispose()
		}
	})

	it.each(['submit_revision', 'verify_fixes'] as const)(
		'cancels and drains in-flight %s before propagating a revision error',
		async (siblingTool) => {
			using db = openProjectDatabase(':memory:', true)
			const runRecord = db.prepare(`
			SELECT status,
				(SELECT COUNT(*) FROM agent_event WHERE run_id = agent_run.run_id AND kind = 'request') AS requests
			FROM agent_run WHERE scene_id = ? AND scope_key LIKE ?`)
			const siblingScope =
				siblingTool === 'submit_revision' ? 'review:fix:%' : 'review:verify:%'
			const siblingStarted = Promise.withResolvers<AbortSignal>()
			const releaseSibling = Promise.withResolvers<void>()
			const parent = new AbortController()
			const calls: string[] = []
			const { outcome, scenes } = startSceneReview(
				4,
				2,
				0,
				async (tool, index, signal) => {
					if (tool === 'submit_style_review') return
					calls.push(`${tool}:${index}`)
					if (tool === 'submit_revision' && index === 0) {
						await siblingStarted.promise
						return Response.json(
							{ error: { message: 'fixture revision failed' } },
							{ status: 400 },
						)
					}
					if (tool === siblingTool && index === 1) {
						siblingStarted.resolve(signal)
						await releaseSibling.promise
						signal.throwIfAborted()
					}
				},
				{ db, workId: 'review-fixture', signal: parent.signal },
			)
			const recordedAtFailure = outcome.catch((error: unknown) => ({
				error,
				sibling: runRecord.get(scenes[1].id, siblingScope),
			}))
			let aborted: boolean
			try {
				await expect
					.poll(() => runRecord.get(scenes[0].id, 'review:fix:%')?.status)
					.toBe('interrupted')
				aborted = (await siblingStarted.promise).aborted
			} finally {
				releaseSibling.resolve()
			}
			const observed = await recordedAtFailure
			expect({ aborted, ...observed }).toEqual({
				aborted: true,
				error: expect.objectContaining({
					kind: 'model_error',
					message: expect.stringContaining('fixture revision failed'),
				}),
				sibling: { status: 'interrupted', requests: 1 },
			})
			expect(calls.sort()).toEqual([
				'submit_revision:0',
				'submit_revision:1',
				...(siblingTool === 'verify_fixes' ? ['verify_fixes:1'] : []),
			])
			expect(parent.signal.aborted).toBe(false)
		},
	)

	it('revises and verifies scenes concurrently within the review lane limit', async () => {
		const { outcome: serial } = await measureSceneReview(4, 1, 20)
		const { outcome, peaks } = await measureSceneReview(4, 2, 20)
		expect(outcome).toEqual(serial)
		expect(peaks).toEqual({
			submit_style_review: 2,
			submit_revision: 2,
			verify_fixes: 2,
			total: 2,
		})
	})

	it.runIf(process.env.NL_REVIEW_BENCH === '1')(
		'benchmarks review with simulated provider latency',
		async () => {
			for (const sceneCount of [4, 8, 16]) {
				let expectedHash: string | undefined
				for (const concurrency of [2, 4]) {
					const samples: number[] = []
					for (let sample = 0; sample < 3; sample++) {
						const { outcome, elapsedMs } = await measureSceneReview(
							sceneCount,
							concurrency,
							50,
						)
						const hash = createHash('sha256')
							.update(JSON.stringify(outcome))
							.digest('hex')
						expectedHash ??= hash
						expect(hash).toBe(expectedHash)
						samples.push(elapsedMs)
					}
					const median = samples.sort((a, b) => a - b)[1]
					console.log(
						`review-bench scenes=${sceneCount} lanes=${concurrency} median_ms=${median.toFixed(1)} sha256=${expectedHash}`,
					)
				}
			}
		},
	)

	it('passes the draft through unchanged when no lane reports issues', async () => {
		const provider = registerFauxProvider({ api: 'agrt-review-clean' })
		try {
			provider.setResponses(repeating(clean))
			const outcome = await reviewChapter(
				chapter,
				draftOf(['narrator: 春はあけぼの。', ': やうやう白くなりゆく山ぎは。']),
				options('agrt-review-clean'),
			)
			expect(outcome.needsAttention).toBe(false)
			expect(outcome.revised).toBe(false)
			expect(outcome.issues).toEqual([])
			expect(outcome.remainingBlockers).toEqual([])
			expect(outcome.scenes).toHaveLength(1)
		} finally {
			provider.unregister()
		}
	})

	it('rejects fabricated quotes and keeps only verified issues', async () => {
		const fabricated = fidelityIssue({
			sourceRef: { paragraphId: 'p0001', quote: '完全捏造的文章引用' },
			problem: '捏造引用的问题',
		})
		const real = fidelityIssue({ problem: '真实存在的问题' })
		const provider = registerFauxProvider({ api: 'agrt-review-qv' })
		try {
			let anchor = ''
			let firstSubmission = true
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_review' && firstSubmission) {
						firstSubmission = false
						return answer('submit_review', { issues: [fabricated, real] })
					}
					if (tool === 'submit_review') {
						// After the rejection feedback the reviewer has nothing to add.
						return answer('submit_review', { issues: [] })
					}
					if (tool === 'submit_revision')
						return answer('submit_revision', {
							edits: [
								{
									op: 'insertAfter',
									lineId: anchor,
									nvs: ': 补充やうやう白くなりゆく山ぎは的描写',
									issueIds: ['rv01'],
								},
							],
						})
					if (tool === 'verify_fixes')
						return answer('verify_fixes', {
							results: [{ issueId: 'rv01', status: 'fixed' }],
						})
					return answer(tool ?? 'submit_style_review', { issues: [] })
				}),
			)
			const draft = standardDraft()
			anchor = firstLineId(draft)
			const outcome = await reviewChapter(
				chapter,
				draft,
				options('agrt-review-qv'),
			)
			expect(outcome.issues).toHaveLength(1)
			expect(outcome.issues[0].problem).toBe('真实存在的问题')
			expect(outcome.remainingBlockers).toEqual([])
		} finally {
			provider.unregister()
		}
	})

	it('accepts a corrected resubmission of a rejected issue inside the same review conversation', async () => {
		// Per-issue accept/reject (spec §4.4): the rejected item goes back into
		// the conversation with its reason, and the reviewer resubmits it with a
		// verbatim quote — the corrected issue is verified and revised like any
		// accepted finding.
		const fabricated = fidelityIssue({
			sourceRef: { paragraphId: 'p0001', quote: '完全捏造的文章引用' },
			problem: '山边泛白的描写缺失',
		})
		const corrected = fidelityIssue({ problem: '山边泛白的描写缺失' })
		const provider = registerFauxProvider({ api: 'agrt-review-resub' })
		try {
			let anchor = ''
			let firstSubmission = true
			let sawRejectionFeedback = false
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					const text = JSON.stringify(context.messages)
					if (
						text.includes('rejected') &&
						text.includes('quote not found in p0001')
					)
						sawRejectionFeedback = true
					if (tool === 'submit_review' && firstSubmission) {
						firstSubmission = false
						return answer('submit_review', { issues: [fabricated] })
					}
					if (tool === 'submit_review')
						return answer('submit_review', { issues: [corrected] })
					if (tool === 'submit_revision')
						return answer('submit_revision', {
							edits: [
								{
									op: 'insertAfter',
									lineId: anchor,
									nvs: ': 补充やうやう白くなりゆく山ぎは的描写',
									issueIds: ['rv01'],
								},
							],
						})
					if (tool === 'verify_fixes')
						return answer('verify_fixes', {
							results: [{ issueId: 'rv01', status: 'fixed' }],
						})
					return answer(tool ?? 'submit_style_review', { issues: [] })
				}),
			)
			const draft = standardDraft()
			anchor = firstLineId(draft)
			const outcome = await reviewChapter(
				chapter,
				draft,
				options('agrt-review-resub'),
			)
			// The rejection feedback reached the reviewer in-conversation…
			expect(sawRejectionFeedback).toBe(true)
			// …and the corrected resubmission was accepted, revised and verified.
			expect(outcome.issues).toHaveLength(1)
			expect(outcome.issues[0].problem).toBe('山边泛白的描写缺失')
			expect(outcome.revised).toBe(true)
			expect(outcome.remainingBlockers).toEqual([])
			expect(outcome.needsAttention).toBe(false)
		} finally {
			provider.unregister()
		}
	})

	it('minor issues are collected but never sent to revision', async () => {
		const minor = fidelityIssue({
			severity: 'minor',
			problem: '轻微问题，不返修',
		})
		const provider = registerFauxProvider({ api: 'agrt-review-minor' })
		try {
			provider.setResponses(
				repeating(scripted({ submit_review: { issues: [minor] } })),
			)
			const outcome = await reviewChapter(
				chapter,
				standardDraft(),
				options('agrt-review-minor'),
			)
			expect(outcome.issues).toHaveLength(1)
			expect(outcome.issues[0].severity).toBe('minor')
			expect(outcome.remainingBlockers).toEqual([])
			expect(outcome.revised).toBe(false)
			expect(outcome.needsAttention).toBe(false)
			// Two calls only: fidelity + style. No revision/verify rounds for minors.
			expect(provider.state.callCount).toBe(2)
		} finally {
			provider.unregister()
		}
	})

	it('caps the fix/verify loop at maxVerifyRounds and flags stubborn blockers without throwing', async () => {
		const blocker = fidelityIssue()
		const provider = registerFauxProvider({ api: 'agrt-review-stubborn' })
		try {
			let anchor = ''
			provider.setResponses(
				repeating(
					scripted({
						submit_review: { issues: [blocker] },
						submit_revision: () => ({
							edits: [
								{
									op: 'insertAfter',
									lineId: anchor,
									nvs: ': 修补尝试',
									issueIds: ['rv01'],
								},
							],
						}),
						verify_fixes: {
							results: [{ issueId: 'rv01', status: 'not_fixed' }],
						},
					}),
				),
			)
			const draft = standardDraft()
			anchor = firstLineId(draft)
			const outcome = await reviewChapter(
				chapter,
				draft,
				options('agrt-review-stubborn'),
			)
			expect(outcome.needsAttention).toBe(true)
			expect(outcome.remainingBlockers).toHaveLength(1)
			expect(outcome.remainingBlockers[0].severity).toBe('blocker')
			// 2 review lane calls + exactly maxVerifyRounds revision/verify pairs.
			expect(provider.state.callCount).toBe(2 + maxVerifyRounds * 2)
		} finally {
			provider.unregister()
		}
	})

	it('clears fixed findings after round one and stops the loop early', async () => {
		const blocker = fidelityIssue()
		const provider = registerFauxProvider({ api: 'agrt-review-fixed' })
		try {
			let anchor = ''
			provider.setResponses(
				repeating(
					scripted({
						submit_review: { issues: [blocker] },
						submit_revision: () => ({
							edits: [
								{
									op: 'insertAfter',
									lineId: anchor,
									nvs: ': 补一行白くなりゆく山ぎは的描写',
									issueIds: ['rv01'],
								},
							],
						}),
						verify_fixes: { results: [{ issueId: 'rv01', status: 'fixed' }] },
					}),
				),
			)
			const draft = standardDraft()
			anchor = firstLineId(draft)
			const outcome = await reviewChapter(
				chapter,
				draft,
				options('agrt-review-fixed'),
			)
			expect(outcome.needsAttention).toBe(false)
			expect(outcome.remainingBlockers).toEqual([])
			expect(outcome.revised).toBe(true)
			// Exactly one fix + one verify round happened.
			expect(provider.state.callCount).toBe(4)
			const text = formatScene(outcome.scenes[0].scene)
			expect(text).toContain('山ぎは的描写')
			// Retained lines keep their ids through the chapter recompile.
			expect(text).toMatch(/narrator: x #[0-9a-f]{4}/)
		} finally {
			provider.unregister()
		}
	})

	it.each([
		'conflict',
		'syntax error',
		'preset-induced syntax error',
		'empty correction',
	] as const)(
		'asks the writer to retry before verifying fixes: %s',
		async (failure) => {
			const draft = standardDraft()
			const anchor = firstLineId(draft)
			const secondLine = draft.scenes[0].scene.lines[1]
			if (secondLine.type === 'action' || !secondLine.id)
				throw new Error('fixture scene needs a second text line')
			const provider = registerFauxProvider({ api: 'agrt-review-repair' })
			try {
				const keep = {
					op: 'insertAfter',
					lineId: secondLine.id,
					nvs: ': 山边泛白',
					issueIds: ['rv01'],
				}
				const replace = {
					op: 'replace',
					lineId: anchor,
					nvs: ': 正确的修订',
					issueIds: ['rv01'],
				}
				const badEdits =
					failure === 'conflict'
						? [{ ...replace, op: 'delete' }, replace, keep]
						: [
								{
									...replace,
									nvs:
										failure === 'preset-induced syntax error'
											? ': 坏行'
											: ': 坏行{unclosed',
								},
								keep,
							]
				let submissions = 0
				let feedback = ''
				provider.setResponses(
					repeating((context) => {
						const tool = constrainedTool(context)
						if (tool === 'submit_review')
							return answer(tool, { issues: [fidelityIssue()] })
						if (tool === 'submit_revision') {
							if (++submissions === 1) return answer(tool, { edits: badEdits })
							if (failure === 'empty correction' && submissions === 2)
								return answer(tool, { edits: [] })
							feedback = context.messages
								.filter((message) => message.role === 'toolResult')
								.flatMap((message) => message.content)
								.map((part) => (part.type === 'text' ? part.text : ''))
								.join('\n')
							const edits = feedback.includes('including unchanged items')
								? [replace, keep]
								: [replace]
							return answer(tool, { edits })
						}
						if (tool === 'verify_fixes')
							return answer(tool, {
								results: [{ issueId: 'rv01', status: 'fixed' }],
							})
						return answer('submit_style_review', { issues: [] })
					}),
				)
				const outcome = await reviewChapter(chapter, draft, {
					...options('agrt-review-repair'),
					...(failure === 'preset-induced syntax error'
						? {
								preset: {
									style: '',
									constraints: '',
									replacements: [{ find: '坏行', replace: '坏行{unclosed' }],
								},
							}
						: {}),
				})
				expect(submissions).toBe(failure === 'empty correction' ? 3 : 2)
				if (failure === 'empty correction')
					expect(feedback).toContain('Submit at least one edit')
				expect(feedback).toContain('/edits')
				expect(feedback).toMatch(
					failure === 'conflict' ? /conflict.*lineId/i : /E_TAG/,
				)
				expect(outcome.needsAttention).toBe(false)
				expect(outcome.remainingBlockers).toEqual([])
				expect(outcome.revised).toBe(true)
				const text = formatScene(outcome.scenes[0].scene)
				expect(text).toMatch(/: 正确的修订 #[0-9a-f]{4}/)
				expect(text).toContain(`: y #${secondLine.id}`)
				expect(text.match(/: 山边泛白/g)).toHaveLength(1)
				expect(text).not.toContain('坏行')
				expect(feedback).toContain('rejected the entire submission')
				expect(feedback).not.toContain('accepted the passing items')
			} finally {
				provider.unregister()
			}
		},
	)

	it.each(['replace', 'insertAfter'] as const)(
		'can replace a line and insert after it when %s is first',
		async (firstOp) => {
			const draft = draftOf([': 原行'])
			const lineId = firstLineId(draft)
			const provider = registerFauxProvider({
				api: 'agrt-review-shared-anchor',
			})
			try {
				const replace = {
					op: 'replace',
					lineId,
					nvs: ': 修正原行',
					issueIds: ['rv01'],
				}
				const insert = {
					op: 'insertAfter',
					lineId,
					nvs: ': 补上遗漏',
					issueIds: ['rv01'],
				}
				provider.setResponses(
					repeating(
						scripted({
							submit_review: { issues: [fidelityIssue()] },
							submit_revision: {
								edits:
									firstOp === 'replace' ? [replace, insert] : [insert, replace],
							},
							verify_fixes: { results: [{ issueId: 'rv01', status: 'fixed' }] },
						}),
					),
				)
				const outcome = await reviewChapter(
					chapter,
					draft,
					options('agrt-review-shared-anchor'),
				)
				const text = formatScene(outcome.scenes[0].scene)
				expect(text).toMatch(/: 修正原行 #[0-9a-f]{4}\n: 补上遗漏 #[0-9a-f]{4}/)
				expect(outcome.remainingBlockers).toEqual([])
			} finally {
				provider.unregister()
			}
		},
	)

	it('keeps the original scene when revision retries never compile', async () => {
		const blocker = fidelityIssue()
		const provider = registerFauxProvider({ api: 'agrt-review-broken' })
		try {
			const draft = standardDraft()
			const anchor = firstLineId(draft)
			let submissions = 0
			let verifyCalls = 0
			provider.setResponses(
				repeating(
					scripted({
						submit_review: { issues: [blocker] },
						submit_revision: () => {
							submissions++
							return {
								edits: [
									{
										op: 'replace',
										lineId: anchor,
										nvs: ': 坏行{unclosed',
										issueIds: ['rv01'],
									},
								],
							}
						},
						verify_fixes: () => {
							verifyCalls++
							return { results: [] }
						},
					}),
				),
			)
			const outcome = await reviewChapter(
				chapter,
				draft,
				options('agrt-review-broken'),
			)
			expect(outcome.needsAttention).toBe(true)
			expect(submissions).toBeGreaterThan(1)
			expect(verifyCalls).toBe(0)
			expect(outcome.remainingBlockers).toHaveLength(1)
			expect(outcome.scenes).toBe(draft.scenes)
			expect(outcome.revised).toBe(false)
		} finally {
			provider.unregister()
		}
	})

	it('applies only the first valid revision batch when the writer submits two in one turn', async () => {
		const draft = standardDraft()
		const lineId = firstLineId(draft)
		const provider = registerFauxProvider({
			api: 'agrt-review-multiple-batches',
		})
		try {
			const respond = scripted({
				submit_review: { issues: [fidelityIssue()] },
				verify_fixes: { results: [{ issueId: 'rv01', status: 'fixed' }] },
			})
			provider.setResponses(
				repeating((...args) => {
					const [context] = args
					if (constrainedTool(context) !== 'submit_revision')
						return respond(...args)
					return fauxAssistantMessage(
						[': 第一批修订', ': 第二批修订'].map((nvs) =>
							fauxToolCall('submit_revision', {
								edits: [{ op: 'replace', lineId, nvs, issueIds: ['rv01'] }],
							}),
						),
						{ stopReason: 'toolUse' },
					)
				}),
			)
			const outcome = await reviewChapter(
				chapter,
				draft,
				options('agrt-review-multiple-batches'),
			)
			expect(outcome.needsAttention).toBe(false)
			const text = formatScene(outcome.scenes[0].scene)
			expect(text).toContain('第一批修订')
			expect(text).not.toContain('第二批修订')
		} finally {
			provider.unregister()
		}
	})

	it('flags needsAttention when a review lane never produces a usable submission', async () => {
		const provider = registerFauxProvider({ api: 'agrt-review-silent' })
		try {
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_style_review')
						return answer('submit_style_review', { issues: [] })
					if (tool === 'submit_review') {
						// A finish whose every item is rejected forever: quotes fabricated,
						// resubmission never accepted — the lane ends partial with nothing.
						return answer('submit_review', {
							issues: [
								fidelityIssue({
									sourceRef: {
										paragraphId: 'p0001',
										quote: '永远不存在的引用文字',
									},
								}),
							],
						})
					}
					return fauxAssistantMessage('(idle)')
				}),
			)
			const outcome = await reviewChapter(
				chapter,
				draftOf(['narrator: x', ': y']),
				options('agrt-review-silent'),
			)
			// Every fidelity submission was rejected: no verified issues, but the
			// lane itself produced nothing usable as a *review* — the scene's
			// fidelity was never assessed. That fact must surface.
			expect(outcome.issues).toEqual([])
			expect(outcome.needsAttention).toBe(true)
		} finally {
			provider.unregister()
		}
	})

	it('respects both lanes disabled', async () => {
		const disabled: ReviewInput = {
			...chapter,
			settings: {
				...defaultWorkSettings(),
				fidelityReview: false,
				styleReview: false,
			},
		}
		const provider = registerFauxProvider({ api: 'agrt-review-off' })
		try {
			provider.setResponses([])
			const outcome = await reviewChapter(
				disabled,
				draftOf(['narrator: x', ': y']),
				options('agrt-review-off'),
			)
			expect(outcome.revised).toBe(false)
			expect(outcome.needsAttention).toBe(false)
			expect(provider.state.callCount).toBe(0)
		} finally {
			provider.unregister()
		}
	})

	it('allows a second verify round to edit a line created in the first round', async () => {
		const blocker = fidelityIssue()
		const provider = registerFauxProvider({
			api: 'agrt-review-round2-newline',
		})
		try {
			const draft = standardDraft()
			const originalAnchor = firstLineId(draft)
			let round1NewLineId = ''
			let revisionRound = 0
			let verifyRound = 0
			provider.setResponses(
				repeating((context) => {
					const tool = constrainedTool(context)
					if (tool === 'submit_review')
						return answer('submit_review', { issues: [blocker] })
					if (tool === 'submit_style_review')
						return answer('submit_style_review', { issues: [] })
					if (tool === 'submit_revision') {
						revisionRound++
						if (revisionRound === 1) {
							return answer('submit_revision', {
								edits: [
									{
										op: 'insertAfter',
										lineId: originalAnchor,
										nvs: ': 第一轮新增草稿行',
										issueIds: ['rv01'],
									},
								],
							})
						}
						// Round 2 must see the #xxxx id allocated when Round 1 compiled,
						// and target it directly with a replace edit.
						const promptText = JSON.stringify(context.messages)
						const match = /: 第一轮新增草稿行 #([0-9a-f]{4})/.exec(promptText)
						if (match) round1NewLineId = match[1]
						return answer('submit_revision', {
							edits: [
								{
									op: 'replace',
									lineId: round1NewLineId,
									nvs: ': 第二轮精修后定稿行',
									issueIds: ['rv01'],
								},
							],
						})
					}
					if (tool === 'verify_fixes') {
						verifyRound++
						return answer('verify_fixes', {
							results: [
								{
									issueId: 'rv01',
									status: verifyRound === 1 ? 'not_fixed' : 'fixed',
								},
							],
						})
					}
					return fauxAssistantMessage('(idle)')
				}),
			)
			const outcome = await reviewChapter(
				chapter,
				draft,
				options('agrt-review-round2-newline'),
			)
			expect(round1NewLineId).toMatch(/^[0-9a-f]{4}$/)
			expect(round1NewLineId).not.toBe(originalAnchor)
			expect(outcome.needsAttention).toBe(false)
			expect(outcome.remainingBlockers).toEqual([])
			expect(outcome.revised).toBe(true)
			const finalText = formatScene(outcome.scenes[0].scene)
			expect(finalText).toContain('第二轮精修后定稿行')
			expect(finalText).not.toContain('第一轮新增草稿行')
		} finally {
			provider.unregister()
		}
	})

	it('reruns revision rather than reusing the journal when the preset or compile options change', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'agrt-review-preset-'))
		const db = openProjectDatabase(join(dir, 'project.db'), true)
		try {
			db.prepare(
				`INSERT INTO work (work_id, title, queue_pos, status, created_at)
				 VALUES ('work-review', '测试作品', 1, 'active', 1)`,
			).run()
			const blocker = fidelityIssue()
			const draft = standardDraft()
			const anchor = firstLineId(draft)
			const runWithOptions = async (
				api: string,
				preset: ReviewOptions['preset'],
				replacementLine: string,
				speakers = ['narrator', 'guide'],
			) => {
				let nextId = 0
				const makeId = (size: number) =>
					(++nextId)
						.toString(16)
						.padStart(size * 2, '0')
						.slice(0, size * 2)
				const provider = registerFauxProvider({ api })
				try {
					provider.setResponses(
						repeating(
							scripted({
								submit_review: { issues: [blocker] },
								submit_revision: () => ({
									edits: [
										{
											op: 'insertAfter',
											lineId: anchor,
											nvs: replacementLine,
											issueIds: ['rv01'],
										},
									],
								}),
								verify_fixes: {
									results: [{ issueId: 'rv01', status: 'fixed' }],
								},
							}),
						),
					)
					const base = options(api)
					const outcome = await reviewChapter(chapter, draft, {
						...base,
						script: { ...base.script, makeId, speakers },
						db,
						workId: 'work-review',
						preset,
					})
					return { outcome, calls: provider.state.callCount }
				} finally {
					provider.unregister()
				}
			}

			const presetA = {
				style: '',
				constraints: '',
				temperature: 0.2,
				replacements: [{ find: '山辺', replace: '山边' }],
			}
			const first = await runWithOptions(
				'agrt-review-journal',
				presetA,
				': 补一行山辺描写',
			)
			expect(first.calls).toBe(4)
			expect(formatScene(first.outcome.scenes[0].scene)).toContain('山边描写')

			// Same preset: all four runs reuse the journal.
			const second = await runWithOptions(
				'agrt-review-journal',
				presetA,
				': 不应执行',
			)
			expect(second.calls).toBe(0)
			expect(second.outcome.revised).toBe(true)
			expect(formatScene(second.outcome.scenes[0].scene)).toContain('山边描写')

			// Changed preset: review lanes reuse, revision reruns (and verify sees updated sceneText).
			const presetB = {
				...presetA,
				replacements: [{ find: '山辺', replace: '山际' }],
			}
			const third = await runWithOptions(
				'agrt-review-journal',
				presetB,
				'guide: 补一行山辺描写',
			)
			expect(third.calls).toBe(2)
			expect(formatScene(third.outcome.scenes[0].scene)).toContain(
				'guide: 补一行山际描写',
			)

			// Removing the guide speaker invalidates the cached edit, not the review lanes.
			const fourth = await runWithOptions(
				'agrt-review-journal',
				presetB,
				': 补一行山辺旁白',
				['narrator'],
			)
			expect(fourth.calls).toBe(2)
			expect(fourth.outcome.needsAttention).toBe(false)
			expect(formatScene(fourth.outcome.scenes[0].scene)).toContain('山际旁白')
		} finally {
			db.close()
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('runs style review via runStructured with forced tool_choice on turn 0', async () => {
		const bodies: Record<string, unknown>[] = []
		const outcome = await reviewChapter(
			{
				...chapter,
				settings: {
					...defaultWorkSettings(),
					fidelityReview: false,
					styleReview: true,
				},
			},
			standardDraft(),
			{
				writer: {
					baseUrl: 'http://faux.invalid/v1',
					apiKey: 'faux',
					model: 'faux-model',
					format: 'openai-completions',
					compat: 'auto',
					contextWindow: 131072,
				},
				reviewer: {
					baseUrl: 'http://faux.invalid/v1',
					apiKey: 'faux',
					model: 'faux-model',
					format: 'openai-completions',
					compat: 'auto',
					contextWindow: 131072,
				},
				script: { assets: [], speakers: ['narrator'] },
				fetch: async (_input, init) => {
					const body = JSON.parse(String(init?.body ?? '{}')) as Record<
						string,
						unknown
					>
					bodies.push(body)
					return kernelSse('submit_style_review', { issues: [] })
				},
			},
		)
		expect(outcome.needsAttention).toBe(false)
		expect(bodies).toHaveLength(1)
		expect(bodies[0].tool_choice).toEqual({
			type: 'function',
			function: { name: 'submit_style_review' },
		})
	})
})
