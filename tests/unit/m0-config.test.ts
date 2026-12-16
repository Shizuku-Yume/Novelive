import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
	apiKeyMasked,
	createConfigStore,
} from '../../packages/creator/src/config'
import { createTestCipher } from '../fixtures/test-cipher'

let userData: string
let path: string

beforeEach(async () => {
	userData = await mkdtemp(join(tmpdir(), 'novelive-config-'))
	path = join(userData, 'config.json')
})

afterEach(async () => {
	await rm(userData, { recursive: true, force: true })
})

describe('M0 configuration store', () => {
	test('starts with five empty model names and keys and the documented defaults', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		const initial = await store.get()
		if ('configError' in initial) throw new Error(initial.configError.reason)
		expect(Object.keys(initial.models)).toEqual([
			'fast',
			'main',
			'writing',
			'visual',
			'image',
		])
		for (const slot of Object.values(initial.models)) {
			expect(slot).toMatchObject({ model: '', apiKeyMasked: '' })
			expect(slot).not.toHaveProperty('apiKey')
		}
		expect(initial).toMatchObject({
			theme: 'system',
			language: 'zh-CN',
			projectDir: '',
		})
		expect(initial.models.fast.contextWindow).toBeNull()
		expect(initial.models.image).toMatchObject({
			concurrency: 8,
			retries: 3,
			quality: 'high',
			nativeMaxEdge: 1536,
			postProcess: 'single',
			upscaleTier: 'anime',
		})
		expect(await readdir(userData)).toEqual([])
	})

	test('encrypts all five keys, masks reads and writes, and keeps sentinel or empty updates', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		const fixtureKey = 'offline-fixture'
		const updated = await store.update({
			models: {
				fast: { apiKey: fixtureKey },
				main: { apiKey: fixtureKey },
				writing: { apiKey: fixtureKey },
				visual: { apiKey: fixtureKey },
				image: { apiKey: fixtureKey },
			},
		})
		for (const slot of Object.values(updated.models)) {
			expect(slot.apiKeyMasked).toBe(apiKeyMasked)
			expect(slot).not.toHaveProperty('apiKey')
		}
		const json = await readFile(path, 'utf8')
		expect(json).not.toContain(fixtureKey)
		const parsed = JSON.parse(json)
		const sealed = Object.values<{ apiKey: string }>(parsed.models).map(
			({ apiKey }) => apiKey,
		)
		expect(new Set(sealed).size).toBe(5)
		for (const value of sealed)
			expect(value).toMatch(/^v2:[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]+$/)
		const reopened = createConfigStore(userData, createTestCipher(), true)
		expect(await reopened.get()).toEqual(updated)
		await reopened.update({
			models: {
				fast: {
					apiKey: apiKeyMasked,
					model: 'offline-fast',
					contextWindow: 8192,
				},
				image: { apiKey: '', quality: 'medium' },
			},
		})
		expect(await reopened.resolveTextModel('fast')).toMatchObject({
			apiKey: fixtureKey,
			model: 'offline-fast',
		})
		expect(await reopened.resolveImageModel()).toMatchObject({
			apiKey: fixtureKey,
			quality: 'medium',
			concurrency: 8,
		})
		await reopened.update({
			models: { image: { apiKey: 'offline-replacement' } },
		})
		expect((await reopened.resolveImageModel()).apiKey).toBe(
			'offline-replacement',
		)
	})

	test('inherits only the fast connection group and restores independent values when disabled', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		const fastConnection = {
			format: 'anthropic-messages',
			compat: 'anthropic-compat',
			baseUrl: 'https://fast.example.test',
			apiKey: 'offline-fast',
		} as const
		const ownConnection = {
			format: 'openai-responses',
			compat: 'openai',
			baseUrl: 'https://own.example.test',
			apiKey: 'offline-own',
		} as const
		await store.update({
			models: {
				fast: { ...fastConnection, model: 'fast-model', contextWindow: 8192 },
				main: { ...ownConnection, model: 'main-model', contextWindow: 4096 },
				writing: { model: 'writing-model', contextWindow: 16384 },
				visual: { model: 'visual-model', contextWindow: 32768 },
				image: { baseUrl: 'https://image.example.test', model: 'image-model' },
			},
		})
		for (const [slot, contextWindow] of [
			['main', 4096],
			['writing', 16384],
			['visual', 32768],
		] as const) {
			expect(await store.resolveTextModel(slot)).toEqual({
				...fastConnection,
				model: `${slot}-model`,
				contextWindow,
				// The legacy visual slot resolves with vision capability; the
				// provider-model path carries the catalog flag instead.
				...(slot === 'visual' ? { vision: true } : {}),
			})
		}
		await store.update({ models: { main: { inheritFast: false } } })
		expect(await store.resolveTextModel('main')).toEqual({
			...ownConnection,
			model: 'main-model',
			contextWindow: 4096,
		})
		await store.update({
			models: {
				fast: { maxOutputTokens: 1024 },
				main: { inheritFast: true, maxOutputTokens: 2048 },
			},
		})
		expect(await store.resolveTextModel('fast')).toMatchObject({
			maxOutputTokens: 1024,
		})
		expect(await store.resolveTextModel('main')).toMatchObject({
			maxOutputTokens: 2048,
		})
		expect(await store.resolveTextModel('writing')).not.toHaveProperty(
			'maxOutputTokens',
		)
		expect(await store.resolveImageModel()).toMatchObject({
			baseUrl: 'https://image.example.test',
			model: 'image-model',
			apiKey: '',
		})
	})

	test('merges concurrent partial settings updates and rejects an out-of-range context without changing disk', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		await Promise.all([
			store.update({
				theme: 'dark',
				projectDir: userData,
				models: { image: { nativeMaxEdge: 2816 } },
			}),
			store.update({
				models: {
					fast: { contextWindow: 4096 },
					image: { postProcess: 'double', upscaleTier: 'detail' },
				},
			}),
		])
		const saved = await readFile(path, 'utf8')
		await expect(
			store.update({ models: { fast: { contextWindow: 4095 } } }),
		).rejects.toMatchObject({ code: 'invalid_config' })
		expect(await readFile(path, 'utf8')).toBe(saved)
		expect(await readdir(userData)).toEqual(['config.json'])
		expect(
			await createConfigStore(userData, createTestCipher(), true).get(),
		).toMatchObject({
			theme: 'dark',
			projectDir: userData,
			models: {
				fast: { contextWindow: 4096 },
				image: {
					nativeMaxEdge: 2816,
					postProcess: 'double',
					upscaleTier: 'detail',
				},
			},
		})
	})

	test('RC8 role instructions become editable without losing configured credentials', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		await store.update({
			models: { fast: { apiKey: 'local-test-only' } },
			production: {
				roleSettings: { writer: { toolPermissions: { source_search: false } } },
			},
		})
		const config = JSON.parse(await readFile(path, 'utf8'))
		config.production.roleSettings.writer.promptAddition = '对白简短。'
		await writeFile(path, JSON.stringify(config))
		const restored = await store.get()
		if ('configError' in restored) throw new Error(restored.configError.reason)
		expect(restored.production.roleSettings?.writer).toMatchObject({
			systemPrompt: expect.stringMatching(/^# 编剧[\s\S]+对白简短。$/),
			toolPermissions: { source_search: false },
		})
		expect((await store.resolveTextModel('fast')).apiKey).toBe(
			'local-test-only',
		)
		expect(await readFile(path, 'utf8')).not.toMatch(
			/promptAddition|local-test-only/,
		)
	})

	test.each(['invalid JSON', 'invalid fields', 'authentication failure'])(
		'preserves a broken file (%s), rejects updates, and backs it up before restoring defaults',
		async (kind) => {
			const store = createConfigStore(userData, createTestCipher(), true)
			const initial = await store.get()
			await store.update({ models: { fast: { apiKey: 'offline-tamper' } } })
			const config = JSON.parse(await readFile(path, 'utf8'))
			const [version, nonce, tag, ciphertext] =
				config.models.fast.apiKey.split(':')
			const broken =
				kind === 'invalid JSON'
					? '{ malformed'
					: kind === 'invalid fields'
						? JSON.stringify({ ...config, theme: 'unknown' })
						: JSON.stringify({
								...config,
								models: {
									...config.models,
									fast: {
										...config.models.fast,
										apiKey: [
											version,
											nonce,
											(tag[0] === '0' ? '1' : '0') + tag.slice(1),
											ciphertext,
										].join(':'),
									},
								},
							})
			await writeFile(path, broken)

			expect(await store.get()).toEqual({
				configError: {
					path,
					reason:
						kind === 'invalid JSON'
							? 'invalid_json'
							: kind === 'invalid fields'
								? 'invalid_fields'
								: 'decrypt_failed',
				},
			})
			await expect(store.update({ theme: 'dark' })).rejects.toMatchObject({
				code: 'invalid_config',
			})
			expect(await readFile(path, 'utf8')).toBe(broken)

			expect(await store.reset()).toEqual(initial)
			expect(
				await createConfigStore(userData, createTestCipher(), true).get(),
			).toEqual(initial)
			const backup = (await readdir(userData)).find((name) =>
				name.startsWith('config.json.bak-'),
			)
			expect(backup).toMatch(/^config\.json\.bak-\d+$/)
			if (!backup) throw new Error('Backup not created')
			expect(await readFile(join(userData, backup), 'utf8')).toBe(broken)
		},
	)

	test('reset backs up the byte-exact original when the migration rewrite fires first', async () => {
		// Regression: reset() used to call readUnlocked() before copying the
		// broken file, so a file carrying migratable legacy ciphertext plus a
		// fatal field error was rewritten in place (legacy re-sealed) before
		// the backup copy ran — the .bak was not the byte-for-byte file the
		// creator actually had.
		const store = createConfigStore(userData, createTestCipher(), true)
		await store.update({ models: { fast: { apiKey: 'offline-key' } } })
		const broken = JSON.parse(await readFile(path, 'utf8'))
		// Legacy ciphertext fixture sealed with the retired hardcoded key.
		broken.models.fast.apiKey =
			'v1:2c6e77ae1a862aa534814ddb:dd356db6caa2ce6f60815e718a438e30:c1e1f65c8cff74ae9fb747'
		// Fatal despite the migratable secret: the field error survives the
		// migration rewrite, so the file is re-sealed in place AND still
		// broken — the exact interleaving that used to corrupt the backup.
		broken.theme = 'unknown'
		const original = `${JSON.stringify(broken, null, 2)}\n`
		await writeFile(path, original)

		await store.reset()
		const backup = (await readdir(userData)).find((name) =>
			name.startsWith('config.json.bak-'),
		)
		if (!backup) throw new Error('Backup not created')
		expect(await readFile(join(userData, backup), 'utf8')).toBe(original)
	})
	test('encrypts provider keys, resolves assigned models, prunes deleted models, and migrates legacy slots', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		const secret = 'provider-secret-key'
		const updated = await store.update({
			providers: [
				{
					id: 'p1',
					name: 'Relay',
					format: 'anthropic-messages',
					compat: 'anthropic-compat',
					baseUrl: 'https://relay.example.test',
					apiKey: secret,
					models: [
						{
							id: 'm-text',
							name: 'deepseek-v4.1-flash',
							kind: 'text',
							vision: true,
							contextWindow: 200000,
						},
						{
							id: 'm-img',
							name: 'gpt-image-2.6-sunburst',
							kind: 'image',
							quality: 'medium',
							nativeMaxEdge: 2560,
						},
					],
				},
			],
			assignments: {
				main: { providerId: 'p1', modelId: 'm-text' },
				image: { providerId: 'p1', modelId: 'm-img' },
			},
		})
		expect(updated.providers[0].apiKeyMasked).toBe(apiKeyMasked)
		expect(updated.providers[0]).not.toHaveProperty('apiKey')
		const raw = await readFile(path, 'utf8')
		expect(raw).not.toContain(secret)
		expect(await store.resolveTextModel('main')).toMatchObject({
			format: 'anthropic-messages',
			compat: 'anthropic-compat',
			baseUrl: 'https://relay.example.test',
			apiKey: secret,
			model: 'deepseek-v4.1-flash',
			contextWindow: 200000,
		})
		expect(await store.resolveImageModel()).toMatchObject({
			baseUrl: 'https://relay.example.test',
			apiKey: secret,
			model: 'gpt-image-2.6-sunburst',
			quality: 'medium',
			nativeMaxEdge: 2560,
			concurrency: 8,
		})
		const afterRemove = await store.update({
			providers: [
				{
					id: 'p1',
					name: 'Relay Renamed',
					format: 'anthropic-messages',
					compat: 'anthropic-compat',
					baseUrl: 'https://relay.example.test',
					apiKey: apiKeyMasked,
					models: [
						{
							id: 'm-text',
							name: 'deepseek-v4.1-flash',
							kind: 'text',
							vision: true,
							contextWindow: 200000,
						},
					],
				},
			],
		})
		expect(afterRemove.assignments.image).toBeUndefined()
		expect((await store.resolveTextModel('main')).apiKey).toBe(secret)

		// Legacy migration groups shared endpoint+key into one provider
		await store.reset()
		await store.update({
			models: {
				fast: {
					format: 'openai-completions',
					compat: 'openai',
					baseUrl: 'https://shared.example.test/v1',
					apiKey: 'legacy-key',
					model: 'deepseek-v4.1-flash',
				},
				main: { inheritFast: true, model: 'gemini-3.8-flash' },
				visual: { inheritFast: true, model: 'gemini-3.8-flash' },
				image: {
					baseUrl: 'https://shared.example.test/v1',
					apiKey: 'legacy-key',
					model: 'gpt-image-2.6-sunburst',
				},
			},
		})
		const migrated = await store.migrateLegacyProviders()
		expect(migrated.providers).toHaveLength(1)
		expect(migrated.providers[0].models.map((m) => m.name)).toEqual([
			'deepseek-v4.1-flash',
			'gemini-3.8-flash',
			'gpt-image-2.6-sunburst',
		])
		expect(
			migrated.providers[0].models.find((m) => m.name === 'gemini-3.8-flash')
				?.vision,
		).toBe(true)
		expect(migrated.assignments.fast).toBeDefined()
		expect(migrated.assignments.main).toEqual(migrated.assignments.visual)
		expect(migrated.assignments.image).toBeDefined()
		expect((await store.resolveTextModel('fast')).apiKey).toBe('legacy-key')
		expect((await store.resolveImageModel()).apiKey).toBe('legacy-key')
	})

	test('rejects non-vision connections at config resolution for visual roles with structured role/slot problems', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		await store.update({
			providers: [
				{
					id: 'p1',
					name: 'TextRelay',
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://relay.example.test/v1',
					apiKey: 'offline-key',
					models: [
						{
							id: 'm-plain',
							name: 'deepseek-v4.1-flash',
							kind: 'text',
							vision: false,
							contextWindow: 128000,
						},
						{
							id: 'm-vision',
							name: 'gemini-3.8-flash',
							kind: 'text',
							vision: true,
							contextWindow: 128000,
						},
					],
				},
			],
			assignments: {
				fast: { providerId: 'p1', modelId: 'm-plain' },
				main: { providerId: 'p1', modelId: 'm-plain' },
				writing: { providerId: 'p1', modelId: 'm-plain' },
				visual: { providerId: 'p1', modelId: 'm-plain' },
			},
			production: {
				roleModels: {
					art_supervisor: 'fast',
				},
				writer: {
					style: '简洁',
					constraints: '',
					replacements: [],
				},
			},
		})
		// CFG-5: vision 拒绝是结构化机器串——码 + problem + role + slot，
		// 不再携带任何本地化句子；UI 按角色名与问题类型拼文案。
		await expect(store.resolveTextModel('visual')).rejects.toMatchObject({
			code: 'vision_unsupported',
			problem: 'vision_required',
			role: 'visual',
			slot: 'visual',
			message:
				'vision_unsupported:problem=vision_required:role=visual:slot=visual',
		})
		await expect(
			store.resolveRoleModel('art_supervisor'),
		).rejects.toMatchObject({
			code: 'vision_unsupported',
			problem: 'vision_required',
			role: 'art_supervisor',
			slot: 'fast',
			message:
				'vision_unsupported:problem=vision_required:role=art_supervisor:slot=fast',
		})
		// Non-vision roles on the same connection resolve cleanly.
		expect((await store.resolveRoleModel('archivist')).vision).toBe(false)
		// Assigning the vision-enabled model satisfies both visual and art_supervisor.
		await store.update({
			assignments: { visual: { providerId: 'p1', modelId: 'm-vision' } },
			production: {
				roleModels: { art_supervisor: 'visual' },
				writer: {
					style: '简洁',
					constraints: '',
					replacements: [],
				},
			},
		})
		expect((await store.resolveTextModel('visual')).vision).toBe(true)
		expect((await store.resolveRoleModel('art_supervisor')).vision).toBe(true)
	})

	test('resolves deterministic slot fallbacks for fast/writing -> main and art_supervisor -> visual -> vision main', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		await store.update({
			providers: [
				{
					id: 'p1',
					name: 'Relay',
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://relay.example.test/v1',
					apiKey: 'offline-key',
					models: [
						{
							id: 'm-plain',
							name: 'deepseek-v4.1-flash',
							kind: 'text',
							vision: false,
							contextWindow: 128000,
						},
						{
							id: 'm-vision',
							name: 'gemini-3.8-flash',
							kind: 'text',
							vision: true,
							contextWindow: 128000,
						},
					],
				},
			],
			assignments: {
				main: { providerId: 'p1', modelId: 'm-plain' },
			},
		})
		// fast and writing unconfigured -> fall back deterministically to main.
		expect(await store.resolveRoleModel('archivist')).toMatchObject({
			model: 'deepseek-v4.1-flash',
		})
		expect(await store.resolveRoleModel('writer')).toMatchObject({
			model: 'deepseek-v4.1-flash',
		})
		expect(await store.resolveRoleModel('painterVariant')).toMatchObject({
			model: 'deepseek-v4.1-flash',
		})
		// main is non-vision and visual is unconfigured -> art_supervisor stays unassigned on visual.
		const preflightPlain = await store.preflight()
		expect(
			preflightPlain.roles.find((r) => r.role === 'art_supervisor'),
		).toMatchObject({
			slot: 'visual',
			source: 'unassigned',
		})
		// main becomes vision-capable while visual remains unconfigured -> art_supervisor falls back to main.
		await store.update({
			assignments: { main: { providerId: 'p1', modelId: 'm-vision' } },
		})
		expect(await store.resolveRoleModel('art_supervisor')).toMatchObject({
			model: 'gemini-3.8-flash',
			vision: true,
		})
		const preflightVisionMain = await store.preflight()
		expect(
			preflightVisionMain.roles.find((r) => r.role === 'art_supervisor'),
		).toMatchObject({
			slot: 'main',
			source: 'provider',
			vision: true,
			problems: [],
		})
	})

	describe('IMP-2 first-run projectDir seeding', () => {
		const ENV_KEY = 'NL_DOCUMENTS_DIR'
		let saved: string | undefined
		let documents: string

		beforeEach(async () => {
			saved = process.env[ENV_KEY]
			documents = await mkdtemp(join(tmpdir(), 'novelive-documents-'))
		})

		afterEach(async () => {
			if (saved === undefined) delete process.env[ENV_KEY]
			else process.env[ENV_KEY] = saved
			await rm(documents, { recursive: true, force: true })
		})

		test('seeds <documents>/Novelive on first run and keeps it stable across reads without writing config', async () => {
			process.env[ENV_KEY] = documents
			const store = createConfigStore(userData, createTestCipher(), true)
			const seeded = join(documents, 'Novelive')
			for (let read = 0; read < 3; read += 1) {
				const config = await store.get()
				if ('configError' in config) throw new Error(config.configError.reason)
				expect(config.projectDir).toBe(seeded)
			}
			// 种子不落盘：用户没动过设置时 userData 保持全新安装的样子，
			// 之后的默认值变化（或换机器/换文档目录）不会被旧种子钉死。
			expect(await readdir(userData)).toEqual([])
			// 也绝不能去碰真实数据：种子路径本身都不创建。
			expect(await readdir(documents)).toEqual([])
			// 新开的 store 重读同一个 userData，种子按同一规则重算，结果一致。
			const reopened = createConfigStore(userData, createTestCipher(), true)
			const reread = await reopened.get()
			if ('configError' in reread) throw new Error(reread.configError.reason)
			expect(reread.projectDir).toBe(seeded)
		})

		test('stays empty without NL_DOCUMENTS_DIR and never touches the real home', async () => {
			delete process.env[ENV_KEY]
			const store = createConfigStore(userData, createTestCipher(), true)
			const config = await store.get()
			if ('configError' in config) throw new Error(config.configError.reason)
			expect(config.projectDir).toBe('')
			expect(await readdir(userData)).toEqual([])
		})

		test('never overwrites an existing configured projectDir once written', async () => {
			process.env[ENV_KEY] = documents
			const store = createConfigStore(userData, createTestCipher(), true)
			const chosen = join(userData, '我的工程')
			await store.update({ projectDir: chosen })
			// 落了盘的配置以文件为准：种子只是首次运行的默认值，不能盖掉
			// 用户自己的选择，哪怕之后再换 NL_DOCUMENTS_DIR。
			process.env[ENV_KEY] = join(documents, 'elsewhere')
			const reopened = createConfigStore(userData, createTestCipher(), true)
			const config = await reopened.get()
			if ('configError' in config) throw new Error(config.configError.reason)
			expect(config.projectDir).toBe(chosen)
		})
	})
})
