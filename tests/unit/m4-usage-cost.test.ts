import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { afterEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import { testTextConnection } from '../../packages/creator/src/models/text'
import { Project } from '../../packages/creator/src/project'
import {
	clearUsageRecordedListener,
	listUsage,
	recordImageUsage,
	setUsageRecordedListener,
	withUsage,
	workSpend,
} from '../../packages/creator/src/usage'
import { createTestCipher } from '../fixtures/test-cipher'

const configuration = {
	models: {
		fast: {
			baseUrl: 'https://relay.invalid/v1',
			apiKey: 'offline-placeholder',
			format: 'openai-completions' as const,
			compat: 'auto' as const,
			model: 'offline-art-fast',
			contextWindow: 12_000,
			maxOutputTokens: 4096,
		},
		image: {
			baseUrl: 'https://relay.invalid/v1',
			apiKey: 'offline-placeholder',
			model: 'offline-art-image',
			nativeMaxEdge: 1536 as const,
			quality: 'medium' as const,
			upscaleTier: 'anime' as const,
			family: 'openai' as const,
		},
	},
}

const workId = '00000000-0000-0000-0000-000000000001'
let root: string | undefined

// Test-installed listeners fan out process-wide now; each one must be
// detached explicitly or it would keep receiving rows recorded by later tests.
const testListeners: ((row: { workId: string; at: number }) => void)[] = []

afterEach(async () => {
	for (const listener of testListeners.splice(0))
		clearUsageRecordedListener(listener)
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	if (root) await rm(root, { recursive: true, force: true })
	root = undefined
})

function listenForTest(events: { workId: string; at: number }[]) {
	const listener = (row: { workId: string; at: number }) => events.push(row)
	testListeners.push(listener)
	setUsageRecordedListener(listener)
}

async function fixture(
	run: (project: Project, profile: string) => Promise<void>,
) {
	root = await mkdtemp(join(tmpdir(), 'm4-usage-cost-'))
	using project = await Project.create(join(root, 'project'), {
		formatVersion,
		seriesId: 'usage',
		title: 'Usage',
		volumeIds: ['v1'],
	})
	await project.write(projectFiles.volume('v1'), {
		formatVersion,
		volumeId: 'v1',
		title: 'Volume',
		workIds: [workId],
	})
	await project.write(projectFiles.work('v1', workId), {
		formatVersion,
		workId,
		title: 'Work',
		chapterIds: [],
		version: 0,
		minReaderVersion: 1,
		appVersion: '0.1.0',
		language: 'en',
		settings: defaultWorkSettings(),
	})
	project.registerWork({ workId, title: 'Work' })
	const profile = join(root, 'profile')
	await mkdir(join(profile, 'projects'), { recursive: true })
	await writeFile(join(profile, 'projects', workId), project.root)
	await run(project, profile)
}

/** OpenAI-completions SSE reply carrying the given token usage. */
function sseReply(input: number, output: number, written = 0) {
	const chunks = [
		{ choices: [{ index: 0, delta: { content: 'OK' } }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
		{
			choices: [],
			usage: {
				prompt_tokens: input,
				completion_tokens: output,
				prompt_tokens_details: { cache_write_tokens: written },
			},
		},
	]
	return new Response(
		`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

async function recordOneTextCall(
	project: Project,
	profile: string,
	model: string,
	input = 11,
	output = 7,
	written = 0,
) {
	const store = createConfigStore(profile, createTestCipher(), true)
	const base = configuration.models.fast
	await store.update({
		models: {
			fast: { ...base, model, contextWindow: 128_000 },
		},
	})
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sseReply(input, output, written),
	)
	const connection = await store.resolveTextModel('fast')
	await withUsage(project, workId, 'write', () =>
		testTextConnection(connection, { fetch }),
	)
	return fetch
}

test('standalone text counts cache writes once and distinguishes explicit zero', async () => {
	await fixture(async (project, profile) => {
		await recordOneTextCall(project, profile, 'offline', 17, 2, 6)
		await recordOneTextCall(project, profile, 'offline', 0, 0)
		const report = await listUsage(profile, { groupBy: 'origin' })
		expect(report.groups).toMatchObject([
			{
				groupKey: 'editor',
				requestCount: 2,
				inputTokens: 11,
				cacheWriteTokens: 6,
				totalInputTokens: 17,
			},
		])
		expect(report.totals).not.toHaveProperty('unreportedRequestCount')
	})
})

test('standalone replies without usage are not settled as reported zero', async () => {
	await fixture(async (project, profile) => {
		const store = createConfigStore(profile, createTestCipher(), true)
		await store.update({ models: { fast: configuration.models.fast } })
		const connection = await store.resolveTextModel('fast')
		const fetch = async () => {
			const reply = sseReply(0, 0)
			return new Response(
				(await reply.text())
					.split('\n')
					.filter((line) => !line.includes('"usage"'))
					.join('\n'),
				{ headers: reply.headers },
			)
		}
		await withUsage(project, workId, 'write', () =>
			testTextConnection(connection, { fetch }),
		)
		const { records, totals } = await listUsage(profile)
		expect(records).toMatchObject([
			{ usage: { unreported: true, cacheWriteTokens: null } },
		])
		expect(totals).toMatchObject({ requestCount: 1, unreportedRequestCount: 1 })
		expect(totals).not.toHaveProperty('missingCacheWriteRequestCount')
	})
})

test('style ledger reads legacy and current receipts without assigning a work or duplicating requests', async () => {
	await fixture(async (_, profile) => {
		const row = {
			timestamp: 10,
			model: 'vision',
			kind: 'text',
			tokens: { input: 7, output: 5, cacheRead: 2 },
		}
		const current = {
			...row,
			timestamp: 11,
			requestKey: 'style-1',
			tokens: { ...row.tokens, cacheWrite: 3 },
		}
		await writeFile(
			join(profile, 'usage-style-library.jsonl'),
			[
				row,
				{ ...current, tokens: undefined, pending: true },
				current,
				{ ...current, tokens: { ...current.tokens, cacheWrite: 999 } },
				{ ...current, tokens: undefined, pending: true },
			]
				.map((r) => `${JSON.stringify(r)}\n`)
				.join(''),
		)
		const report = await listUsage(profile, { groupBy: 'origin' })
		expect(report.groups).toMatchObject([
			{
				groupKey: 'style',
				requestCount: 2,
				totalInputTokens: 21,
				cacheWriteTokens: 3,
				missingCacheWriteRequestCount: 1,
			},
		])
		expect(report.records.every((r) => r.usage.link === null)).toBe(true)
		expect((await listUsage(profile, { workId })).records).toEqual([])
		expect(
			(await listUsage(profile, { since: 10, until: 11, model: 'vision' }))
				.records,
		).toMatchObject([{ usage: { cacheWriteTokens: null } }])
	})
})

test('a catalog model persists only usage counters and connection identity', async () => {
	await fixture(async (project, profile) => {
		await recordOneTextCall(project, profile, 'deepseek-flash')
		const rows = project.database.prepare('SELECT * FROM usage').all()
		expect(rows).toHaveLength(1)
		const row = rows[0]
		expect(row).toMatchObject({
			input_tokens: 11,
			output_tokens: 7,
			settled: 1,
		})
		expect(Object.keys(row)).not.toEqual(
			expect.arrayContaining(['cost_usd', 'cost_priced']),
		)
		// Legacy-slot resolution carries no provider, but the connection label
		// names the model and the endpoint host.
		expect(row.connection).toBe('deepseek-flash (relay.invalid)')
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage).toMatchObject({
			requestCount: 1,
			inputTokens: 11,
			outputTokens: 7,
		})
		expect(listed.usage.kind === 'text' && listed.usage.connection).toBe(
			'deepseek-flash (relay.invalid)',
		)
	})
})

test('a model without catalog rates counts the request identically', async () => {
	await fixture(async (project, profile) => {
		await recordOneTextCall(project, profile, 'never-heard-of-this-model')
		const row = project.database
			.prepare('SELECT input_tokens,output_tokens FROM usage')
			.get()
		expect(row).toMatchObject({ input_tokens: 11, output_tokens: 7 })
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage).not.toHaveProperty('costUsd')
	})
})

test('provider-resolved models record the provider name in the connection identity', async () => {
	await fixture(async (project, profile) => {
		const store = createConfigStore(profile, createTestCipher(), true)
		const base = configuration.models.fast
		await store.update({
			providers: [
				{
					id: 'p1',
					name: '测试供应商',
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: base.baseUrl,
					apiKey: base.apiKey,
					models: [
						{
							id: 'm1',
							name: 'deepseek-flash',
							label: 'Flash',
							kind: 'text',
							contextWindow: 128_000,
						},
					],
				},
			],
			assignments: { fast: { providerId: 'p1', modelId: 'm1' } },
		})
		const fetch = vi.fn<typeof globalThis.fetch>(async () => sseReply(11, 7))
		const connection = await store.resolveTextModel('fast')
		await withUsage(project, workId, 'write', () =>
			testTextConnection(connection, { fetch }),
		)
		const row = project.database
			.prepare('SELECT connection,input_tokens FROM usage')
			.get()
		expect(row).toMatchObject({
			connection: '测试供应商 / Flash',
			input_tokens: 11,
		})
		const [listed] = (await listUsage(profile)).records
		expect(
			listed.usage.kind === 'text' &&
				listed.usage.provider === '测试供应商' &&
				listed.usage.connection === '测试供应商 / Flash',
		).toBe(true)
	})
})

test('image rows retain connection and count a multi-image batch once', async () => {
	await fixture(async (project, profile) => {
		const store = createConfigStore(profile, createTestCipher(), true)
		await store.update(configuration)
		const image = await store.resolveImageModel()
		const events: { workId: string; at: number }[] = []
		listenForTest(events)
		await withUsage(project, workId, 'draw', () =>
			recordImageUsage(image.model, 2, { source: image }),
		)
		const row = project.database
			.prepare('SELECT image_count, kind, connection FROM usage')
			.get()
		expect(row).toMatchObject({
			image_count: 2,
			kind: 'image',
			connection: 'offline-art-image (relay.invalid)',
		})
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage).toMatchObject({
			kind: 'image',
			requestCount: 1,
			imageCount: 2,
		})
		expect(events).toHaveLength(1)
		expect(events[0].workId).toBe(workId)
	})
})

test('usage.list filters rows by work and since', async () => {
	await fixture(async (project, profile) => {
		const otherWork = '00000000-0000-0000-0000-000000000002'
		await project.write(projectFiles.work('v1', otherWork), {
			formatVersion,
			workId: otherWork,
			title: 'Other',
			chapterIds: [],
			version: 0,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'en',
			settings: defaultWorkSettings(),
		})
		const volume = await project.read(projectFiles.volume('v1'))
		await project.write(projectFiles.volume('v1'), {
			...volume,
			workIds: [workId, otherWork],
		})
		project.registerWork({ workId: otherWork, title: 'Other' })
		const insert = project.database.prepare(
			`INSERT INTO usage(request_key, work_id, created_at, role, model, connection, input_tokens, output_tokens, cache_read_tokens, kind,settled)
			 VALUES (?, ?, ?, 'writer', 'fixture', '', 1, 1, 0, 'text',1)`,
		)
		insert.run('old', workId, 1_000)
		insert.run('new', workId, 2_000)
		insert.run('other-work', otherWork, 3_000)
		const all = await listUsage(profile)
		expect(all.records).toHaveLength(3)
		expect(
			(await listUsage(profile, { workId })).records.map(({ id }) => id).sort(),
		).toEqual(['new', 'old'])
		expect(
			(await listUsage(profile, { since: 1_500 })).records.map(({ id }) => id),
		).toEqual(['other-work', 'new'])
		expect(
			(await listUsage(profile, { workId, since: 1_500 })).records.map(
				({ id }) => id,
			),
		).toEqual(['new'])
	})
})

test('v1 usage migrates without inventing origin, elapsed time or cache writes', async () => {
	await fixture(async (project, profile) => {
		project.database.exec(`ALTER TABLE usage DROP COLUMN cache_write_tokens;
			ALTER TABLE usage DROP COLUMN origin;
			ALTER TABLE usage DROP COLUMN elapsed_ms;
			PRAGMA user_version = 1;`)
		project.database
			.prepare(
				`INSERT INTO usage(request_key,work_id,created_at,role,model,connection,input_tokens,output_tokens,cache_read_tokens,kind,settled)
				 VALUES ('legacy', ?, 1, 'writer', 'fixture', '', 5, 3, 0, 'text', 1)`,
			)
			.run(workId)
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage).not.toHaveProperty('costUsd')
		expect(listed.usage).toMatchObject({ origin: null, cacheWriteTokens: null })
		expect(
			project.database.prepare('SELECT elapsed_ms FROM usage').get()
				?.elapsed_ms,
		).toBeNull()
		expect(
			(await listUsage(profile, { groupBy: 'origin' })).groups,
		).toMatchObject([
			{ groupKey: null, totalInputTokens: 5, missingCacheWriteRequestCount: 1 },
		])
		expect('connection' in listed.usage).toBe(false)
		expect('provider' in listed.usage).toBe(false)
	})
})

test('workSpend aggregates requests, tokens and images by role', async () => {
	await fixture(async (project, profile) => {
		const insert =
			project.database.prepare(`INSERT INTO usage(request_key,work_id,created_at,role,model,connection,input_tokens,output_tokens,cache_read_tokens,image_count,kind,settled)
			VALUES(?,?,?,?,'fixture','',?,?,0,?,?,1)`)
		insert.run('w1', workId, 1, 'writer', 100, 50, 0, 'text')
		insert.run('w2', workId, 2, 'writer', 200, 80, 0, 'text')
		insert.run('u1', workId, 3, 'writer', 500, 500, 0, 'text')
		insert.run('d1', workId, 4, 'painter', 0, 0, 3, 'image')
		insert.run('p1', workId, 5, 'art_supervisor', 40, 10, 0, 'text')
		const report = await workSpend(profile, { workId, groupBy: 'role' })
		expect(report.totals).toEqual({
			requestCount: 5,
			inputTokens: 840,
			totalInputTokens: 840,
			missingCacheWriteRequestCount: 4,
			cacheWriteTokens: 0,
			outputTokens: 640,
			cacheReadTokens: 0,
			imageCount: 3,
		})
		expect(
			report.groups.find((row) => row.groupKey === 'writer'),
		).toMatchObject({ inputTokens: 800, outputTokens: 630, requestCount: 3 })
		expect(
			report.groups.find((row) => row.groupKey === 'painter'),
		).toMatchObject({ imageCount: 3, requestCount: 1 })
		const missing = await workSpend(profile, 'missing-work')
		expect(missing.totals).toEqual({
			requestCount: 0,
			inputTokens: 0,
			totalInputTokens: 0,
			cacheWriteTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			imageCount: 0,
		})
	})
})

test('text dispatch and settlement notify with the same request timestamp', async () => {
	await fixture(async (project, profile) => {
		const events: { workId: string; at: number }[] = []
		listenForTest(events)
		await recordOneTextCall(project, profile, 'deepseek-flash')
		expect(events).toHaveLength(2)
		expect(events[1]).toEqual(events[0])
		expect(events[0].workId).toBe(workId)
		expect(events[0].at).toBeGreaterThan(0)
	})
})

test('usage.recorded coalesces bursts without waiting for continuous production to stop', async () => {
	const { createCreatorRuntime } = await import(
		'../../packages/creator/src/app/host'
	)
	const { createAesGcmCipher } = await import(
		'../../packages/creator/src/config'
	)
	const { randomBytes } = await import('node:crypto')
	await fixture(async (project, profile) => {
		const frames: {
			type: string
			envelope?: { scope: string; event: { type: string; payload: unknown } }
		}[] = []
		const runtime = createCreatorRuntime({
			dataDir: profile,
			generation: 1,
			cipher: createAesGcmCipher(randomBytes(32)),
			keychainAvailable: false,
			onEvent: (frame) => frames.push(frame as never),
		})
		try {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
			const before = Date.now()
			// Three rows in one burst coalesce into exactly one event whose `at`
			// is the newest row's timestamp.
			for (let index = 0; index < 3; index++) {
				await withUsage(project, workId, 'write', () =>
					recordImageUsage('burst-model', 1),
				)
				vi.advanceTimersByTime(750)
			}
			const frame = frames.find(
				(candidate) =>
					candidate.type === 'event' &&
					candidate.envelope?.event.type === 'usage.recorded',
			)
			expect(frame?.envelope?.scope).toBe('app')
			const payload = frame?.envelope?.event.payload as {
				workId: string
				at: number
			}
			expect(payload.workId).toBe(workId)
			expect(payload.at).toBe(before + 1500)
			vi.advanceTimersByTime(2400)
			expect(
				frames.filter(
					(candidate) =>
						candidate.type === 'event' &&
						candidate.envelope?.event.type === 'usage.recorded',
				),
			).toHaveLength(1)
		} finally {
			vi.useRealTimers()
			await runtime.shutdown()
		}
	})
})

test('overlapping runtimes each fan out usage.recorded, and out-of-order shutdown keeps the survivor live', async () => {
	const { createCreatorRuntime } = await import(
		'../../packages/creator/src/app/host'
	)
	const { createAesGcmCipher } = await import(
		'../../packages/creator/src/config'
	)
	const { randomBytes } = await import('node:crypto')
	await fixture(async (project, profile) => {
		const eventsOf = (
			frames: { type: string; envelope?: { event: { type: string } } }[],
		) =>
			frames.filter(
				(frame) =>
					frame.type === 'event' &&
					frame.envelope?.event.type === 'usage.recorded',
			)
		type Frame = {
			type: string
			envelope?: { event: { type: string } }
		}
		const framesA: Frame[] = []
		const framesB: Frame[] = []
		const options = (frames: Frame[]) => ({
			dataDir: profile,
			generation: 1,
			cipher: createAesGcmCipher(randomBytes(32)),
			keychainAvailable: false,
			onEvent: (frame: { type: string }) => frames.push(frame as Frame),
		})
		const runtimeA = createCreatorRuntime(options(framesA))
		const runtimeB = createCreatorRuntime(options(framesB))
		try {
			// Both runtimes overlap: one recorded row must reach each of them.
			await withUsage(project, workId, 'write', () =>
				recordImageUsage('overlap-model', 1),
			)
			await expect
				.poll(() => eventsOf(framesA).length, { timeout: 5_000, interval: 100 })
				.toBe(1)
			await expect
				.poll(() => eventsOf(framesB).length, { timeout: 5_000, interval: 100 })
				.toBe(1)
			// The later runtime shuts down first: exactly its own listener is
			// detached, the survivor must keep publishing for new rows.
			await runtimeB.shutdown()
			await withUsage(project, workId, 'write', () =>
				recordImageUsage('overlap-model', 1),
			)
			await expect
				.poll(() => eventsOf(framesA).length, { timeout: 5_000, interval: 100 })
				.toBe(2)
			// A closed runtime never publishes again, even though its process-wide
			// subscription was the most recently installed one.
			await new Promise((resolve) => setTimeout(resolve, 2_400))
			expect(eventsOf(framesB)).toHaveLength(1)
		} finally {
			await runtimeA.shutdown()
			await runtimeB.shutdown()
		}
	})
})

test('even a catalog rate never leaks into production counters', async () => {
	const { imageBatchCost } = await import(
		'../../packages/creator/src/models/image'
	)
	await fixture(async (project, profile) => {
		const model = 'google/gemini-3-pro-image'
		expect(
			imageBatchCost(model, { input_tokens: 1000, output_tokens: 500 }),
		).toBeCloseTo(0.008, 8)
		await withUsage(project, workId, 'draw', () => recordImageUsage(model, 1))
		const row = project.database.prepare('SELECT * FROM usage').get()
		expect(row).toMatchObject({ kind: 'image', image_count: 1 })
		expect(row).not.toHaveProperty('cost_priced')
		expect(row).not.toHaveProperty('cost_usd')
		const report = await workSpend(profile, workId)
		expect(report.records[0].usage).not.toHaveProperty('costUsd')
		expect(report.totals).toEqual({
			requestCount: 1,
			inputTokens: 0,
			totalInputTokens: 0,
			cacheWriteTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			imageCount: 1,
		})
	})
})

test('imageBatchCost stays honest for unknown models, zero-rate entries and missing usage', async () => {
	const { imageBatchCost } = await import(
		'../../packages/creator/src/models/image'
	)
	// No token usage in the response: nothing to price against.
	expect(imageBatchCost('google/gemini-3-pro-image', undefined)).toBeNull()
	expect(
		imageBatchCost('google/gemini-3-pro-image', {
			input_tokens: 0,
			output_tokens: 0,
		}),
	).toBeNull()
	// Unknown model id: no rate card, honestly unpriced.
	expect(
		imageBatchCost('never-heard-of-this-model', {
			input_tokens: 1000,
			output_tokens: 500,
		}),
	).toBeNull()
	// Flat-per-image catalog entries carry all-zero token rates: unpriced.
	expect(
		imageBatchCost('bytedance-seed/seedream-4.5', {
			input_tokens: 1000,
			output_tokens: 500,
		}),
	).toBeNull()
})
