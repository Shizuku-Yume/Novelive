import { writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { startW4OfflineModelServer } from '../e2e/support/agent-crew-w4-mock-server'
import { withLibrary } from './support/library-window'
import { callCreator } from './support/project'
import { onStudio } from './support/studio'

test('R602–604 / C26–27,31 / S09–10 · 设置与跨供应商槽位', async () => {
	test.setTimeout(420000)
	await onStudio(test.info(), async (page, _, shot) => {
		page.setDefaultTimeout(12000)
		const server = await startW4OfflineModelServer()
		try {
			const config = async () => {
				const v = await callCreator(page, 'config.get', {})
				if ('configError' in v) throw new Error(v.configError.reason)
				return v
			}
			const nav = async (name: string) =>
				page.getByTestId('nav-' + name).click()
			const settings = page.getByTestId('settings')
			const form = page.getByTestId('settings-content')
			const button = (name: string) =>
				settings.getByRole('button', { name, exact: true })
			const tab = (name: string) =>
				settings.getByRole('tab', { name, exact: true })
			const spin = (name: string) =>
				form.getByRole('spinbutton', { name, exact: true })
			const save = async () => {
				await button('保存').click()
				await expect(button('保存')).toBeDisabled()
			}
			await page.getByRole('link', { name: '设置', exact: true }).click()
			await expect(form).toContainText('桌面通知')
			await page.keyboard.press('Control+k')
			const search = page.getByRole('searchbox', { name: '搜索设置' })
			await search.fill('托盘')
			await search.fill('放大档位')
			await expect(page.getByTestId('nav-advanced')).toBeVisible()
			await expect(page.getByTestId('nav-general')).toHaveCount(0)
			await search.press('Escape')
			await search.press('Escape')
			await tab('日本語').click()
			await save()
			await expect.poll(async () => (await config()).language).toBe('ja')
			await expect(form).toContainText('デスクトップ通知')
			await tab('简体中文').click()
			await save()
			await expect.poll(async () => (await config()).language).toBe('zh-CN')
			await tab('最小化到托盘').click()
			await tab('暗色').click()
			for (const label of [
				'等待确认',
				'需要处理',
				'新章就绪',
				'制作完成',
				'提示音',
			])
				await form.getByRole('switch', { name: label, exact: true }).click()
			await save()
			await expect.poll(config).toMatchObject({
				theme: 'dark',
				closeAction: 'tray',
				notifications: {
					confirm: false,
					attention: false,
					chapterReady: false,
					workDone: false,
					sound: false,
				},
			})
			await tab('退出应用').click()
			await save()
			await expect.poll(async () => (await config()).closeAction).toBe('quit')
			await tab('每次询问').click()
			await tab('跟随系统').click()
			await save()
			await expect.poll(async () => (await config()).closeAction).toBe('ask')
			await button('重置配置').click()
			await expect(page.getByRole('dialog')).toContainText('作品不会删除')
			await page.keyboard.press('Escape')
			await button('重置配置').click()
			await page
				.getByRole('dialog')
				.getByRole('button', { name: '确认' })
				.click()
			await expect
				.poll(async () => (await config()).notifications?.sound)
				.not.toBe(false)
			await expect
				.poll(
					async () =>
						(await callCreator(page, 'library.list', {})).works.length,
				)
				.toBe(2)
			// Only Electron exposes a profile owned by this test. Never write a user's configuration.
			if (!process.env.NL_STUDIO_WEB) {
				await writeFile(
					test.info().outputPath('studio', 'profile', 'config.json'),
					'{"broken":',
				)
				await page.reload()
				await expect(
					page.getByText('配置文件格式错误。', { exact: true }),
				).toBeVisible()
				await expect(page.locator('body')).not.toContainText('invalid_json')
				await page.getByRole('button', { name: '重置配置' }).click()
				await page
					.getByRole('dialog')
					.getByRole('button', { name: '确认' })
					.click()
				await expect(form).toContainText('桌面通知')
				await expect.poll(async () => (await config()).providers).toEqual([])
			}
			await shot('settings')
			await nav('playback')
			await spin('自动播放倍率').fill('1.5')
			await spin('文字速度').fill('35')
			await spin('字号').fill('26')
			await spin('对话框不透明度').fill('0.7')
			await form.getByRole('switch', { name: '已读跳过' }).click()
			await form.getByRole('switch', { name: '全屏' }).click()
			await save()
			await expect
				.poll(async () => (await config()).playerDefaults)
				.toMatchObject({
					autoPlaySpeedMultiplier: 1.5,
					textMillisecondsPerCharacter: 35,
					fontSize: 26,
					dialogueOpacity: 0.7,
					skipRead: true,
					fullscreen: true,
				})
			await shot('settings-playback')
			await nav('advanced')
			await spin('文本并发').fill('4')
			await spin('同时出图数').fill('3')
			await spin('生图失败重试数').fill('2')
			await tab('两次').click()
			await tab('精细').click()
			await save()
			await expect.poll(config).toMatchObject({
				production: { textConcurrency: 4 },
				models: {
					image: {
						concurrency: 3,
						retries: 2,
						postProcess: 'double',
						upscaleTier: 'detail',
					},
				},
			})
			await shot('settings-advanced')
			await nav('about')
			for (const title of ['检查更新', '开源许可', '第三方许可', '源代码'])
				await expect(form.getByText(title, { exact: true })).toBeVisible()
			if (process.env.NL_STUDIO_WEB)
				await expect(button('检查更新')).toBeDisabled()
			else await expect(button('检查更新')).toBeEnabled()
			await shot('settings-about')
			await nav('models')
			await expect(form).toContainText('接入第一个供应商')
			await shot('settings-providers-empty')
			const dialog = page.getByRole('dialog')
			const add = async (name: string) => {
				await button('添加供应商').click()
				await dialog.getByLabel('供应商名称').fill(name)
				await expect(dialog.getByRole('option')).toHaveCount(3)
				await dialog.getByLabel('接口地址').fill(server.baseUrl + '/v1')
				await dialog.getByLabel('API 密钥').fill('offline-only')
				await dialog.getByRole('button', { name: '保存' }).click()
				// 加好供应商就直接摆出它的模型。
				await expect(
					dialog.getByRole('checkbox', { name: 'w4-text-model', exact: true }),
				).toBeVisible()
				await dialog.getByRole('button', { name: '取消' }).click()
				await expect(dialog).toHaveCount(0)
				await expect(form.getByLabel('供应商名称')).toHaveValue(name)
			}
			await add('青空')
			const missing = dialog.getByText(
				'供应商返回的列表中没有此模型名。自定义模型仍可保存。',
			)
			const correct = dialog.getByRole('button', { name: '使用建议名称' })
			const modelName = dialog.getByLabel('接口模型名')
			await button('手动添加模型').click()
			await modelName.fill('private-only')
			await expect(missing).toBeVisible()
			await expect(correct).toHaveCount(0)
			await expect(dialog.getByRole('button', { name: '确定' })).toBeEnabled()
			await page.keyboard.press('Escape')
			const format = form.getByLabel('接入点格式')
			await expect(format.locator('option:checked')).toHaveText(
				'OpenAI Chat Completions',
			)
			await shot('settings-connection', format, async (width) => {
				const nav = await settings
					.getByRole('region', { name: '设置导航' })
					.boundingBox()
				const list = await settings.getByTestId('provider-list').boundingBox()
				if (!nav || !list) throw new Error('找不到设置导航或供应商列表')
				const gap = list.x - nav.x - nav.width
				expect(gap).toBeGreaterThanOrEqual(0)
				expect(gap, width + 'px 供应商列表和导航间距').toBeLessThanOrEqual(25)
				const fit = await format.evaluate((el: HTMLSelectElement) => {
					const style = getComputedStyle(el)
					const context = document.createElement('canvas').getContext('2d')
					if (!context) throw new Error('无法测量接入点格式文字')
					context.font = style.font
					return {
						text: context.measureText(el.selectedOptions[0].text).width,
						inner:
							el.clientWidth -
							Number.parseFloat(style.paddingLeft) -
							Number.parseFloat(style.paddingRight),
					}
				})
				expect(
					fit.inner,
					width + 'px 接入点格式可用宽度',
				).toBeGreaterThanOrEqual(fit.text)
			})
			await button('测试连接').click()
			await expect(button('连接正常')).toBeVisible()
			expect(server.requests.some((r) => r.roleHint === 'models')).toBe(true)
			await form.getByLabel('API 密钥').fill('replacement')
			await button('还原').click()
			await expect(form.getByLabel('API 密钥')).toHaveValue('••••')
			await form.getByLabel('API 密钥').fill('offline-replaced')
			await save()
			await expect
				.poll(async () => (await config()).providers[0].apiKeyLength)
				.toBe('offline-replaced'.length)
			await expect(
				form.getByRole('status').filter({ hasText: '已保存' }),
			).toBeVisible()
			await button('手动添加模型').click()
			await modelName.fill('w4-text.model')
			await expect(missing).toHaveCount(0)
			await page.keyboard.press('Escape')
			await button('从接口获取').click()
			await dialog
				.getByRole('checkbox', { name: 'w4-text-model', exact: true })
				.click()
			await dialog
				.getByRole('checkbox', { name: 'w4-image-model', exact: true })
				.click()
			await dialog.getByRole('searchbox', { name: '搜索模型' }).click()
			await dialog.getByRole('searchbox').fill('text')
			await expect(dialog.getByRole('checkbox')).toHaveCount(1)
			await shot('settings-providers-fetch')
			await dialog.getByRole('button', { name: /添加所选/ }).click()
			await expect(dialog).toHaveCount(0)
			const imported = (await config()).providers[0].models
			expect(imported.map((m) => m.name).sort()).toEqual([
				'w4-image-model',
				'w4-text-model',
			])
			expect(imported.find((m) => m.name === 'w4-text-model')).toMatchObject({
				contextWindow: 262144,
				maxOutputTokens: 65536,
			})
			await expect(form).toContainText('上下文 256K')
			await expect(form).toContainText('最大输出 64K')
			await button('编辑模型')
				.nth(imported.findIndex((m) => m.name === 'w4-text-model'))
				.click()
			await expect(dialog.getByLabel('接口模型名')).toHaveValue('w4-text-model')
			const beforeCorrection = await config()
			await modelName.fill('w4-text.model')
			await expect(missing).toBeVisible()
			await dialog.getByLabel('上下文长度').fill('128000')
			await dialog.getByRole('button', { name: '确定' }).click()
			await expect(dialog).toHaveCount(0)
			await expect(form.getByText('供应商未列出')).toBeVisible()
			await button('编辑模型')
				.nth(imported.findIndex((m) => m.name === 'w4-text-model'))
				.click()
			const requestCount = server.requests.length
			await expect(dialog.getByText('建议名称：w4-text-model')).toBeVisible()
			await expect(modelName).toHaveValue('w4-text.model')
			await shot('settings-model-suggestion')
			await correct.click()
			await expect(modelName).toHaveValue('w4-text-model')
			await expect(missing).toHaveCount(0)
			expect(server.requests).toHaveLength(requestCount)
			await expect(dialog.getByLabel('上下文长度')).toHaveValue('128000')
			await dialog.getByRole('switch', { name: '识图' }).click()
			await dialog.getByLabel('最大输出').fill('4096')
			const advanced = dialog.getByRole('button', { name: '高级设置' })
			await expect(advanced).toHaveAttribute('aria-expanded', 'false')
			await advanced.click()
			await dialog.getByRole('checkbox', { name: '最高', exact: true }).check()
			await shot('settings-model-advanced')
			await expect(
				dialog.getByRole('checkbox', { name: '低', exact: true }),
			).toBeChecked()
			await dialog.getByRole('button', { name: '确定' }).click()
			await expect(dialog).toHaveCount(0)
			expect((await config()).assignments).toEqual(beforeCorrection.assignments)
			await expect(form.getByText('供应商未列出')).toHaveCount(0)
			await button('编辑模型')
				.nth(imported.findIndex((m) => m.name === 'w4-image-model'))
				.click()
			await expect(dialog.getByLabel('接口模型名')).toHaveValue(
				'w4-image-model',
			)
			await dialog.getByRole('tab', { name: '图片' }).click()
			await dialog.getByRole('button', { name: '确定' }).click()
			await expect(dialog).toHaveCount(0)
			await add('灯塔')
			await button('手动添加模型').click()
			await dialog.getByLabel('接口模型名').fill('w4-text-model')
			await dialog.getByLabel('显示名称').fill('灯塔文字')
			await dialog.getByLabel('上下文长度').fill('128000')
			await dialog.getByLabel('最大输出').fill('4096')
			await dialog.getByRole('button', { name: '确定' }).click()
			await expect(dialog).toHaveCount(0)
			await settings
				.getByTestId('provider-list')
				.getByRole('button', { name: /青空/ })
				.click()
			await expect(form).toContainText('识图')
			await expect(form).not.toContainText(/云端|兼容模式|offline-replaced/)
			await shot('settings-providers')
			await tab('角色模型').click()
			const slot = (value: string) => page.getByTestId('slot-' + value)
			await expect(
				slot('visual').getByRole('option', { name: /灯塔文字/ }),
			).toBeDisabled()
			await expect(slot('visual')).toContainText('需要识图能力')
			for (const [key, value] of Object.entries({
				fast: '青空 · w4-text-model',
				main: '灯塔 · 灯塔文字',
				writing: '灯塔 · 灯塔文字',
				visual: '青空 · w4-text-model',
				image: '青空 · w4-image-model',
			}))
				await slot(key)
					.getByRole('combobox', { name: /^(快速|主|写作|视觉|图片)模型$/ })
					.selectOption({ label: value })
			await expect(slot('image').getByRole('combobox')).toHaveCount(1)
			const thinking = slot('fast').getByRole('combobox', {
				name: '快速模型 · 思考量',
			})
			await thinking.selectOption('max')
			await expect(thinking.locator('option:checked')).toContainText('最高')
			await slot('main')
				.getByRole('combobox', { name: '主模型 · 思考量' })
				.selectOption('off')
			await save()
			const c = await config()
			expect(c.providers).toHaveLength(2)
			expect(
				c.providers[0].models.find((m) => m.name === 'w4-text-model'),
			).toMatchObject({
				contextWindow: 128000,
				maxOutputTokens: 4096,
				vision: true,
				thinkingLevels: expect.arrayContaining(['max']),
			})
			const image = c.providers[0].models.find(
				(m) => m.name === 'w4-image-model',
			)
			expect(image).toMatchObject({ kind: 'image' })
			expect(image).not.toHaveProperty('contextWindow')
			expect(image).not.toHaveProperty('thinkingLevels')
			expect(c.assignments).toMatchObject({
				fast: { providerId: c.providers[0].id, thinkingLevel: 'max' },
				main: { providerId: c.providers[1].id, thinkingLevel: 'off' },
				writing: { providerId: c.providers[1].id },
				visual: { providerId: c.providers[0].id },
				image: { modelId: 'w4-image-model' },
			})
			for (const key of ['fast', 'main', 'writing', 'visual', 'image']) {
				await slot(key).getByRole('button', { name: '测试' }).click()
				await expect(slot(key)).toContainText('通过', { timeout: 30000 })
			}
			// W4 provides opaque landscape images. The real creator must reject those for the alpha probe.
			for (const status of [
				'文生图 · 通过',
				'透明底 · 不支持',
				'图片编辑 · 通过',
			])
				await expect(slot('image')).toContainText(status)
			expect(
				server.requests.filter((r) => r.roleHint === 'image'),
			).toHaveLength(3)
			expect(
				server.requests.some((r) => r.path.endsWith('/images/edits')),
			).toBe(true)
			await shot('settings-role-models')
			await page.goto(
				page.url().split('#')[0] +
					'#/settings/models?returnTo=/create&resume=1',
			)
			await expect(
				page.getByRole('heading', { name: '模型与供应商' }),
			).toBeVisible()
			await expect(button('返回新建作品')).toBeVisible()
			await page.getByRole('button', { name: '新建作品', exact: true }).click()
			await expect(page).toHaveURL(/#\/create\?resume=1$/)
		} finally {
			await server.close()
		}
	})
})

const localProvider = {
	id: 'local',
	name: '青空',
	apiKey: '',
	baseUrl: 'http://127.0.0.1:8110/v1',
	format: 'openai-completions',
	compat: 'auto',
} as const

test('92-3 · 改名重判图片能力，手选优先，不串图像参数', async () => {
	await withLibrary(async ({ page, shot }) => {
		await callCreator(page, 'config.update', {
			providers: [{ ...localProvider, models: [] }],
		})
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await page.getByTestId('nav-models').click()
		await page.getByRole('button', { name: '手动添加模型' }).click()
		const dialog = page.getByRole('dialog')
		const name = dialog.getByLabel('接口模型名')
		const sizes = dialog.getByRole('tablist', { name: '分辨率' })
		const edge = dialog.getByRole('tablist', { name: '最长边' })
		await name.fill('seedream-4-5')
		await expect(sizes.getByRole('tab')).toHaveText(['2K', '4K'])
		await sizes.getByRole('tab', { name: '4K' }).click()
		await shot('settings-seedream')
		await name.fill('gpt-image-2.6-sunburst')
		await expect(sizes).toHaveCount(0)
		await expect(edge).toBeVisible()
		await name.fill('nano-banana-2')
		await expect(edge).toHaveCount(0)
		await expect(dialog.getByText('图片质量')).toHaveCount(0)
		await expect(sizes.getByRole('tab')).toHaveText(['1K', '512px', '2K', '4K'])
		await expect(sizes.getByRole('tab', { name: '1K' })).toHaveAttribute(
			'aria-selected',
			'true',
		)
		await shot('settings-banana')
		await name.fill('gpt-4o')
		await expect(dialog.getByLabel('上下文长度')).toBeVisible()
		await dialog.getByRole('tab', { name: '图片' }).click()
		await expect(dialog.getByLabel('上下文长度')).toHaveCount(0)
		await name.fill('gpt-image-1')
		await expect(edge).toHaveCount(0)
		await name.fill('gpt-image-2')
		await edge.getByRole('tab', { name: '2048' }).click()
		await dialog.getByRole('tab', { name: '中', exact: true }).click()
		await shot('settings-gpt-image')
		await dialog.getByRole('button', { name: '确定' }).click()
		await expect(dialog).toHaveCount(0)
		const result = await callCreator(page, 'config.get', {})
		if ('configError' in result) throw new Error(result.configError.reason)
		const [image] = result.providers[0].models
		expect(image).toMatchObject({
			name: 'gpt-image-2',
			kind: 'image',
			family: 'openai',
			quality: 'medium',
			nativeMaxEdge: 2048,
		})
		expect(image).not.toHaveProperty('resolution')
		expect(image).not.toHaveProperty('contextWindow')
		await expect(page.getByTestId('settings-content')).toContainText(
			'长边上限 2048',
		)
	})
})

test('Messages：私有模型不提供无效档位，目录模型可以保存最高档', async () => {
	await withLibrary(async ({ page }) => {
		await callCreator(page, 'config.update', {
			providers: [
				{
					...localProvider,
					format: 'anthropic-messages',
					models: [
						{ id: 'private', name: 'private-text', kind: 'text' },
						{ id: 'opus', name: 'claude-opus-4-8', kind: 'text' },
					],
				},
			],
		})
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await page.getByTestId('nav-models').click()
		await page.getByRole('button', { name: '编辑模型' }).first().click()
		const dialog = page.getByRole('dialog')
		await dialog.getByRole('button', { name: '高级设置' }).click()
		for (const name of ['低', '中', '高'])
			await expect(
				dialog.getByRole('checkbox', { name, exact: true }),
			).toBeChecked()
		await expect(
			dialog.getByRole('checkbox', { name: /最高|极高/ }),
		).toHaveCount(0)
		await page.keyboard.press('Escape')
		await page.getByRole('tab', { name: '角色模型' }).click()
		const slot = page.getByTestId('slot-main')
		const model = slot.getByRole('combobox', { name: '主模型', exact: true })
		await model.selectOption({ label: 'private-text' })
		const picker = slot.getByRole('combobox', { name: '主模型 · 思考量' })
		await expect(picker.locator('option')).toHaveText([
			'思考量 · 自动',
			'思考量 · 关闭',
			'思考量 · 低',
			'思考量 · 中',
			'思考量 · 高',
		])
		await model.selectOption({ label: 'claude-opus-4-8' })
		await picker.selectOption('max')
		await page.getByRole('button', { name: '保存', exact: true }).click()
		await expect
			.poll(async () => {
				const config = await callCreator(page, 'config.get', {})
				if ('configError' in config) throw new Error(config.configError.reason)
				return config.assignments.main
			})
			.toEqual({ providerId: 'local', modelId: 'opus', thinkingLevel: 'max' })
	})
})

test('92-3 · 换模型清掉不支持的思考量', async () => {
	await withLibrary(async ({ page }) => {
		await callCreator(page, 'config.update', {
			providers: [
				{
					...localProvider,
					models: [
						{ id: 'old', name: '旧模型', kind: 'text' },
						{ id: 'new', name: '新模型', kind: 'text', thinkingLevels: [] },
					],
				},
			],
		})
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await page.getByTestId('nav-models').click()
		await page.getByRole('tab', { name: '角色模型' }).click()
		const slot = page.getByTestId('slot-main')
		const picker = slot.getByRole('combobox', { name: '主模型', exact: true })
		const thinking = slot.getByRole('combobox', { name: '主模型 · 思考量' })
		await picker.selectOption({ label: '旧模型' })
		await thinking.selectOption('high')
		await picker.selectOption({ label: '新模型' })
		await expect(thinking).toHaveCount(0)
		await page.getByRole('button', { name: '保存', exact: true }).click()
		await expect
			.poll(async () => {
				const result = await callCreator(page, 'config.get', {})
				if ('configError' in result) throw new Error(result.configError.reason)
				return result.assignments.main
			})
			.toEqual({ providerId: 'local', modelId: 'new' })
	})
})
