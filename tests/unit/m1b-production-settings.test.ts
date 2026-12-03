import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import { createTestCipher } from '../fixtures/test-cipher'

test('production settings extend a legacy config without changing its model slots', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-production-config-'))
	try {
		const legacy = createConfigStore(profile, createTestCipher(), true)
		await legacy.update({
			models: {
				fast: {
					model: 'offline-fast',
					apiKey: 'offline-fixture',
					contextWindow: 8192,
				},
				writing: { model: 'offline-writer', contextWindow: 8192 },
				main: { model: 'offline-main', contextWindow: 8192 },
			},
		})
		expect(
			JSON.parse(await readFile(join(profile, 'config.json'), 'utf8')),
		).not.toHaveProperty('production')

		const store = createConfigStore(profile, createTestCipher(), true)
		expect(await store.resolveRoleModel('writer')).toMatchObject({
			model: 'offline-writer',
		})
		const baseline = await store.resolveWriterPreset()
		const custom = {
			...baseline,
			id: 'custom',
			name: '自定义',
			replacements: [
				{
					name: '清理思考标签',
					find: '<think>[\\s\\S]*?</think>',
					flags: 'gi',
					replace: '',
				},
			],
		}
		await store.update({
			production: {
				roleModels: { writer: 'main' },
				writer: { defaultPresetId: 'custom', presets: [baseline, custom] },
			},
		})
		await store.update({ production: { roleModels: { organizer: 'writing' } } })
		const reopened = createConfigStore(profile, createTestCipher(), true)
		expect(await reopened.resolveRoleModel('writer')).toMatchObject({
			model: 'offline-main',
			apiKey: 'offline-fixture',
		})
		expect(await reopened.resolveRoleModel('organizer')).toMatchObject({
			model: 'offline-writer',
		})
		expect(await reopened.resolveWriterPreset('default')).toEqual(baseline)
		expect(await reopened.resolveWriterPreset('missing')).toEqual(custom)
		expect(await reopened.get()).not.toHaveProperty('models.fast.apiKey')
		await expect(
			reopened.update({
				production: {
					writer: { defaultPresetId: 'missing', presets: [baseline] },
				},
			}),
		).rejects.toMatchObject({ code: 'invalid_config' })
		expect(await reopened.resolveWriterPreset()).toEqual(custom)
		await expect(
			reopened.update({
				production: {
					writer: {
						defaultPresetId: 'custom',
						presets: [
							baseline,
							{
								...custom,
								replacements: [{ find: '[unclosed', flags: 'g', replace: '' }],
							},
						],
					},
				},
			}),
		).rejects.toMatchObject({ code: 'invalid_config' })
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('legacy config with retired writer preset sampling fields loads cleanly', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-legacy-preset-'))
	try {
		const store = createConfigStore(profile, createTestCipher(), true)
		await store.update({ language: 'zh-CN' })
		const configPath = join(profile, 'config.json')
		const raw = JSON.parse(await readFile(configPath, 'utf8'))
		raw.production = {
			roleModels: {},
			writer: {
				defaultPresetId: 'default',
				presets: [
					{
						id: 'default',
						name: '默认',
						style: '克制',
						constraints: '',
						temperature: 0.7,
						topP: 0.9,
						maxTokens: 2048,
						replacements: [{ find: '……', replace: '…' }],
					},
				],
			},
		}
		await writeFile(configPath, JSON.stringify(raw, null, 2), 'utf8')

		const reopened = createConfigStore(profile, createTestCipher(), true)
		const loaded = await reopened.get()
		expect(loaded).not.toHaveProperty('configError')
		const preset = await reopened.resolveWriterPreset()
		expect(preset).toEqual({
			id: 'default',
			name: '默认',
			style: '克制',
			constraints: '',
			replacements: [{ find: '……', replace: '…' }],
		})
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
