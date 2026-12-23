import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, test } from '@playwright/test'
import { startW4OfflineModelServer } from '../e2e/support/agent-crew-w4-mock-server'
import {
	documentXml,
	paragraph,
	syntheticDocx,
} from '../fixtures/source/docx/synthetic'
import { journeyEpub } from '../fixtures/source/polish-journey'
import { withLibrary } from './support/library-window'
import { callCreator, createV8Project } from './support/project'

test('R:597–598 C05–06 S09/S11/S12 · 五格式、图数、编码、顺序、配置回跳与建档', async () => {
	await withLibrary(async ({ root, page, pick, shot }) => {
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const tab = (name: string) => page.getByRole('tab', { name, exact: true })
		const path = async (name: string, data: Uint8Array | string) => {
			const file = join(root, name)
			await writeFile(file, data)
			return file
		}
		const pdf = (name: string) =>
			resolve('tests/fixtures/source/pdf', `${name}.pdf`)
		const source = await path('雨夜.txt', '第一章 雨夜\n\n灯下，雨声渐远。')
		const md = await path(
			'庭院.md',
			'---\ntitle: 庭院\nauthor: 雨\nlang: ja\n---\n# 雨夜\n正文。',
		)
		const doc = await path(
			'风.docx',
			await syntheticDocx({
				'word/document.xml': documentXml(paragraph('灯下，雨声渐远。')),
			}),
		)
		const epub = await path(
			'海边.epub',
			await syntheticDocx({
				'META-INF/container.xml':
					'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
				'book.opf':
					'<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>海边</dc:title><dc:creator>云</dc:creator><dc:language>zh-CN</dc:language></metadata><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="body"/></spine></package>',
				'body.xhtml':
					'<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章 海边</h1><p>灯下，雨声渐远。</p></body></html>',
			}),
		)
		const illustrated = await path('旅程.epub', await journeyEpub())
		const ambiguous = await path('北港.txt', Buffer.from('a4a4', 'hex'))
		await page.evaluate(() => {
			location.hash = '/create'
		})
		const form = page.getByTestId('create-page')
		const choose = (...files: string[]) =>
			pick(files, () => page.getByText('拖入原文，或点击选择文件').click())
		const title = page.getByRole('textbox', { name: '作品名称' })
		await expect(form.getByRole('heading', { name: '原文' })).toBeVisible()
		await expect(
			form.locator('[data-tile-variant="style"]').first(),
		).toHaveAttribute('data-selected', 'true')
		await expect(form.locator('[data-tile-variant="style"]').first()).toHaveCSS(
			'width',
			'120px',
		)
		await expect(form.locator('[data-tile-variant="style"]').first()).toHaveCSS(
			'height',
			'90px',
		)
		await expect(form).not.toContainText('总字数')
		await expect(tab('均衡')).toHaveAttribute('aria-selected', 'true')
		await expect(tab('精修')).toBeVisible()
		await shot('import')
		await choose(ambiguous)
		await expect(form).toContainText('选择能正确显示原文的编码')
		await expect(title).toHaveCount(0)
		await shot('import-encoding')
		await form.getByRole('button', { name: /BIG5/ }).click()
		await expect(form).toContainText('TXT · BIG5')
		await button('移除').click()
		await choose(pdf('image-only'))
		await expect(form.getByRole('alert')).toContainText('没有可复制的文字')
		await expect(button('开始制作')).toBeDisabled()
		await button('移除').click()
		for (const [file, text] of [
			[doc, 'DOCX ·'],
			[pdf('sparse-folios'), 'PDF ·'],
			[epub, '0 张插图'],
			[illustrated, '2 张插图'],
		]) {
			await choose(file)
			await expect(form).toContainText(text)
			if (file === epub) await expect(form).toContainText('云')
			await expect(title).toBeVisible()
			await button('移除').click()
		}
		await choose(source, md, doc)
		await expect(form).toContainText('Markdown ·')
		await expect(form).toContainText('日语 · 雨')
		await expect(button('移除')).toHaveCount(3)
		await button('移除').last().click()
		await expect(button('移除')).toHaveCount(2)
		await expect(title).toHaveValue('雨夜')
		await button('拖动排序').last().press('Alt+ArrowUp')
		await expect(title).toHaveValue('庭院')
		await form.getByRole('button', { name: /张插图/ }).click()
		await expect(form).toContainText('第一章 雨夜')
		await form.getByRole('button', { name: /张插图/ }).click()
		await pick([join(root, '作品')], () => button('选择文件夹').click())
		await title.fill('雨夜的庭院')
		await tab('精简').click()
		await tab('全自动').click()
		await form.getByRole('combobox', { name: '目标语言' }).selectOption('ja')
		await page.getByText('新建系列', { exact: true }).click()
		await page.getByRole('textbox', { name: '系列名称' }).fill('花园记事')
		await form.getByRole('textbox', { name: '改编要求' }).fill('保留开场')
		await shot('import-detected')
		await button('开始制作').click()
		await expect(page).toHaveURL(
			/#\/settings\/models\?returnTo=\/create&resume=1$/,
		)
		await expect(
			page.getByRole('heading', { name: '模型与供应商' }),
		).toBeVisible()
		expect((await callCreator(page, 'library.list', {})).works).toHaveLength(0)
		const server = await startW4OfflineModelServer()
		try {
			const urls = {
				text: `${server.baseUrl}/v1`,
				image: `${server.baseUrl}/v1`,
			}
			const text = { providerId: 'v8-offline', modelId: 'w4-text-model' }
			const image = {
				providerId: 'v8-offline-images',
				modelId: 'w4-image-model',
			}
			await callCreator(page, 'config.update', {
				providers: [
					{
						id: text.providerId,
						name: '离线模型',
						format: 'openai-completions',
						compat: 'openai',
						baseUrl: urls.text,
						apiKey: 'v8-offline',
						models: [
							{
								id: text.modelId,
								name: text.modelId,
								kind: 'text',
								vision: true,
								contextWindow: 128_000,
								maxOutputTokens: 4096,
							},
						],
					},
					{
						id: image.providerId,
						name: '离线图片',
						format: 'openai-completions',
						compat: 'openai',
						baseUrl: urls.image,
						apiKey: 'v8-offline',
						models: [
							{
								id: image.modelId,
								name: image.modelId,
								kind: 'image',
								quality: 'high',
								nativeMaxEdge: 1536,
								family: 'openai',
							},
						],
					},
				],
				assignments: {
					fast: text,
					main: text,
					writing: text,
					visual: text,
					image,
				},
			})

			await button('新建作品').click()
			await expect(title).toHaveValue('雨夜的庭院')
			await expect(tab('精简')).toHaveAttribute('aria-selected', 'true')
			await expect(tab('全自动')).toHaveAttribute('aria-selected', 'true')
			await expect(
				form.getByRole('combobox', { name: '目标语言' }),
			).toHaveValue('ja')
			await expect(form.getByRole('textbox', { name: '系列名称' })).toHaveValue(
				'花园记事',
			)
			await expect(form.getByRole('textbox', { name: '改编要求' })).toHaveValue(
				'保留开场',
			)
			await page.evaluate(() => {
				const phases: string[] = []
				window.novelive.on('event', ({ event }) => {
					if (event.type === 'import.progress') {
						phases.push(event.payload.stage)
						sessionStorage.setItem('stages', phases.join(','))
					}
				})
			})
			await button('开始制作').click()
			// 导入后直接进这部作品的制作台。
			await expect(page).toHaveURL(/#\/studio$/)
			expect(
				await page.evaluate(() => sessionStorage.getItem('stages')),
			).toContain('build')
			const list = await callCreator(page, 'library.list', {})
			const book = list.works.find((w) => w.title === '雨夜的庭院')
			if (!book) throw new Error('作品未按名称保存')
			expect(book.project?.seriesTitle).toBe('花园记事')
			const saved = await callCreator(page, 'workSettings.get', {
				workId: book.workId,
			})
			expect(saved.settings).toMatchObject({
				adaptation: 'condensed',
				language: 'ja',
				requirements: '保留开场',
			})
			await callCreator(page, 'crew.stop', { workId: book.workId })
			// The same original can be imported as a new work. The existing identity and chapter order must survive.
			const initialSeries = await callCreator(page, 'crew.series', {
				workId: book.workId,
			})
			await page.evaluate(() => {
				location.hash = '#/'
			})
			await button('新建作品').click()
			await choose(epub)
			await expect(title).toHaveValue('海边')
			await page.getByText('加入已有系列', { exact: true }).click()
			const dialog = page.getByRole('dialog')
			await expect(dialog).toContainText('花园记事')
			await dialog.getByText('确定').click()
			const order = page.getByRole('combobox', { name: '阅读顺序' })
			await order.selectOption('2')
			await button('开始制作').click()
			// 导入后直接进这部作品的制作台。
			await expect(page).toHaveURL(/#\/studio$/)
			const joined = await callCreator(page, 'crew.series', {
				workId: book.workId,
			})
			expect(joined.totals.volumes).toBe(initialSeries.totals.volumes + 1)
			expect(joined.volumes[1].works[0].title).toBe('海边')
			expect(joined.volumes[0].works[0].workId).toBe(book.workId)
			await callCreator(page, 'crew.stop', {
				workId: joined.volumes[1].works[0].workId,
			})
		} finally {
			await server.close()
		}
	})
})

test('C03/C04 S11 · 按卷、顺位、共用角色与工程定位', async () => {
	await withLibrary(async ({ page, root, shot, pick }) => {
		const fixture = await createV8Project(page, root)
		const view = await callCreator(page, 'crew.series', {
			workId: fixture.workId,
		})
		await page.getByRole('button', { name: /系列总览 ·/ }).click()
		await expect(page.getByText('共用角色', { exact: true })).toBeVisible()
		expect(view.totals).toMatchObject({ works: 2, volumes: 2 })
		await expect(page.getByText('还没有角色设定')).toBeVisible()
		let workOrder = 0
		for (const volume of view.volumes) {
			for (const work of volume.works) {
				workOrder += 1
				await expect(
					page.getByText(`${volume.title} · 第 ${workOrder} 部`),
				).toBeVisible()
				await expect(page.getByText(work.title).first()).toBeVisible()
			}
		}
		await shot('series')
		await page.getByText('加入一部作品').click()
		await expect(page.getByRole('textbox', { name: '工程位置' })).toHaveValue(
			fixture.projectDir,
		)
		await page.getByText('加入已有系列', { exact: true }).click()
		const dialog = page.getByRole('dialog')
		await expect(dialog).toContainText('第二卷 海港灯影')
		await expect(dialog).toContainText('还没有角色设定')
		await expect(dialog.getByRole('button', { name: '搜索' })).toHaveCount(0)
		await shot('import-series')
		await pick([root], () => dialog.getByText('选择已有工程').click())
		await expect(dialog.getByRole('alert')).toContainText('未找到有效工程')
		await pick([fixture.projectDir], () =>
			dialog.getByText('选择已有工程').click(),
		)
		await dialog.getByText('确定').click()
		const order = page.getByRole('combobox', { name: '阅读顺序' })
		await expect(order).toHaveValue('3')
		await order.selectOption('2')
		await expect(order).toHaveValue('2')
	})
})

test('R:598 · 中断实际解析后继续或放弃，识别阶段不落工程', async () => {
	await withLibrary(async ({ root, page, pick }) => {
		const path = join(root, '中断.txt')
		await writeFile(path, `第一章 起点\n\n${'日光落在窗台。\n\n'.repeat(5000)}`)
		await page.evaluate(() => {
			location.hash = '/create'
		})
		const cancel = async () => {
			await page.evaluate(() => {
				const observer = new MutationObserver(() => {
					const button = [...document.querySelectorAll('button')].find(
						(el) => el.textContent === '取消',
					)
					if (button) {
						observer.disconnect()
						button.click()
					}
				})
				observer.observe(document.body, { childList: true, subtree: true })
			})
			await pick([path], () =>
				page.getByText('拖入原文，或点击选择文件').click(),
			)
			await expect(page.getByText('已取消', { exact: false })).toBeVisible()
		}
		await cancel()
		await page.getByText('继续', { exact: true }).click()
		await expect(page.getByRole('textbox', { name: '作品名称' })).toHaveValue(
			'中断',
		)
		await page.getByRole('button', { name: '移除', exact: true }).click()
		await cancel()
		await page.getByRole('button', { name: '放弃' }).click()
		await expect(page.getByText('拖入原文，或点击选择文件')).toBeVisible()
		expect((await callCreator(page, 'library.list', {})).works).toHaveLength(0)
	})
})

test('C04 · 只有真实出场的系列角色计入统计，两个视图显示同一部数', async () => {
	await withLibrary(async ({ page, root, shot }) => {
		const { workId, projectDir } = await createV8Project(page, root)
		const initial = await callCreator(page, 'crew.series', { workId })
		// Write a small script into an isolated fixture, not a fabricated crew.series response.
		for (const id of ['alice', 'unseen']) {
			const path = join(
				projectDir,
				projectFiles.character({ level: 'series' }, id).path,
			)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(
				path,
				JSON.stringify({
					formatVersion,
					entries: [
						{
							id,
							name: id === 'alice' ? '提灯人' : '未登场',
							status: 'confirmed',
							aliases: [],
						},
					],
				}),
			)
		}
		for (const volume of initial.volumes) {
			const work = volume.works[0]
			const ref = {
				workId: work.workId,
				volumeId: volume.volumeId,
				chapterId: work.chapters[0].chapterId,
			}
			const chapter = join(projectDir, projectFiles.chapter(ref).path)
			const original = JSON.parse(await readFile(chapter, 'utf8'))
			await writeFile(
				chapter,
				JSON.stringify({ ...original, sceneIds: ['00000001'] }),
			)
			await writeFile(
				join(projectDir, projectFiles.scene(ref, '00000001')),
				'scene 夜\nsource p0001-p0001\n\nalice: 门边的钥匙。 #0001',
			)
		}
		const view = await callCreator(page, 'crew.series', { workId })
		expect(view.characters).toMatchObject([{ name: '提灯人', workCount: 2 }])
		await page.getByRole('button', { name: /系列总览 ·/ }).click()
		await expect(page.getByText('提灯人', { exact: true })).toBeVisible()
		await expect(page.getByText('出场 2 部')).toBeVisible()
		await expect(page.getByText('未登场')).toHaveCount(0)
		await shot('series-characters')
		await page.getByText('加入一部作品').click()
		await page.getByText('加入已有系列', { exact: true }).click()
		await expect(page.getByRole('dialog')).toContainText('出场 2 部')
	})
})
