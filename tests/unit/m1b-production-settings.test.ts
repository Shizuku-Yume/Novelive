import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
		const baseline = await store.resolveWriterDefaults()
		expect(baseline).toMatchObject({
			style: '叙述简洁，对白贴合角色口吻。',
			constraints: '',
			replacements: [],
		})
		const custom = {
			style: '短句，克制留白。',
			constraints: '不要出现现代网络用语。',
			sampling: { temperature: 0.7, topP: 0.9, maxOutputTokens: 2048 },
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
				writer: custom,
			},
		})
		await store.update({ production: { roleModels: { archivist: 'writing' } } })
		const reopened = createConfigStore(profile, createTestCipher(), true)
		expect(await reopened.resolveRoleModel('writer')).toMatchObject({
			model: 'offline-main',
			apiKey: 'offline-fixture',
		})
		expect(await reopened.resolveRoleModel('archivist')).toMatchObject({
			model: 'offline-writer',
		})
		expect(await reopened.resolveWriterDefaults()).toEqual(custom)
		expect(await reopened.get()).not.toHaveProperty('models.fast.apiKey')
		await expect(
			reopened.update({
				production: {
					writer: {
						...custom,
						sampling: { temperature: 3 },
					},
				},
			}),
		).rejects.toMatchObject({ code: 'invalid_config' })
		expect(await reopened.resolveWriterDefaults()).toEqual(custom)
		await expect(
			reopened.update({
				production: {
					writer: {
						...custom,
						replacements: [{ find: '[unclosed', flags: 'g', replace: '' }],
					},
				},
			}),
		).rejects.toMatchObject({ code: 'invalid_config' })
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
