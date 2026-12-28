import { once } from 'node:events'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { expect, type Page, test } from '@playwright/test'
import sharp from 'sharp'
import { textSse } from '../fixtures/kernel-sse'
import { type LibraryWindow, withLibrary } from './support/library-window'
import { picture } from './support/pictures'
import { callCreator } from './support/project'
import { configureCrew, localCrew } from './support/studio'

const story = `第一章 序曲

车站里只剩下守夜人。
他合上手中的书。

第二章 雨巷

门后的日历已经泛黄。
阿凛停下脚步，问：“你听见钟声了吗？”
雨里传来一声钟响。
最后一班船驶出了港口。

第三章 长信

${'那一晚，他写下了每一盏熄灭的灯。'.repeat(90)}`

const button = (page: Page, name: string) =>
	page.getByRole('button', { name, exact: true })
async function chooseBook(
	{ root, page, pick }: LibraryWindow,
	format: 'txt' | 'md' = 'txt',
) {
	const path = join(root, `雨巷来信.${format}`)
	await writeFile(
		path,
		format === 'txt'
			? story
			: `---\ntitle: 雨巷来信\n---\n${story
					.replace(/^(第.章 .+)$/gm, '# $1')
					.replaceAll('。\n', '。\n\n')
					.replaceAll('”\n', '”\n\n')}`,
	)
	await button(page, '新建作品').first().click()
	await pick([path], () => page.getByText('拖入原文，或点击选择文件').click())
	await expect(page.getByRole('textbox', { name: '作品名称' })).toHaveValue(
		'雨巷来信',
	)
	await pick([join(root, '作品')], () => button(page, '选择文件夹').click())
	await expect(button(page, '先看样片')).toBeEnabled()
}

for (const format of ['txt', 'md'] as const) {
	test(`样片 · ${format} 选段、确认配图、采用并带入正式制作`, async () => {
		await withLibrary(async (ctx) => {
			const { page, shot } = ctx
			const release = Promise.withResolvers<void>()
			const images: string[] = []
			let turns = 0
			const [background, portrait, second] = await Promise.all(
				['harbor-pier', 'awu-standing', 'shenmo-standing'].map(
					async (name, index) => {
						const image = sharp(await picture(name))
						// Simulate the provider's transparent PNG output, not a local background-removal job.
						if (index)
							image
								.resize(708, 1280, {
									fit: 'contain',
									position: 'bottom',
									background: '#00000000',
								})
								.extend({
									top: 256,
									bottom: 0,
									left: 158,
									right: 158,
									background: '#00000000',
								})
						return (await image.png().toBuffer()).toString('base64')
					},
				),
			)
			const server = createServer(async (req, res) => {
				const body = await text(req)
				if (req.url?.includes('/images/')) {
					const index = images.push(body)
					if (index === 1) await release.promise
					if (format === 'txt' && index === 2) {
						res
							.writeHead(429, { 'content-type': 'application/json' })
							.end(JSON.stringify({ error: { message: 'rate limit' } }))
						return
					}
					if (format === 'txt' && index === 3) {
						res.destroy()
						return
					}
					const png = index === 1 ? background : index === 3 ? second : portrait
					res
						.writeHead(200, { 'content-type': 'application/json' })
						.end(JSON.stringify({ data: [{ b64_json: png }] }))
					return
				}
				turns++
				const notes = JSON.stringify(JSON.parse(body).messages[0]).includes(
					'Writer notes',
				)
				const response = textSse(
					notes
						? '备料笔记：阿凛听见钟声。'
						: [
								'scene 雨巷',
								'source p0002-p0003',
								'',
								'lin as 阿凛: 你听见钟声了吗？ #aaaa',
								'mei as 梅: 听见了。 #bbbb',
								': 雨里传来一声钟响。 #cccc',
							].join('\n'),
				)
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await response.text())
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			try {
				const address = server.address()
				if (!address || typeof address === 'string')
					throw new Error('无法打开本地样片服务')
				await configureCrew(page, `http://127.0.0.1:${address.port}`)
				await chooseBook(ctx, format)
				const click = (name: string) => button(page, name).click()
				await click('先看样片')
				const sample = page.getByTestId('sample-page')
				const stage = sample.getByTestId('sample-stage')
				const art = sample.getByTestId('sample-art')
				const combo = (name: string) => sample.getByRole('combobox', { name })
				await combo('章节').selectOption({ index: 1 })
				await expect(sample.getByTestId('sample-source')).toContainText(
					'门后的日历',
				)
				await combo('起始段落').selectOption('1')
				await combo('结束段落').selectOption('2')
				await click('生成样片')
				await expect(stage.locator('.nl-player-name')).toHaveText('阿凛')
				const { workId } = (await callCreator(page, 'library.list', {}))
					.works[0]
				const saved = () => callCreator(page, 'sample.open', { workId })
				await click('重新选段')
				await combo('结束段落').selectOption('1')
				await click('回看样片')
				await click('采用这版')
				await expect(sample).toContainText('正式制作会参考')
				const first = (await saved()).adopted
				expect(first?.sourceIds).toEqual(['p0002', 'p0003'])
				await click('配上画面')
				await expect(art).toContainText('本地离线模型 / 离线画面')
				const planned = await saved()
				expect(planned.adopted).toEqual(first)
				expect(planned.latest?.sampleId).not.toBe(first?.sampleId)
				await expect(button(page, '新画 3 张')).toBeInViewport({ ratio: 1 })
				await shot(`sample-${format}-planned`)
				await click('新画 3 张')
				const dialog = page.getByRole('dialog')
				await expect(dialog).toContainText('请求图片 3 次')
				await expect(dialog).toContainText('离线画面')
				await shot(`sample-${format}-confirm`)
				await click('取消')
				expect(images).toEqual([])
				await click('新画 3 张')
				await click('确认绘制')
				await expect(art).toContainText('绘制中')
				await expect(button(page, '采用这版')).toBeDisabled()
				await expect(button(page, '开始制作')).toBeDisabled()
				await shot(`sample-${format}-drawing`)
				if (format === 'txt') {
					await art.getByRole('button', { name: '停止' }).click()
					await expect(sample).toContainText('已停止发送')
				}
				release.resolve()
				if (format === 'txt') {
					await expect(art).toContainText('已画好')
					expect(images).toHaveLength(1)
					await click('开始制作')
					await expect(dialog).toContainText('未采用的图片')
					await click('取消')
					await click('新画 2 张')
					await expect(dialog).toContainText('直接使用：背景「雨巷」')
					await click('取消')
					await click('新画「阿凛」')
					await expect(dialog).toContainText('请求图片 1 次')
					await expect(dialog).toContainText('新画：人物「阿凛」')
					await expect(dialog).not.toContainText('人物「梅」')
					await click('确认绘制')
					await expect(art).toContainText('未画成')
					expect(images).toHaveLength(2)
					await click('新画 1 张')
					await expect(dialog).toContainText('新画：人物「梅」')
					await click('确认绘制')
					await expect(art).toContainText('结果待核实')
					await expect(button(page, '重画「梅」')).toHaveCount(0)
					await expect(stage.locator('.nl-player-name')).toHaveText('阿凛')
					await shot('sample-txt-partial')
					await click('采用这版')
					await expect(button(page, '继续配图')).toBeEnabled()
					const partial = await saved()
					expect(partial.adopted?.sampleId).toBe(planned.latest?.sampleId)
					await click('继续配图')
					await click('重画「阿凛」')
					await expect(dialog).toContainText('请求图片 1 次')
					await expect(dialog).not.toContainText('人物「梅」')
					expect(images).toHaveLength(3)
					await click('确认绘制')
				}
				const count = format === 'txt' ? 2 : 3
				await expect(button(page, '采用这版')).toBeEnabled()
				expect(images).toHaveLength(format === 'txt' ? 4 : 3)
				expect(
					(await saved()).latest?.art?.targets.map((item) => item.status),
				).toEqual(['ready', 'ready', format === 'txt' ? 'unknown' : 'ready'])
				await expect(art.locator('img')).toHaveCount(count)
				await expect(stage.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				await expect(sample.getByRole('alert')).toHaveCount(0)
				await shot(`sample-${format}-illustrated`)
				if (format === 'txt') {
					const supplemented = await saved()
					await click('丢弃样片')
					await click('丢弃')
					await click('回看样片')
					await expect(art).toContainText('待采用')
					const reopened = await saved()
					expect(reopened.latest?.sampleId).toBe(supplemented.adopted?.sampleId)
					expect(reopened.latest?.art?.targets[1]).toMatchObject({
						status: 'ready',
						drawn: true,
					})
					await click('继续配图')
					await expect(button(page, '采用这版')).toBeEnabled()
					const fork = await saved()
					expect(fork.adopted).toEqual(supplemented.adopted)
					expect(fork.latest?.sampleId).not.toBe(fork.adopted?.sampleId)
					expect(fork.latest?.art?.targets[1].cachePath).toBe(
						supplemented.latest?.art?.targets[1].cachePath,
					)
					expect(images).toHaveLength(4)
				}
				const draft = (await saved()).latest
				const ready =
					draft?.art?.targets.filter((item) => item.status === 'ready') ?? []
				expect(ready).toHaveLength(count)
				await click('采用这版')
				await expect(button(page, '开始制作')).toHaveClass(/primary/)
				await expect(button(page, '开始制作')).toBeEnabled()
				await sample.getByRole('button', { name: '书库', exact: true }).click()
				await button(page, '雨巷来信').first().click()
				await page.getByTestId('open-studio').click()
				await click('先看样片')
				await expect(art.getByText('可复用', { exact: true })).toHaveCount(
					count,
				)
				await expect(
					art.getByRole('button', { name: /新画|重画/ }),
				).toHaveCount(0)
				expect((await saved()).adopted?.sampleId).toBe(draft?.sampleId)
				await shot(`sample-${format}-adopted`)
				expect(turns).toBe(2)
				expect(images).toHaveLength(format === 'txt' ? 4 : 3)
				const crew = await localCrew(page)
				try {
					await click('开始制作')
					await expect(page).toHaveURL(/#\/studio$/)
					await callCreator(page, 'crew.stop', { workId })
					for (const item of ready) {
						const formal = await callCreator(page, 'production.resolveAsset', {
							workId,
							assetId: item.assetId,
						})
						expect(formal?.cachePath && basename(formal.cachePath)).toBe(
							basename(item.cachePath ?? ''),
						)
					}
					expect(
						crew.requests.filter((request) => request.roleHint === 'image'),
					).toEqual([])
				} finally {
					await crew.close()
				}
			} finally {
				release.resolve()
				server.closeAllConnections()
				await server[Symbol.asyncDispose]()
			}
		})
	})
}

test('样片 · 仍能直接导入并开始制作', async () => {
	await withLibrary(async (ctx) => {
		const { page } = ctx
		const crew = await localCrew(page)
		try {
			await chooseBook(ctx)
			await button(page, '开始制作').click()
			await expect(page).toHaveURL(/#\/studio$/)
			const { works } = await callCreator(page, 'library.list', {})
			expect(works).toHaveLength(1)
			const workId = works[0].workId
			await callCreator(page, 'crew.stop', { workId })
			expect(
				(await callCreator(page, 'sample.open', { workId })).latest,
			).toBeNull()
		} finally {
			await crew.close()
		}
	})
})

test('样片 · 模型拒绝时显示安全的原因，可前往设置并保留选段', async () => {
	await withLibrary(async (ctx) => {
		const { page } = ctx
		const server = createServer((req, res) => {
			req.resume()
			if (req.url === '/v1/models') {
				res.writeHead(403).end()
				return
			}
			res.writeHead(400, { 'content-type': 'application/json' }).end(
				JSON.stringify({
					error: {
						message:
							'Unknown model: w4-text-model; access_token=opaque123 https://private.test/sk-private',
						request: 'hidden-prompt',
					},
				}),
			)
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('无法打开本地样片服务')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			await chooseBook(ctx)
			await button(page, '先看样片').click()
			const sample = page.getByTestId('sample-page')
			await sample
				.getByRole('combobox', { name: '章节' })
				.selectOption({ index: 1 })
			await sample.getByRole('combobox', { name: '起始段落' }).selectOption('2')
			await sample.getByRole('combobox', { name: '结束段落' }).selectOption('2')
			await button(page, '生成样片').click()
			const alert = sample.getByRole('alert')
			await expect(alert).toContainText('Unknown model: w4-text-model')
			await expect(alert).toContainText('核对模型 ID')
			await expect(alert).not.toContainText(
				/private|hidden-prompt|https|access_token|opaque123/,
			)
			await alert.getByRole('button', { name: '前往模型设置' }).click()
			await expect(
				page.getByRole('heading', { name: '模型与供应商' }),
			).toBeVisible()
			await expect(page.getByRole('dialog')).toHaveCount(0)
			await expect(page.getByLabel('接口地址')).toBeEditable()
			await button(page, '从接口获取').click()
			await expect(
				page.getByText('未能获取模型列表，可手动添加模型。'),
			).toBeVisible()
			await expect(button(page, '手动添加模型')).toBeEnabled()
			await expect(button(page, '连接正常')).toHaveCount(0)
			await button(page, '先看样片').click()
			await expect(sample.getByTestId('sample-source')).toHaveText(
				'雨里传来一声钟响。',
			)
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
})

test('样片 · 无模型也能看原文，设置返回后保留选段', async () => {
	await withLibrary(async (ctx) => {
		const { page, shot } = ctx
		await chooseBook(ctx)
		await button(page, '先看样片').click()
		const sample = page.getByTestId('sample-page')
		const original = sample.getByTestId('sample-source')
		await sample
			.getByRole('combobox', { name: '章节' })
			.selectOption({ index: 2 })
		await expect(original).toContainText('熄灭的灯')
		for (const label of ['起始段落', '结束段落']) {
			const option = sample
				.getByRole('combobox', { name: label })
				.locator('option:checked')
			await expect(option).toHaveText(/^1 · 那一晚.*…$/u)
		}
		await original.evaluate((el) => {
			el.scrollTop = (el.scrollHeight - el.clientHeight) / 2
		})
		expect(await original.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
		await shot('sample-long')
		await sample
			.getByRole('combobox', { name: '章节' })
			.selectOption({ index: 1 })
		await expect(original).toContainText('门后的日历')
		await sample.getByRole('combobox', { name: '起始段落' }).selectOption('2')
		await sample.getByRole('combobox', { name: '结束段落' }).selectOption('2')
		await expect(original).toHaveText('雨里传来一声钟响。')
		await button(page, '前往模型设置').click()
		await expect(
			page.getByRole('heading', { name: '模型与供应商' }),
		).toBeVisible()
		const dialog = page.getByRole('dialog', { name: '添加供应商' })
		const address = dialog.getByLabel('接口地址')
		await expect(address).toBeFocused()
		await shot('sample-model-return')
		await address.fill('https://user:example@demo.invalid:8443/api/v1?x=1')
		await expect(dialog.getByLabel('供应商名称')).toHaveValue('demo.invalid')
		await dialog.getByLabel('API 密钥').fill('local-test')
		await expect(button(page, '保存并获取列表')).toBeDisabled()
		await dialog.getByLabel('文字模型 ID').fill('reader')
		await expect(button(page, '保存并返回样片')).toBeDisabled()
		await dialog.getByLabel('供应商名称').fill('自选名称')
		await address.fill('http://localhost/v1')
		await expect(dialog.getByLabel('供应商名称')).toHaveValue('自选名称')
		await page.keyboard.press('Escape')
		await expect(dialog).toHaveCount(0)
		await expect(button(page, '返回样片')).toBeVisible()
		const crew = await localCrew(page)
		try {
			await button(page, '返回样片').press('Enter')
			await expect(original).toHaveText('雨里传来一声钟响。')
			await expect(button(page, '生成样片')).toBeEnabled()
			const { works } = await callCreator(page, 'library.list', {})
			expect(works).toHaveLength(1)
			expect(
				(await callCreator(page, 'crew.overview', { workId: works[0].workId }))
					.status,
			).toBe('idle')
			expect(crew.requests).toEqual([])
		} finally {
			await crew.close()
		}
	})
})

for (const explicit of [true, false]) {
	test(`样片 · 首个供应商${explicit ? '直接填模型，保存失败后重试返回选段' : '留空获取列表，拒绝后可手动添加'}`, async () => {
		await withLibrary(async (ctx) => {
			const { page, root } = ctx
			const requests: string[] = []
			const server = createServer((req, res) => {
				requests.push(`${req.method} ${req.url}`)
				req.resume()
				res.writeHead(403).end()
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			try {
				const address = server.address()
				if (!address || typeof address === 'string')
					throw new Error('无法打开本地样片服务')
				await chooseBook(ctx)
				await button(page, '先看样片').click()
				const sample = page.getByTestId('sample-page')
				await sample
					.getByRole('combobox', { name: '章节' })
					.selectOption({ index: 1 })
				await sample
					.getByRole('combobox', { name: '起始段落' })
					.selectOption('2')
				await sample
					.getByRole('combobox', { name: '结束段落' })
					.selectOption('2')
				await button(page, '前往模型设置').click()
				const dialog = page.getByRole('dialog', { name: '添加供应商' })
				const url = dialog.getByLabel('接口地址')
				await expect(url).toBeFocused()
				await url.fill(`http://127.0.0.1:${address.port}/v1`)
				await url.press('Tab')
				const key = dialog.getByLabel('API 密钥')
				await expect(key).toBeFocused()
				const model = dialog.getByLabel('文字模型 ID')
				if (explicit) await model.fill('  w4-text-model  ')
				const save = button(
					page,
					explicit ? '保存并返回样片' : '保存并获取列表',
				)
				await expect(save).toBeDisabled()
				await key.fill('offline-only')
				if (!explicit) {
					await save.click()
					await expect(
						page.getByText('未能获取模型列表，可手动添加模型。'),
					).toBeVisible()
					await button(page, '手动添加模型').click()
					await expect(page.getByLabel('接口模型名')).toBeEditable()
					expect(requests).toEqual(['GET /v1/models'])
					return
				}
				// 让真实配置写入失败，恢复文件后在同一张表单重试。
				const file = join(root, 'profile', 'config.json')
				const previous = await readFile(file).catch(
					(error: NodeJS.ErrnoException) => {
						if (error.code !== 'ENOENT') throw error
					},
				)
				await writeFile(file, '{')
				await save.click()
				await expect(
					page.getByRole('status').filter({ hasText: /配置/ }),
				).toBeVisible()
				await expect(model).toHaveValue('  w4-text-model  ')
				if (previous) await writeFile(file, previous)
				else await rm(file)
				await save.press('Enter')
				await expect(sample.getByTestId('sample-source')).toHaveText(
					'雨里传来一声钟响。',
				)
				await expect(button(page, '生成样片')).toBeEnabled()
				await expect(sample).toContainText('费用以供应商为准')
				const config = await callCreator(page, 'config.get', {})
				if ('configError' in config) throw new Error('无法读取配置')
				const [provider] = config.providers
				expect(provider.name).toBe('127.0.0.1')
				expect(provider.models).toMatchObject([
					{ name: 'w4-text-model', kind: 'text' },
				])
				for (const slot of ['main', 'writing', 'fast'] as const)
					expect(config.assignments[slot]).toEqual({
						providerId: provider.id,
						modelId: provider.models[0].id,
					})
				expect(requests).toEqual([])
			} finally {
				server.closeAllConnections()
				await server[Symbol.asyncDispose]()
			}
		})
	})
}

test('样片 · 先选段再请求，取消、换段、回看、丢弃与明确采用', async () => {
	await withLibrary(async (ctx) => {
		const { page, shot } = ctx
		const requests: string[] = []
		const reached = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const finishWriting = Promise.withResolvers<void>()
		const server = createServer(async (req, res) => {
			const body = await text(req)
			requests.push(body)
			if (requests.length === 1) {
				reached.resolve()
				await release.promise
			}
			const notes = JSON.stringify(JSON.parse(body).messages?.[0]).includes(
				'Writer notes',
			)
			if (!notes) await finishWriting.promise
			const short = !body.includes('雨里传来一声钟响')
			const response = textSse(
				notes
					? '备料笔记：阿凛在雨中停下脚步。'
					: [
							'scene 雨巷',
							short ? 'source p0002-p0002' : 'source p0002-p0003',
							'',
							'lin as 阿凛: 你听见钟声了吗？ #aaaa',
							...(short ? [] : [': 雨里传来一声钟响。 #bbbb']),
						].join('\n'),
			)
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			res.end(await response.text())
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('未能打开本地文字模型')
			const override = { providerId: 'chapter', modelId: 'chapter-writer' }
			await callCreator(page, 'config.update', {
				providers: [
					{
						id: override.providerId,
						name: '章节专用',
						format: 'openai-completions',
						compat: 'openai',
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						apiKey: 'local-w4',
						models: [
							{
								id: 'regular',
								name: '默认编剧',
								kind: 'text',
								vision: true,
								contextWindow: 128000,
								maxOutputTokens: 4096,
							},
							{
								id: override.modelId,
								name: '选段模型',
								kind: 'text',
								vision: true,
								contextWindow: 128000,
								maxOutputTokens: 4096,
							},
						],
					},
				],
				assignments: {
					fast: override,
					main: override,
					writing: { providerId: override.providerId, modelId: 'regular' },
					visual: override,
					image: null,
				},
			})
			await chooseBook(ctx)
			await shot('sample-import')
			const click = (name: string) => button(page, name).click()
			await click('先看样片')
			const sample = page.getByTestId('sample-page')
			const combo = (name: string) => sample.getByRole('combobox', { name })
			await expect(combo('章节')).toBeEnabled()
			const workId = (await callCreator(page, 'library.list', {})).works[0]
				.workId
			const selectedChapter = (
				await callCreator(page, 'sample.open', { workId })
			).chapters[1]
			await expect(sample).toContainText('章节专用 / 默认编剧')
			const bindChapter = (enabled: boolean) =>
				callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'chapter',
					scopeId: selectedChapter.chapterId,
					steps: [
						{
							stepId: 'chapter_write',
							role: 'writer',
							enabled,
							gate: 'auto',
							modelBinding: override,
						},
					],
				})
			await bindChapter(false)
			await combo('章节').selectOption({ index: 1 })
			const original = sample.getByTestId('sample-source')
			await expect(original).toContainText('门后的日历')
			await combo('起始段落').selectOption('1')
			await combo('结束段落').selectOption('2')
			await expect(original).toContainText('雨里传来一声钟响')
			await expect(original).not.toContainText(/日历|最后一班船/)
			await expect(sample).toContainText('图片 0 次')
			await expect(sample).toContainText('章节专用 / 选段模型')
			await shot('sample-selection')
			const { works } = await callCreator(page, 'library.list', {})
			expect(works).toHaveLength(1)
			const saved = () => callCreator(page, 'sample.open', { workId })
			expect(requests).toEqual([])
			await click('生成样片')
			await reached.promise
			await expect(sample.getByRole('status')).toContainText('正在备料')
			await shot('sample-preparing')
			await click('取消')
			await expect(sample).toContainText('已取消')
			release.resolve()
			expect((await saved()).latest).toBeNull()
			await click('生成样片')
			await expect(sample.getByRole('status')).toContainText('正在写稿')
			await shot('sample-writing')
			finishWriting.resolve()
			const stage = sample.getByTestId('sample-stage')
			const alias = stage.locator('.nl-player-name')
			await expect(alias).toHaveText('阿凛')
			await expect(stage.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await shot('sample-playing')
			await stage.click()
			await expect(stage.locator('.nl-player-text')).toContainText(
				'雨里传来一声钟响',
			)
			await expect(stage.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await click('下一句')
			await expect(stage).toContainText('样片结束')
			await shot('sample-end')
			await click('重新播放')
			await expect(alias).toHaveText('阿凛')
			const first = await saved()
			expect(first.latest?.sourceIds).toEqual(['p0002', 'p0003'])
			expect(first.adopted).toBeNull()
			await click('重新选段')
			await combo('结束段落').selectOption('1')
			await expect(original).not.toContainText('雨里传来一声钟响')
			await click('回看样片')
			await expect(alias).toHaveText('阿凛')
			await click('丢弃样片')
			await click('取消')
			expect((await saved()).latest?.sampleId).toBe(first.latest?.sampleId)
			await click('丢弃样片')
			await click('丢弃')
			await expect(combo('章节')).toBeEnabled()
			expect((await saved()).latest).toBeNull()
			await bindChapter(true)
			await combo('章节').selectOption({ index: 1 })
			await expect(original).toContainText('门后的日历')
			await expect(sample).toContainText('章节专用 / 选段模型')
			await combo('起始段落').selectOption('1')
			await combo('结束段落').selectOption('1')
			await click('生成样片')
			await expect(alias).toHaveText('阿凛')
			const second = await saved()
			expect(second.latest?.sampleId).not.toEqual(first.latest?.sampleId)
			expect(second.latest?.sourceIds).toEqual(['p0002'])
			expect(second.adopted).toBeNull()
			await sample.getByRole('button', { name: '书库', exact: true }).click()
			await button(page, '雨巷来信').first().click()
			await page.getByTestId('open-studio').click()
			await click('先看样片')
			await expect(alias).toHaveText('阿凛')
			await click('采用这版')
			await expect(
				sample.getByRole('status').filter({ hasText: '正式制作会参考' }),
			).toBeVisible()
			await expect(button(page, '开始制作')).toHaveClass(/primary/)
			await expect(page.getByText('已中断', { exact: true })).toHaveCount(0)
			expect((await saved()).adopted?.sampleId).toEqual(second.latest?.sampleId)
			await shot('sample-adopted')
			expect(requests).toHaveLength(5)
			for (const body of requests) {
				expect(JSON.parse(body).model).toBe('选段模型')
				expect(body).toContain('你听见钟声了吗')
				expect(body).not.toMatch(/守夜人|门后的日历|最后一班船/)
			}
			for (const body of requests.slice(-2))
				expect(body).not.toContain('雨里传来一声钟响')
			expect((await callCreator(page, 'library.list', {})).works).toHaveLength(
				1,
			)
			const status = await callCreator(page, 'production.playerStatus', {
				workId,
			})
			expect(status.chapters.some((ch) => ch.published)).toBe(false)
			await callCreator(page, 'workflow.applyPreset', {
				workId,
				scopeKind: 'chapter',
				scopeId: selectedChapter.chapterId,
				preset: 'default',
			})
			const crew = await localCrew(page)
			try {
				await click('开始制作')
				await expect(page).toHaveURL(/#\/studio$/)
				await callCreator(page, 'crew.stop', { workId })
			} finally {
				await crew.close()
			}
		} finally {
			release.resolve()
			finishWriting.resolve()
			server.closeAllConnections()
			await server[Symbol.asyncDispose]()
		}
	})
})
