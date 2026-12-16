import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { checkShareResponse } from '@novelive/creator/contract'
import { openPackage } from '@novelive/format/package/codec'
import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'
import {
	callCreator,
	createV8Project,
	publishV8Chapter,
} from './support/project'
import { localCrew } from './support/studio'

test('G4-7 / S09 · 缺模型直达设置，横幅、页头和 Esc 同路返回，区分新建和续填', async () => {
	await withLibrary(async ({ page, root, pick, shot }) => {
		await createV8Project(page, root)
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const form = page.getByTestId('create-page')
		const title = form.getByRole('textbox', { name: '作品名称' })
		const notes = form.getByRole('textbox', { name: '改编要求' })
		const target = form.getByRole('combobox', { name: '目标语言' })
		const modelPage = page.getByTestId('settings')
		const bookList = () => callCreator(page, 'library.list', {})
		const preflight = () => callCreator(page, 'config.preflight', {})
		expect((await preflight()).ok).toBe(false)
		await callCreator(page, 'config.update', {
			creationDefaults: {
				adaptation: 'faithful',
				language: 'ja',
				requirements: '保留章节标题',
			},
		})
		expect(await callCreator(page, 'config.get', {})).toMatchObject({
			creationDefaults: {
				adaptation: 'faithful',
				language: 'ja',
				requirements: '保留章节标题',
			},
		})
		await expect(page.getByTestId('library-book')).toHaveCount(2)
		const fresh = async () => {
			await button('新建作品').click()
			await expect(page).toHaveURL(/#\/settings\/models\?returnTo=\/create$/)
			await expect(
				modelPage.getByRole('heading', { name: '模型与供应商' }),
			).toBeVisible()
			await expect(form).toHaveCount(0)
		}
		await fresh()
		await expect(button('返回新建作品')).toBeVisible()
		await shot('g4-create-models')
		await page.keyboard.press('Escape')
		await expect(page).toHaveURL(/#\/create$/)
		await expect(target).toHaveValue('ja')
		await expect(notes).toHaveValue('保留章节标题')
		await expect(form.getByRole('tab', { name: '忠实' })).toHaveAttribute(
			'aria-selected',
			'true',
		)
		const path = join(root, '小满.txt')
		await writeFile(path, '第一章 小满\n\n她在风里打开了一封信。')
		await pick([path], () => form.getByText('拖入原文，或点击选择文件').click())
		await expect(title).toHaveValue('小满')
		await title.fill('风中的信')
		await notes.fill('保留信中的问句')
		await target.selectOption('zh-TW')
		await form.getByRole('tab', { name: '精简' }).click()
		await form.getByRole('tab', { name: '精修' }).click()
		await pick([root], () => button('选择文件夹').click())
		for (const exit of ['Esc', '返回新建作品', '新建作品']) {
			await button('开始制作').click()
			await expect(page).toHaveURL(
				/#\/settings\/models\?returnTo=\/create&resume=1$/,
			)
			await expect(modelPage).toContainText('配好模型后回到新建作品')
			if (exit === 'Esc') await page.keyboard.press('Escape')
			else await button(exit).click()
			await expect(page).toHaveURL(/#\/create\?resume=1$/)
			await expect(title).toHaveValue('风中的信')
			await expect(form).toContainText('小满.txt')
			await expect(notes).toHaveValue('保留信中的问句')
			await expect(target).toHaveValue('zh-TW')
			for (const name of ['精简', '精修'])
				await expect(form.getByRole('tab', { name })).toHaveAttribute(
					'aria-selected',
					'true',
				)
		}
		expect((await bookList()).works).toHaveLength(2)
		await shot('g4-create-restored')
		await page.keyboard.press('Escape')
		await expect(page.getByTestId('library-page')).toBeVisible()
		await fresh()
		const server = await localCrew(page)
		try {
			expect((await preflight()).ok).toBe(true)
			expect(await callCreator(page, 'config.get', {})).toMatchObject({
				assignments: {
					main: { providerId: 'w4-local', modelId: 'w4-text-model' },
				},
			})
			await button('返回新建作品').click()
			await expect(page).toHaveURL(/#\/create$/)
			await expect(notes).toHaveValue('保留章节标题')
			await expect(form).not.toContainText('小满.txt')
			await expect(title).toHaveCount(0)
			await page.keyboard.press('Escape')
			await expect(page.getByTestId('library-page')).toBeVisible()
			await button('新建作品').click()
			await expect(page).toHaveURL(/#\/create$/)
			await expect(form).toBeVisible()
		} finally {
			await server.close()
		}
	})
})

test('G4-10 / C42 · 安装预览与真实包的封面字节一致，无封面才用默认图', async () => {
	test.setTimeout(300000)
	await withLibrary(async ({ page, root, pick, shot }) => {
		const { projectDir, workId, secondWorkId } = await createV8Project(
			page,
			root,
		)
		await publishV8Chapter(page, workId, { artwork: true })
		const { assets } = await callCreator(page, 'bibleAssets.list', { workId })
		const visual = assets.find((a) => a.kind === 'style')?.currentContent
		if (!visual) throw new Error('未生成作品主视觉')
		const destination = join(root, '雾港.novelive')
		await page.evaluate(
			async ({ projectRoot, destination }) => {
				const share = window.novelive.host.share
				if (!share) throw new Error('缺少作品包宿主')
				const preview = await share.call({
					operation: 'previewExport',
					projectRoot,
					scope: { level: 'series' },
					includeSource: false,
				})
				if (!preview.ok) throw new Error(preview.error.message)
				const output = await share.call({
					operation: 'export',
					manifestId: preview.result.manifestId,
					destination,
				})
				if (!output.ok) throw new Error(output.error.message)
			},
			{ projectRoot: projectDir, destination },
		)
		const inspectPackage = async () => {
			const response = await page.evaluate((packagePath) => {
				const share = window.novelive.host.share
				if (!share) throw new Error('缺少作品包宿主')
				return share.call({ operation: 'inspectImport', packagePath })
			}, destination)
			expect(checkShareResponse('inspectImport', response)).toBe(true)
			if (!response.ok) throw new Error(response.error.message)
			return response.result.works
		}
		const [first, second] = await inspectPackage()
		expect([first.relation, second.relation]).toEqual(['new', 'new'])
		expect(first.work.workId).toBe(workId)
		expect(second.work.workId).toBe(secondWorkId)
		expect(second.coverRef).toBeNull()
		expect(second.coverUrl).toBeUndefined()
		const ref = first.coverRef
		if (!ref) throw new Error('作品包缺少主视觉引用')
		expect(ref).toMatch(/assets\/style\/main-visual\.webp$/)
		using archive = await openPackage(destination)
		const bytes = await buffer(await archive.openEntry(ref))
		const hash = createHash('sha256').update(bytes).digest('hex')
		expect(hash).toBe(visual.contentId)
		expect(first.coverUrl).toBe(
			`data:image/webp;base64,${bytes.toString('base64')}`,
		)
		await page.getByRole('button', { name: '导入作品包', exact: true }).click()
		await pick([destination], () =>
			page.getByText('拖入作品包，或点击选择文件').click(),
		)
		const install = page.getByTestId('install-page')
		const work = (name: string) =>
			install
				.locator('section')
				.filter({ has: page.getByRole('heading', { name, exact: true }) })
				.last()
		const image = work(first.title).getByTestId('work-cover-image')
		await expect(image).toBeVisible()
		await expect(work(first.title).locator('[data-palette]')).toHaveCount(0)
		await expect(work(second.title).locator('[data-palette]')).toHaveCount(1)
		await expect(
			work(second.title).getByTestId('work-cover-image'),
		).toHaveCount(0)
		const encoded = await image.evaluate(async (el: HTMLImageElement) => {
			await el.decode()
			return el.currentSrc
		})
		expect(encoded).toBe(first.coverUrl)
		expect(encoded.startsWith('data:image/webp;base64,')).toBe(true)
		expect(
			createHash('sha256')
				.update(Buffer.from(encoded.split(',')[1], 'base64'))
				.digest('hex'),
		).toBe(hash)
		await shot('g4-install-preview')
		expect(
			await page.evaluate(() => window.novelive.host.installed?.list()),
		).toEqual([])
		await page.getByRole('button', { name: '安装作品包' }).click()
		await expect(page.getByRole('tab', { name: '导入的作品' })).toHaveAttribute(
			'aria-selected',
			'true',
		)
		expect(
			await page.evaluate(() => window.novelive.host.installed?.list()),
		).toMatchObject([{ workId }, { workId: secondWorkId }])
		const [installed, other] = await inspectPackage()
		expect([installed.relation, other.relation]).toEqual(['current', 'current'])
		expect(installed.coverUrl).toBe(encoded)
		expect(other.coverUrl).toBeUndefined()
	})
})
