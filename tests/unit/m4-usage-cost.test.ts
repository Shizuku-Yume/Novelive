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
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { createTestCipher } from '../fixtures/test-cipher'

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
	project.tasks.registerWork({ workId, title: 'Work' })
	const profile = join(root, 'profile')
	await mkdir(join(profile, 'projects'), { recursive: true })
	await writeFile(join(profile, 'projects', workId), project.root)
	await run(project, profile)
}

/** OpenAI-completions SSE reply carrying the given token usage. */
function sseReply(input: number, output: number) {
	const chunks = [
		{ choices: [{ index: 0, delta: { content: 'OK' } }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
		{
			choices: [],
			usage: { prompt_tokens: input, completion_tokens: output },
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
) {
	const store = createConfigStore(profile, createTestCipher(), true)
	const base = configuration.models.fast
	await store.update({
		models: {
			fast: { ...base, model, contextWindow: 128_000 },
		},
	})
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		sseReply(input, output),
	)
	const connection = await store.resolveTextModel('fast')
	await withUsage(project, workId, 'write', () =>
		testTextConnection(connection, { fetch }),
	)
	return fetch
}

test('a priced catalog model persists usage cost and connection identity', async () => {
	await fixture(async (project, profile) => {
		// deepseek-flash carries real catalog rates ($0.3/M in, $1.2/M out), so
		// pi-ai derives a nonzero cost for any billable reply.
		await recordOneTextCall(project, profile, 'deepseek-flash')
		const rows = project.database
			.prepare(
				'SELECT cost_usd, cost_priced, provider_name, connection, model FROM usage',
			)
			.all()
		expect(rows).toHaveLength(1)
		const row = rows[0]
		expect(row.cost_priced).toBe(1)
		// 11 input tokens at $0.3/M + 7 output tokens at $1.2/M = $0.0000117.
		expect(Number(row.cost_usd)).toBeCloseTo(1.17e-5, 8)
		// Legacy-slot resolution carries no provider, but the connection label
		// names the model and the endpoint host.
		expect(row.provider_name).toBeNull()
		expect(row.connection).toBe('deepseek-flash (relay.invalid)')
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage.costUsd).toBeCloseTo(1.17e-5, 8)
		expect(listed.usage.kind === 'text' && listed.usage.connection).toBe(
			'deepseek-flash (relay.invalid)',
		)
	})
})

test('a model without catalog rates records honestly unpriced rows', async () => {
	await fixture(async (project, profile) => {
		await recordOneTextCall(project, profile, 'never-heard-of-this-model')
		const row = project.database
			.prepare('SELECT cost_usd, cost_priced FROM usage')
			.get()
		expect(row).toMatchObject({ cost_priced: 0 })
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage.costUsd).toBeNull()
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
			.prepare('SELECT provider_name, connection, cost_priced FROM usage')
			.get()
		expect(row).toMatchObject({
			provider_name: '测试供应商',
			connection: '测试供应商 / Flash',
			cost_priced: 1,
		})
		const [listed] = (await listUsage(profile)).records
		expect(
			listed.usage.kind === 'text' &&
				listed.usage.provider === '测试供应商' &&
				listed.usage.connection === '测试供应商 / Flash',
		).toBe(true)
	})
})

test('image rows carry connection identity and stay unpriced without a rate card', async () => {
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
			.prepare(
				'SELECT image_count, cost_priced, connection, provider_name FROM usage',
			)
			.get()
		expect(row).toMatchObject({
			image_count: 2,
			cost_priced: 0,
			connection: 'offline-art-image (relay.invalid)',
			provider_name: null,
		})
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage.kind === 'image' && listed.usage.costUsd).toBeNull()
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
		project.tasks.registerWork({ workId: otherWork, title: 'Other' })
		const insert = project.database.prepare(
			`INSERT INTO usage(usage_id, work_id, at, slot, purpose, model, usage_input, usage_output, usage_cache_read, usage_cache_write)
			 VALUES (?, ?, ?, 'main', 'write', 'fixture', 1, 1, 0, 0)`,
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

test('usage rows written before the connection column migrate with no identity', async () => {
	await fixture(async (project, profile) => {
		// Simulate a pre-v12 row: the column exists (post-migration) but the
		// insert path of the era never wrote it.
		project.database
			.prepare(
				`INSERT INTO usage(usage_id, work_id, at, slot, purpose, model, usage_input, usage_output, usage_cache_read, usage_cache_write, cost_usd, cost_priced)
				 VALUES ('legacy', ?, 1, 'main', 'write', 'fixture', 5, 3, 0, 0, 0, 0)`,
			)
			.run(workId)
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage.costUsd).toBeNull()
		expect('connection' in listed.usage).toBe(false)
		expect('provider' in listed.usage).toBe(false)
	})
})

test('workSpend aggregates tokens, images and priced cost per phase', async () => {
	await fixture(async (project, profile) => {
		const insert = project.database.prepare(
			`INSERT INTO usage(usage_id, work_id, at, slot, purpose, model, usage_input, usage_output, usage_cache_read, usage_cache_write, image_count, cost_usd, cost_priced)
			 VALUES (?, ?, ?, 'main', ?, 'fixture', ?, ?, 0, 0, ?, ?, ?)`,
		)
		insert.run('w1', workId, 1, 'write', 100, 50, null, 0.001, 1)
		insert.run('w2', workId, 2, 'write', 200, 80, null, 0.002, 1)
		insert.run('u1', workId, 3, 'write', 500, 500, null, 0, 0)
		insert.run('d1', workId, 4, 'draw', 0, 0, 3, 0, 0)
		insert.run('p1', workId, 5, 'preview', 40, 10, null, 0.0004, 1)
		const spend = await workSpend(profile, workId)
		expect(spend.totals).toEqual({
			inputTokens: 840,
			outputTokens: 640,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			imageCount: 3,
			costUsd: expect.closeTo(0.0034, 6),
		})
		const write = spend.byPhase.find((row) => row.phase === 'write')
		expect(write).toMatchObject({
			inputTokens: 800,
			outputTokens: 630,
			costUsd: expect.closeTo(0.003, 6),
		})
		// The draw phase has only unpriced rows: null cost, real images.
		const draw = spend.byPhase.find((row) => row.phase === 'draw')
		expect(draw).toMatchObject({ imageCount: 3, costUsd: null })
		// An unknown work yields zeros rather than an error.
		const missing = await workSpend(profile, 'missing-work')
		expect(missing.totals.costUsd).toBeNull()
		expect(missing.totals.inputTokens).toBe(0)
	})
})

test('text rows notify the usage.recorded listener with the row timestamp', async () => {
	await fixture(async (project, profile) => {
		const events: { workId: string; at: number }[] = []
		listenForTest(events)
		await recordOneTextCall(project, profile, 'deepseek-flash')
		expect(events).toHaveLength(1)
		expect(events[0].workId).toBe(workId)
		expect(events[0].at).toBeGreaterThan(0)
	})
})

test('the creator runtime publishes one debounced usage.recorded event per burst', async () => {
	const { createCreatorRuntime } = await import(
		'../../packages/creator/src/runtime'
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
			const before = Date.now()
			// Three rows in one burst coalesce into exactly one event whose `at`
			// is the newest row's timestamp.
			for (let index = 0; index < 3; index++)
				await withUsage(project, workId, 'write', () =>
					recordImageUsage('burst-model', 1),
				)
			await expect
				.poll(
					() =>
						frames.filter(
							(frame) =>
								frame.type === 'event' &&
								frame.envelope?.event.type === 'usage.recorded',
						).length,
					{ timeout: 5_000, interval: 100 },
				)
				.toBe(1)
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
			expect(payload.at).toBeGreaterThanOrEqual(before)
			// The quiet window passed; no second event arrives for the burst.
			await new Promise((resolve) => setTimeout(resolve, 2_400))
			expect(
				frames.filter(
					(candidate) =>
						candidate.type === 'event' &&
						candidate.envelope?.event.type === 'usage.recorded',
				),
			).toHaveLength(1)
		} finally {
			await runtime.shutdown()
		}
	})
})

test('overlapping runtimes each fan out usage.recorded, and out-of-order shutdown keeps the survivor live', async () => {
	const { createCreatorRuntime } = await import(
		'../../packages/creator/src/runtime'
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

test('image rows price token usage against the pi-ai catalog when a rate card exists', async () => {
	const { imageBatchCost } = await import(
		'../../packages/creator/src/pipeline/art/models'
	)
	await fixture(async (project, profile) => {
		const store = createConfigStore(profile, createTestCipher(), true)
		await store.update(configuration)
		const image = await store.resolveImageModel()
		// openrouter google/gemini-3-pro-image carries catalog rates
		// ($2/M input, $12/M output); a batch reporting 1000 input + 500
		// output tokens costs 0.002 + 0.006 = $0.008.
		const cost = imageBatchCost('google/gemini-3-pro-image', {
			input_tokens: 1000,
			output_tokens: 500,
		})
		expect(cost).toBeCloseTo(0.008, 8)
		await withUsage(project, workId, 'draw', () =>
			recordImageUsage('google/gemini-3-pro-image', 1, {
				costUsd: cost,
				source: image,
			}),
		)
		const row = project.database
			.prepare('SELECT cost_usd, cost_priced, image_count FROM usage')
			.get() as { cost_usd: number; cost_priced: number; image_count: number }
		expect(row).toMatchObject({ cost_priced: 1, image_count: 1 })
		expect(Number(row.cost_usd)).toBeCloseTo(0.008, 8)
		const [listed] = (await listUsage(profile)).records
		expect(listed.usage.kind === 'image' && listed.usage.costUsd).toBeCloseTo(
			0.008,
			8,
		)
		const spend = await workSpend(profile, workId)
		expect(spend.totals.imageCount).toBe(1)
		expect(spend.totals.costUsd).toBeCloseTo(0.008, 8)
	})
})

test('imageBatchCost stays honest for unknown models, zero-rate entries and missing usage', async () => {
	const { imageBatchCost } = await import(
		'../../packages/creator/src/pipeline/art/models'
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
