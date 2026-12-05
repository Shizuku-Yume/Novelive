import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import { imageSmokeConfig } from '../fixtures/image-models/smoke-config'
import {
	smokeConnection,
	smokeProfiles,
} from '../fixtures/text-models/smoke-config'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const baseUrl = 'https://relay.invalid'
const placeholder = 'offline-placeholder'

async function launch(
	profile: string,
	fixtures: string,
	options: { delay?: string; fault?: string } = {},
) {
	skipOnboarding(profile)
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${profile}`],
		env: {
			...process.env,
			NL_E2E: '1',
			NL_REPLAY: 'strict',
			NL_CASSETTE_DIR: resolve('tests/fixtures', fixtures),
			NL_REPLAY_DELAY_MS: options.delay ?? '',
			NL_REPLAY_FAULT: options.fault ?? '',
		},
	})
	const page = await app.firstWindow()
	await expect(page.getByText('创作端已就绪')).toBeAttached()
	await page.getByRole('link', { name: '设置' }).click()
	return { app, page }
}

async function addProvider(
	page: Page,
	spec: {
		name: string
		format: string
		baseUrl: string
		apiKey: string
	},
) {
	await page.getByRole('button', { name: '添加供应商' }).first().click()
	const dialog = page.getByRole('dialog', { name: '添加供应商' })
	await dialog.getByLabel('供应商名称').fill(spec.name)
	await dialog.getByLabel('接入点格式').selectOption(spec.format)
	await dialog.getByLabel('接口地址').fill(spec.baseUrl)
	await dialog.getByLabel('API Key').fill(spec.apiKey)
	await dialog.getByRole('button', { name: '添加供应商' }).click()
	await expect(dialog).toBeHidden()
}

async function addModel(
	page: Page,
	spec: {
		kind: 'text' | 'image'
		id: string
		contextWindow?: number
		vision?: boolean
		quality?: string
		nativeMaxEdge?: number
		checkEdgeTooltip?: boolean
	},
) {
	await page
		.getByRole('region', { name: '模型列表' })
		.getByRole('button', { name: '添加模型', exact: true })
		.click()
	const dialog = page.getByRole('dialog', { name: '添加模型' })
	await dialog
		.getByRole('button', {
			name: spec.kind === 'image' ? '图片模型' : '文本模型',
		})
		.click()
	await dialog.getByLabel('模型 ID').fill(spec.id)
	if (spec.kind === 'text') {
		if (spec.contextWindow !== undefined) {
			await dialog.getByLabel('上下文长度').fill(String(spec.contextWindow))
		}
		if (spec.vision) {
			await dialog.getByRole('checkbox').check()
		}
	} else {
		if (spec.checkEdgeTooltip) {
			const sizeHint = page
				.getByRole('tooltip')
				.filter({ hasText: '超出部分由本地放大' })
			await expect(sizeHint).toBeHidden()
			await dialog.getByRole('button', { name: '原生长边上限说明' }).hover()
			await expect(sizeHint).toBeVisible()
			await dialog.getByLabel('生图质量').hover()
			await expect(sizeHint).toBeHidden()
		}
		if (spec.quality) {
			await dialog.getByLabel('生图质量').selectOption(spec.quality)
		}
		if (spec.nativeMaxEdge !== undefined) {
			await dialog
				.getByLabel('原生长边上限', { exact: true })
				.selectOption(String(spec.nativeMaxEdge))
		}
	}
	await dialog.getByRole('button', { name: '添加', exact: true }).click()
	await expect(dialog).toBeHidden()
}

test('M0 settings configures providers, assigns roles, and runs recorded text and vision requests', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-settings-'))
	try {
		const { app, page } = await launch(profile, 'text-models/smoke')
		try {
			const appearance = page.getByRole('region', { name: '界面', exact: true })
			await expect(
				appearance
					.getByRole('combobox', { name: '界面语言' })
					.locator('option'),
			).toHaveText(['简体中文', '繁體中文', 'English', '日本語'])
			await appearance
				.getByRole('combobox', { name: '主题', exact: true })
				.selectOption('dark')
			await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

			await page.getByRole('link', { name: /模型配置/ }).click()
			const fastSmoke = smokeConnection(smokeProfiles[2], baseUrl, placeholder)
			const mainSmoke = smokeConnection(smokeProfiles[1], baseUrl, placeholder)
			const visualSmoke = smokeConnection(
				smokeProfiles[0],
				baseUrl,
				placeholder,
			)

			await addProvider(page, {
				name: 'FastProvider',
				format: fastSmoke.format,
				baseUrl: fastSmoke.baseUrl,
				apiKey: fastSmoke.apiKey,
			})
			await addModel(page, {
				kind: 'text',
				id: fastSmoke.model,
				contextWindow: fastSmoke.contextWindow ?? 8192,
			})

			await addProvider(page, {
				name: 'MainProvider',
				format: mainSmoke.format,
				baseUrl: mainSmoke.baseUrl,
				apiKey: mainSmoke.apiKey,
			})
			await addModel(page, {
				kind: 'text',
				id: mainSmoke.model,
				contextWindow: mainSmoke.contextWindow ?? 8192,
			})

			await addProvider(page, {
				name: 'VisualProvider',
				format: visualSmoke.format,
				baseUrl: visualSmoke.baseUrl,
				apiKey: visualSmoke.apiKey,
			})
			await addModel(page, {
				kind: 'text',
				id: visualSmoke.model,
				contextWindow: visualSmoke.contextWindow ?? 8192,
				vision: true,
			})

			const conn = page.getByRole('region', { name: '连接设置' })
			await expect(conn.getByLabel('API Key')).toHaveValue(
				'•'.repeat(visualSmoke.apiKey.length),
			)

			await page.getByRole('tab', { name: '模型角色' }).click()
			const core = page.getByRole('region', { name: '核心角色' })
			await core
				.getByRole('combobox', { name: '快速模型' })
				.selectOption({ label: fastSmoke.model })
			await core
				.getByRole('combobox', { name: '主模型' })
				.selectOption({ label: mainSmoke.model })
			await core
				.getByRole('combobox', { name: '写作模型' })
				.selectOption({ label: fastSmoke.model })
			await core
				.getByRole('combobox', { name: '视觉模型' })
				.selectOption({ label: `${visualSmoke.model} · 识图` })

			for (const role of ['快速模型', '主模型', '写作模型', '视觉模型']) {
				const row = core
					.getByRole('combobox', { name: role })
					.locator('xpath=ancestor::div[contains(@class, "roleRow")]')
				await row.getByRole('button', { name: '测试', exact: true }).click()
				await expect(row.getByText('连接成功')).toBeVisible()
			}

			const raw = await readFile(join(profile, 'config.json'), 'utf8')
			expect(raw).not.toContain(placeholder)
			expect(JSON.parse(raw)).toMatchObject({ theme: 'dark' })

			await page.reload()
			await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
			await expect(
				page
					.getByRole('region', { name: '核心角色' })
					.getByText(/^FastProvider ·/),
			).toHaveCount(2)
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 settings shows recorded image capabilities and loads their protocol thumbnails', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-settings-'))
	try {
		const { app, page } = await launch(profile, 'image-models/smoke')
		try {
			const smoke = imageSmokeConfig(baseUrl, placeholder)
			await page.getByRole('link', { name: /模型配置/ }).click()
			await addProvider(page, {
				name: 'ImageRelay',
				format: 'openai-completions',
				baseUrl: smoke.baseUrl,
				apiKey: smoke.apiKey,
			})
			await addModel(page, {
				kind: 'image',
				id: smoke.model,
				quality: smoke.quality,
				nativeMaxEdge: smoke.nativeMaxEdge,
				checkEdgeTooltip: true,
			})

			await page.getByRole('tab', { name: '模型角色' }).click()
			const core = page.getByRole('region', { name: '核心角色' })
			await core
				.getByRole('combobox', { name: '图片模型' })
				.selectOption({ label: smoke.model })
			await expect(page.getByRole('region', { name: '生图参数' })).toHaveCount(
				0,
			)

			await core
				.getByRole('button', { name: '测试', exact: true })
				.nth(4)
				.click()
			await expect(core.getByText('连接成功')).toBeVisible()
			for (const capability of ['文生图', '透明底', '图片编辑']) {
				const thumbnail = core.getByRole('img', {
					name: `${capability}测试缩略图`,
				})
				await expect(thumbnail).toHaveAttribute('src', /^novelive:\/\/cache\//)
				await expect
					.poll(() =>
						thumbnail.evaluate((node: HTMLImageElement) => node.naturalWidth),
					)
					.toBeGreaterThan(0)
			}
			await page
				.getByRole('link', { name: '设置', exact: true })
				.first()
				.click()
			await page.getByRole('button', { name: '高级设置' }).click()
			const params = page.getByRole('region', { name: '生图参数' })
			await params.getByRole('button', { name: /生图参数/ }).click()
			const tier = params.getByLabel('放大档位', { exact: true })
			await tier.selectOption('fast')
			await params.getByRole('button', { name: '放大档位说明' }).focus()
			await expect(page.getByRole('tooltip')).toHaveText('低性能机用，画质下降')
			await page.keyboard.press('Escape')
			await tier.selectOption('anime')
			await params.getByLabel('后处理').selectOption('off')
			await expect(tier).toBeDisabled()
			await params.getByRole('button', { name: '保存' }).click()
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 settings cancels a slow test, reports creator interruption and retests after restart', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-settings-'))
	try {
		const { app, page } = await launch(profile, 'text-models/synthetic', {
			delay: '400',
		})
		try {
			const visualSmoke = smokeConnection(
				smokeProfiles[0],
				baseUrl,
				placeholder,
			)
			await page.getByRole('link', { name: /模型配置/ }).click()
			await addProvider(page, {
				name: 'VisualRelay',
				format: visualSmoke.format,
				baseUrl: visualSmoke.baseUrl,
				apiKey: visualSmoke.apiKey,
			})
			await addModel(page, {
				kind: 'text',
				id: visualSmoke.model,
				contextWindow: visualSmoke.contextWindow ?? 8192,
				vision: true,
			})
			const list = page.getByRole('region', { name: '模型列表' })
			await list.getByRole('button', { name: '测试', exact: true }).click()
			await list.getByRole('button', { name: '取消', exact: true }).click()
			await expect(list.locator('[data-error-code="cancelled"]')).toBeVisible()

			const generation = (
				await page.evaluate(() => window.novelive.host.appState())
			).generation
			await page.evaluate(() => {
				document.body.dataset.sawCreatorBanner = 'false'
				const observer = new MutationObserver(() => {
					if (
						document
							.querySelector('[role="alert"]')
							?.textContent?.includes('创作端已断开')
					) {
						document.body.dataset.sawCreatorBanner = 'true'
						observer.disconnect()
					}
				})
				observer.observe(document.body, { childList: true, subtree: true })
			})
			const pid = await app.evaluate(
				({ app }) =>
					app
						.getAppMetrics()
						.find(
							(process) =>
								process.name === 'Novelive Creator' ||
								process.serviceName === 'Novelive Creator',
						)?.pid,
			)
			if (!pid) throw new Error('No creator process')
			await list.getByRole('button', { name: '测试', exact: true }).click()
			await expect(
				list.getByRole('button', { name: '取消', exact: true }),
			).toBeVisible()
			process.kill(pid, 'SIGKILL')
			await expect(
				list.locator('[data-error-code="creator_down"]'),
			).toBeVisible()
			await expect(page.locator('body')).toHaveAttribute(
				'data-saw-creator-banner',
				'true',
			)
			await expect
				.poll(() => page.evaluate(() => window.novelive.host.appState()))
				.toMatchObject({
					creator: 'ready',
					generation: generation + 1,
				})
			await list.getByRole('button', { name: '测试', exact: true }).click()
			await expect(list.getByText('连接成功')).toBeVisible()
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 settings reports exhausted disconnection in the UI', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-settings-'))
	try {
		const { app, page } = await launch(profile, 'text-models/synthetic', {
			fault: 'disconnect',
		})
		try {
			const visualSmoke = smokeConnection(
				smokeProfiles[0],
				baseUrl,
				placeholder,
			)
			await page.getByRole('link', { name: /模型配置/ }).click()
			await addProvider(page, {
				name: 'VisualRelay',
				format: visualSmoke.format,
				baseUrl: visualSmoke.baseUrl,
				apiKey: visualSmoke.apiKey,
			})
			await addModel(page, {
				kind: 'text',
				id: visualSmoke.model,
				contextWindow: visualSmoke.contextWindow ?? 8192,
				vision: true,
			})
			const list = page.getByRole('region', { name: '模型列表' })
			await list.getByRole('button', { name: '测试', exact: true }).click()
			const status = list.locator('[data-error-code="network"]')
			await expect(status).toBeVisible()
			await expect(status).toContainText('检查接口地址、API Key 和模型名')
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 settings keeps other image results when the edit endpoint is unsupported', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-settings-'))
	try {
		const { app, page } = await launch(profile, 'image-models')
		try {
			const smoke = imageSmokeConfig(baseUrl, placeholder)
			await page.evaluate(
				(config) =>
					window.novelive.call('config.update', {
						models: {
							image: { ...config, model: 'gpt-image-synthetic-edit404' },
						},
					}).promise,
				smoke,
			)
			await page.reload()
			await page.getByRole('link', { name: /模型配置/ }).click()
			await page.getByRole('button', { name: '导入为供应商' }).click()
			await page.getByRole('tab', { name: '模型角色' }).click()
			const core = page.getByRole('region', { name: '核心角色' })
			await core
				.getByRole('button', { name: '测试', exact: true })
				.nth(4)
				.click()
			await expect(
				core.locator('[data-error-code="unsupported"]'),
			).toContainText('图片编辑')
			await expect(
				core.getByRole('img', { name: '透明底测试缩略图' }),
			).toBeVisible()
			await expect(
				core.getByRole('img', { name: '图片编辑测试缩略图' }),
			).toHaveCount(0)
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})

test('M0 settings backs up a damaged config before resetting it', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-settings-'))
	try {
		await writeFile(join(profile, 'config.json'), '{broken with local settings')
		const { app, page } = await launch(profile, 'text-models/smoke')
		try {
			const warning = page
				.getByRole('alert')
				.filter({ hasText: '配置文件无法读取' })
			await warning.getByRole('button', { name: '详细信息' }).click()
			await expect(warning).toContainText('config.json')
			const about = page.getByRole('region', { name: '关于' })
			await expect(
				about.getByRole('button', { name: '检查更新' }),
			).toBeEnabled()
			await warning.getByRole('button', { name: '重置配置' }).click()
			// CFG-8：重置前必须确认，且确认文案说明会丢失什么、备份仍在。
			const confirm = page.getByRole('dialog', { name: '重置配置' })
			await expect(confirm).toBeVisible()
			await expect(confirm).toContainText('.bak')
			await confirm.getByRole('button', { name: '重置配置' }).click()
			await expect(page.getByRole('link', { name: /模型配置/ })).toBeVisible()
			const backup = (await readdir(profile)).find((name) =>
				name.startsWith('config.json.bak-'),
			)
			if (!backup) throw new Error('Missing backup')
			expect(await readFile(join(profile, backup), 'utf8')).toBe(
				'{broken with local settings',
			)
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
