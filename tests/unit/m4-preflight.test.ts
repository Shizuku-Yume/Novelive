import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	type ConfigUpdate,
	formatInvalidConfigMessage,
	parseInvalidConfigMessage,
} from '../../packages/creator/src/contract'
import { buildTextModel } from '../../packages/creator/src/models/text'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * CFG-1/CFG-2/CFG-5: the preflight table resolves every production role, chat
 * connection and the image model through the real resolution path; structured
 * invalid_config problems carry machine problem + role/slot, never sentences.
 */

let userData: string

beforeEach(async () => {
	userData = await mkdtemp(join(tmpdir(), 'novelive-preflight-'))
})

afterEach(async () => {
	await rm(userData, { recursive: true, force: true })
})

const writerDefaults = {
	style: '简洁',
	constraints: '',
	replacements: [],
}

const completeTextModel = {
	id: 'm-text',
	name: 'fixture-text-model',
	kind: 'text' as const,
	vision: true,
	contextWindow: 128000,
}

function provider(
	overrides: Partial<{
		id: string
		models: NonNullable<ConfigUpdate['providers']>[number]['models']
		apiKey: string
		baseUrl: string
	}> = {},
): NonNullable<ConfigUpdate['providers']>[number] {
	return {
		id: overrides.id ?? 'p1',
		name: 'FixtureProvider',
		format: 'openai-completions',
		compat: 'auto',
		baseUrl: overrides.baseUrl ?? 'https://provider.example.test/v1',
		apiKey: overrides.apiKey ?? 'provider-key',
		models: overrides.models ?? [
			completeTextModel,
			{
				id: 'm-image',
				name: 'fixture-image-model',
				kind: 'image' as const,
			},
		],
	}
}

function store() {
	return createConfigStore(userData, createTestCipher(), true)
}

describe('config preflight', () => {
	test('a fresh default config reports every role unassigned with missing model/key problems', async () => {
		const result = await store().preflight()
		expect(result.ok).toBe(false)
		// 7 crew roles + painterVariant + 5 chat connections + the image model.
		expect(result.roles).toHaveLength(14)
		const writer = result.roles.find((row) => row.role === 'writer')
		expect(writer).toMatchObject({
			slot: 'writing',
			source: 'unassigned',
			vision: false,
			contextWindow: null,
		})
		expect(writer?.model).toBeUndefined()
		expect(writer?.provider).toBeUndefined()
		expect(writer?.problems).toEqual(
			expect.arrayContaining([
				{ problem: 'missing_model', role: 'writer', slot: 'writing' },
				{ problem: 'missing_key', role: 'writer', slot: 'writing' },
				{ problem: 'missing_context', role: 'writer', slot: 'writing' },
			]),
		)
		// Visual-duty roles on an empty connection report the connection
		// problems only — vision_required would be noise here; it fires once
		// the connection is otherwise complete (covered below).
		const visual = result.roles.find((row) => row.role === 'art_supervisor')
		expect(visual?.problems.map((problem) => problem.problem)).toEqual(
			expect.arrayContaining(['missing_model', 'missing_key']),
		)
		expect(
			visual?.problems.some((problem) => problem.problem === 'vision_required'),
		).toBe(false)
		// The image model row exists and is unassigned too.
		expect(result.roles.find((row) => row.role === 'image')).toMatchObject({
			slot: 'image',
			source: 'unassigned',
		})
	})

	test('provider assignments resolve as provider source with connection summary and no problems', async () => {
		const config = store()
		await config.update({
			providers: [provider()],
			assignments: {
				fast: { providerId: 'p1', modelId: 'm-text' },
				main: { providerId: 'p1', modelId: 'm-text' },
				writing: { providerId: 'p1', modelId: 'm-text' },
				visual: { providerId: 'p1', modelId: 'm-text' },
				image: { providerId: 'p1', modelId: 'm-image' },
			},
			production: { writer: writerDefaults },
		})
		const result = await config.preflight()
		const writer = result.roles.find((row) => row.role === 'writer')
		expect(writer).toMatchObject({
			slot: 'writing',
			source: 'provider',
			provider: { id: 'p1', name: 'FixtureProvider' },
			model: { id: 'fixture-text-model' },
			vision: true,
			contextWindow: 128000,
			problems: [],
		})
		// Every chat connection resolves through the same assignments.
		const chatMain = result.roles.find((row) => row.role === 'chat-main')
		expect(chatMain).toMatchObject({ source: 'provider', problems: [] })
		const image = result.roles.find((row) => row.role === 'image')
		expect(image).toMatchObject({ source: 'provider', problems: [] })
		expect(result.ok).toBe(true)
	})

	test('legacy slots resolve as legacy source; inheritFast never inherits the model', async () => {
		const config = store()
		await config.update({
			models: {
				fast: {
					model: 'legacy-fast-model',
					apiKey: 'legacy-key',
					baseUrl: 'https://legacy.example.test/v1',
					contextWindow: 8192,
				},
				writing: {
					model: 'legacy-writing-model',
					contextWindow: 16384,
					inheritFast: true,
				},
			},
		})
		const result = await config.preflight()
		const archivist = result.roles.find((row) => row.role === 'archivist')
		expect(archivist).toMatchObject({
			slot: 'fast',
			source: 'legacy',
			model: { id: 'legacy-fast-model' },
			contextWindow: 8192,
			problems: [],
		})
		// writing inherits the fast connection (key/url) but keeps its own
		// model — a complete legacy configuration.
		const writer = result.roles.find((row) => row.role === 'writer')
		expect(writer).toMatchObject({
			source: 'legacy',
			model: { id: 'legacy-writing-model' },
			problems: [],
		})
		// main inherits the fast connection but has no model of its own:
		// inheritFast semantics trap surfaced as data, not a late throw.
		const director = result.roles.find((row) => row.role === 'director')
		expect(director).toMatchObject({ slot: 'main', source: 'unassigned' })
		expect(director?.problems).toEqual(
			expect.arrayContaining([
				{ problem: 'missing_model', role: 'director', slot: 'main' },
			]),
		)
		// The inherited key means missing_key is NOT among them.
		expect(
			director?.problems.some((problem) => problem.problem === 'missing_key'),
		).toBe(false)
	})

	test('a provider with empty key or invalid url surfaces missing_key/missing_url per role', async () => {
		const config = store()
		await config.update({
			providers: [
				provider({
					apiKey: '',
					baseUrl: 'not-a-url',
					models: [{ ...completeTextModel, contextWindow: null }],
				}),
			],
			assignments: {
				writing: { providerId: 'p1', modelId: 'm-text' },
			},
			production: { writer: writerDefaults },
		})
		const result = await config.preflight()
		const writer = result.roles.find((row) => row.role === 'writer')
		expect(writer).toMatchObject({ source: 'provider' })
		expect(writer?.problems.map((problem) => problem.problem)).toEqual(
			expect.arrayContaining(['missing_url', 'missing_key']),
		)
	})

	test('a complete but non-vision connection reports vision_required for visual-duty roles only', async () => {
		const config = store()
		await config.update({
			providers: [
				provider({
					models: [{ ...completeTextModel, vision: false }],
				}),
			],
			assignments: {
				main: { providerId: 'p1', modelId: 'm-text' },
				visual: { providerId: 'p1', modelId: 'm-text' },
			},
			production: { writer: writerDefaults },
		})
		const result = await config.preflight()
		const screening = result.roles.find((row) => row.role === 'art_supervisor')
		// The connection is complete — model, key, url, context all resolve —
		// so the one honest blocker is the missing image-input capability.
		expect(screening?.problems).toEqual([
			{
				problem: 'vision_required',
				role: 'art_supervisor',
				slot: 'visual',
			},
		])
		// Non-vision roles on the same connection have no problems.
		expect(
			result.roles.find((row) => row.role === 'director')?.problems,
		).toEqual([])
		// The row still reports the effective (absent) vision capability.
		expect(screening?.vision).toBe(false)
		expect(result.ok).toBe(false)
	})

	test('unassigned roles after a pruned assignment fall back to empty legacy and report unassigned', async () => {
		const config = store()
		await config.update({
			providers: [provider()],
			assignments: {
				visual: { providerId: 'p1', modelId: 'm-text' },
			},
			production: { writer: writerDefaults },
		})
		// Deleting the provider prunes the assignment; the role silently fell
		// back to legacy before preflight — now the table says why.
		await config.update({ providers: [] })
		const result = await config.preflight()
		const screening = result.roles.find((row) => row.role === 'art_supervisor')
		expect(screening).toMatchObject({ slot: 'visual', source: 'unassigned' })
		expect(screening?.problems.map((problem) => problem.problem)).toEqual(
			expect.arrayContaining(['missing_model', 'missing_key']),
		)
	})

	test('chat roles resolve through production role remapping', async () => {
		const config = store()
		await config.update({
			providers: [provider()],
			assignments: {
				fast: { providerId: 'p1', modelId: 'm-text' },
				main: { providerId: 'p1', modelId: 'm-text' },
				writing: { providerId: 'p1', modelId: 'm-text' },
				visual: { providerId: 'p1', modelId: 'm-text' },
			},
			production: {
				writer: writerDefaults,
				roleModels: { archivist: 'writing' },
			},
		})
		const result = await config.preflight()
		// chat-archivist follows the archivist production role, remapped to writing.
		expect(
			result.roles.find((row) => row.role === 'chat-archivist'),
		).toMatchObject({ slot: 'writing', source: 'provider', problems: [] })
	})

	test('fast and writing unconfigured fall back to main in preflight, and art_supervisor falls back to vision-capable main', async () => {
		const config = store()
		await config.update({
			providers: [
				provider({
					models: [
						{
							...completeTextModel,
							id: 'm-plain',
							name: 'plain-main',
							vision: false,
						},
						{
							...completeTextModel,
							id: 'm-vis',
							name: 'vision-main',
							vision: true,
						},
					],
				}),
			],
			assignments: {
				main: { providerId: 'p1', modelId: 'm-plain' },
			},
		})
		const plainPreflight = await config.preflight()
		expect(
			plainPreflight.roles.find((r) => r.role === 'archivist'),
		).toMatchObject({
			slot: 'main',
			source: 'provider',
			model: { id: 'plain-main' },
			problems: [],
		})
		expect(plainPreflight.roles.find((r) => r.role === 'writer')).toMatchObject(
			{
				slot: 'main',
				source: 'provider',
				model: { id: 'plain-main' },
				problems: [],
			},
		)
		expect(
			plainPreflight.roles.find((r) => r.role === 'chat-fast'),
		).toMatchObject({
			slot: 'main',
			source: 'provider',
			model: { id: 'plain-main' },
			problems: [],
		})
		expect(
			plainPreflight.roles.find((r) => r.role === 'art_supervisor'),
		).toMatchObject({
			slot: 'visual',
			source: 'unassigned',
		})

		await config.update({
			assignments: {
				main: { providerId: 'p1', modelId: 'm-vis' },
			},
		})
		const visionPreflight = await config.preflight()
		expect(
			visionPreflight.roles.find((r) => r.role === 'art_supervisor'),
		).toMatchObject({
			slot: 'main',
			source: 'provider',
			model: { id: 'vision-main' },
			vision: true,
			problems: [],
		})
	})
})

describe('structured invalid_config errors', () => {
	test('buildTextModel throws machine problems instead of English sentences', async () => {
		const config = store()
		await config.update({
			models: {
				writing: {
					model: '',
					apiKey: 'key',
					baseUrl: 'https://x.example.test/v1',
					contextWindow: 8192,
					inheritFast: false,
				},
			},
		})
		const connection = await config.resolveRoleModel('writer')
		try {
			buildTextModel(connection)
			throw new Error('expected buildTextModel to throw')
		} catch (error) {
			const failure = error as {
				code?: unknown
				problem?: unknown
				role?: unknown
				slot?: unknown
				message?: unknown
			}
			expect(failure.code).toBe('invalid_config')
			expect(failure.problem).toBe('missing_model')
			// Role and slot travel with the resolution-stamped connection.
			expect(failure.role).toBe('writer')
			expect(failure.slot).toBe('writing')
			// The wire message is the machine encoding — parseable, never a sentence.
			expect(failure.message).toBe(
				'invalid_config:problem=missing_model:role=writer:slot=writing',
			)
			expect(parseInvalidConfigMessage(String(failure.message))).toEqual({
				problem: 'missing_model',
				role: 'writer',
				slot: 'writing',
			})
		}
	})

	test('the first problem in connection order wins: url before model before key before context', async () => {
		const config = store()
		await config.update({
			providers: [provider({ apiKey: '', baseUrl: 'not-a-url' })],
			assignments: {
				writing: { providerId: 'p1', modelId: 'm-text' },
			},
			production: { writer: writerDefaults },
		})
		const connection = await config.resolveRoleModel('writer')
		expect(() => buildTextModel(connection)).toThrow(
			'invalid_config:problem=missing_url:role=writer:slot=writing',
		)
	})

	test('preflight and the wire use catalog capacity before independent private-model defaults', async () => {
		const config = store()
		await config.update({
			models: {
				writing: {
					// A catalog-known model needs no manual context window.
					model: 'gemini-3.8-flash',
					apiKey: 'key',
					baseUrl: 'https://x.example.test/v1',
					contextWindow: null,
					inheritFast: false,
				},
			},
		})
		const connection = await config.resolveRoleModel('writer')
		expect(() => buildTextModel(connection)).not.toThrow()
		// An unknown model without manual limits receives both defaults.
		await config.update({
			models: {
				writing: { model: 'offline-private-model', contextWindow: null },
			},
		})
		const resolved = await config.resolveRoleModel('writer')
		expect(buildTextModel(resolved)).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 65_536,
		})
		expect(
			(await config.preflight()).roles.find((row) => row.role === 'writer'),
		).toMatchObject({
			contextWindow: 262_144,
			maxOutputTokens: 65_536,
			problems: [],
		})
	})

	test('vision_required resolution errors parse as machine strings carrying role and slot', async () => {
		const config = store()
		await config.update({
			models: {
				visual: {
					model: 'offline-plain',
					apiKey: 'key',
					baseUrl: 'https://x.example.test/v1',
					contextWindow: 8192,
					inheritFast: false,
				},
			},
		})
		// Legacy visual implies vision by construction; use a provider model
		// explicitly declared non-vision to hit the capability check.
		await config.update({
			providers: [
				provider({
					models: [
						{ ...completeTextModel, vision: false, contextWindow: 8192 },
					],
				}),
			],
			assignments: { visual: { providerId: 'p1', modelId: 'm-text' } },
		})
		try {
			await config.resolveRoleModel('art_supervisor')
			throw new Error('expected resolution to throw')
		} catch (error) {
			const failure = error as { code?: unknown; message?: unknown }
			expect(failure.code).toBe('vision_unsupported')
			expect(parseInvalidConfigMessage(String(failure.message))).toEqual({
				problem: 'vision_required',
				role: 'art_supervisor',
				slot: 'visual',
			})
		}
	})

	test('bare-slot resolution (chat path) stamps the chat-* role the preflight table uses', async () => {
		// 聊天管线经 resolveTextModel 裸槽解析；它抛出的结构化错误必须
		// 指到预检横幅里同一个 chat-* 名字，否则错误文案回退成无角色通用句。
		const config = store()
		await config.update({
			models: {
				main: {
					model: '',
					apiKey: 'key',
					baseUrl: 'https://x.example.test/v1',
					contextWindow: 8192,
					inheritFast: false,
				},
			},
		})
		const connection = await config.resolveTextModel('main')
		expect(() => buildTextModel(connection)).toThrow(
			'invalid_config:problem=missing_model:role=chat-main:slot=main',
		)
	})

	test('machine-string codec round-trips every role/slot presence combination', () => {
		// 定段 key=value 编码：位置不携带含义，slot-only 不会被误读成 role。
		const combinations = [
			{ problem: 'missing_model', slot: 'writing' },
			{ problem: 'missing_key', role: 'writer' },
			{ problem: 'missing_url', role: 'writer', slot: 'writing' },
			{ problem: 'missing_context' },
		] as const
		for (const problem of combinations) {
			const encoded = formatInvalidConfigMessage(problem)
			expect(parseInvalidConfigMessage(encoded)).toEqual(problem)
			// vision_unsupported shares the codec; the code prefix round-trips too.
			const vision = formatInvalidConfigMessage(problem, 'vision_unsupported')
			expect(parseInvalidConfigMessage(vision)).toEqual(problem)
		}
		// Slot without role: the positional encoding parsed this back as
		// role='writing'; the key=value encoding keeps the role absent.
		expect(
			parseInvalidConfigMessage(
				'invalid_config:problem=missing_model:role=-:slot=writing',
			),
		).toEqual({ problem: 'missing_model', slot: 'writing' })
		// Non-machine input and out-of-enum segments are not machine-shaped.
		expect(parseInvalidConfigMessage('some english sentence')).toBeUndefined()
		expect(
			parseInvalidConfigMessage(
				'invalid_config:problem=missing_model:role=x:slot=bogus',
			),
		).toBeUndefined()
		// Role ids carrying a separator are rejected at encode time rather than
		// smuggled through lossy.
		expect(() =>
			formatInvalidConfigMessage({ problem: 'missing_model', role: 'a:b' }),
		).toThrow(/cannot contain/)
		expect(() =>
			formatInvalidConfigMessage({ problem: 'missing_model', role: 'a=b' }),
		).toThrow(/cannot contain/)
	})
})

describe('direct provider model binding for production roles', () => {
	test('production role can bind directly to any configured provider text model and prunes on model removal', async () => {
		const cfgStore = store()
		await cfgStore.update({
			providers: [
				{
					id: 'p1',
					name: 'CPA',
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://api.example.com/v1',
					apiKey: 'sk-test-key',
					models: [
						{
							id: 'm-fast',
							name: 'deepseek-v4.1-flash',
							kind: 'text',
							contextWindow: 128000,
						},
						{
							id: 'm-extra',
							name: 'custom-specialist-model',
							label: 'Specialist',
							kind: 'text',
							vision: true,
							contextWindow: 128000,
						},
					],
				},
			],
			assignments: {
				fast: { providerId: 'p1', modelId: 'm-fast' },
				main: { providerId: 'p1', modelId: 'm-fast' },
				writing: { providerId: 'p1', modelId: 'm-fast' },
				visual: { providerId: 'p1', modelId: 'm-extra' },
			},
			production: {
				roleModels: {
					painter: { providerId: 'p1', modelId: 'm-extra' },
					art_supervisor: { providerId: 'p1', modelId: 'm-fast' },
				},
			},
		})

		const painterModel = await cfgStore.resolveRoleModel('painter')
		expect(painterModel.model).toBe('custom-specialist-model')
		expect(painterModel.vision).toBe(true)

		// Vision-required role bound directly to non-vision model reports vision_required in preflight and throws on resolve
		const preflight = await cfgStore.preflight()
		const painterRow = preflight.roles.find((r) => r.role === 'painter')
		expect(painterRow?.source).toBe('provider')
		expect(painterRow?.model).toEqual({
			id: 'custom-specialist-model',
			label: 'Specialist',
		})
		expect(painterRow?.problems).toEqual([])
		const supervisorRow = preflight.roles.find(
			(r) => r.role === 'art_supervisor',
		)
		expect(supervisorRow?.model?.id).toBe('deepseek-v4.1-flash')
		expect(supervisorRow?.problems.map((p) => p.problem)).toContain(
			'vision_required',
		)
		await expect(cfgStore.resolveRoleModel('art_supervisor')).rejects.toThrow(
			/vision_required/,
		)

		// Removing m-extra prunes artist's direct binding cleanly back to its default core slot
		const updated = await cfgStore.update({
			providers: [
				{
					id: 'p1',
					name: 'CPA',
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://api.example.com/v1',
					apiKey: 'sk-test-key',
					models: [
						{
							id: 'm-fast',
							name: 'deepseek-v4.1-flash',
							kind: 'text',
							contextWindow: 128000,
						},
					],
				},
			],
		})
		expect(updated.production.roleModels.painter).toBeUndefined()
		const fallbackPainter = await cfgStore.resolveRoleModel('painter')
		expect(fallbackPainter.model).toBe('deepseek-v4.1-flash')
	})
})
