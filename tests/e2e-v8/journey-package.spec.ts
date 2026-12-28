import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { installedProgressKey } from '@novelive/creator/contract'
import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'
import { callCreator, createV8Project } from './support/project'
import { namedButton } from './support/render-audit'
import { localCrew } from './support/studio'

test('W4 / S08 S25 S47 C44 · 跨过仅目录的中间章，无模型安装、真实游玩并另存工程', async () => {
	test.setTimeout(300_000)
	const output = test.info().outputPath('灯塔作品包.novelive')
	await mkdir(dirname(output), { recursive: true })
	const published = [true, false, true]
	const content = ['playable', 'directory_only', 'playable']
	let exported:
		| { workId: string; chapters: { chapterId: string; title: string }[] }
		| undefined
	await withLibrary(async ({ page, root, pick, shot }) => {
		const button = (name: string) => namedButton(page, name)
		const source = join(root, '灯塔.txt')
		await writeFile(
			source,
			[
				'第一章 旧校舍走廊\n\n爱丽丝提着灯，踏进旧校舍走廊。她在门边发现了一把钥匙。\n她听到窗外的雨落在石阶上，从走廊尽头传来猫的叫声。',
				'第二章 雨中的提灯\n\n爱丽丝打开了窄门，灯光照见墙边的旧画。\n她记下画框背面的地址，走出屋子。',
				'第三章 灯塔前的脚步\n\n爱丽丝跨上石阶，看见灯塔的窗里亮着一束光。\n她回过头，门边的脚印已经被雨冲淡。',
			].join('\n\n'),
		)
		const fixture = await createV8Project(page, root, source, '灯塔微光')
		const workId = fixture.workId
		await button('灯塔微光').first().click()
		await page.getByTestId('open-studio').click()
		const chapters = (await callCreator(page, 'crew.chapters', { workId })).rows
		expect(chapters).toHaveLength(3)
		const [first, second, third] = chapters
		const server = await localCrew(page)
		try {
			const plan = await callCreator(page, 'workflow.applyPreset', {
				workId,
				preset: 'full_auto',
				batchingMode: 'chapter_by_chapter',
			})
			await callCreator(page, 'workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: third.chapterId,
				planRevision: plan.planRevision,
				steps: [
					{
						stepId: 'chapter_publish',
						role: 'producer',
						gate: 'auto',
						enabled: true,
						pauseAfter: true,
						pauseNote: '等候灯塔巡查',
					},
				],
			})
			const board = page.getByTestId('chapter-board')
			for (const chapter of [first, third]) {
				await board
					.getByRole('button', { name: new RegExp(chapter.title) })
					.click()
				await namedButton(page.getByTestId('chapter-chain'), '优先制作').click()
				await expect(
					namedButton(page.getByTestId('chapter-chain'), '取消优先'),
				).toBeVisible()
			}
			await expect
				.poll(async () =>
					(await callCreator(page, 'crew.chapters', { workId })).rows.map(
						(row) => row.priorityOrder,
					),
				)
				.toEqual([1, null, 2])
			await page.getByTestId('production-control').click()
			const read = () =>
				callCreator(page, 'production.playerStatus', { workId })
			await expect
				.poll(async () => (await read()).chapters.map((row) => row.playable), {
					timeout: 75_000,
				})
				.toEqual(published)
			await expect
				.poll(async () =>
					(
						await callCreator(page, 'crew.items', { workId, status: 'open' })
					).items.some(
						(item) =>
							item.chapterId === third.chapterId &&
							item.decisionRef?.decisionKind === 'checkpoint',
					),
				)
				.toBe(true)
			await button('导出与分享').click()
			const view = page.getByTestId('export')
			const groups = view.getByTestId('release').locator('details')
			await expect(view.getByTestId('export-chapter')).toHaveCount(3)
			for (const { label, titles } of [
				{ label: '含正文', titles: [`1 ${first.title}`, `3 ${third.title}`] },
				{ label: '仅目录', titles: [`2 ${second.title}`] },
			]) {
				const group = groups.filter({
					has: page.locator('summary').getByText(label, { exact: true }),
				})
				await group.locator('summary').click()
				const rows = group.getByTestId('export-chapter').filter({
					has: page.getByText(label, { exact: true }),
					visible: true,
				})
				await expect(rows.locator(':scope > span')).toHaveText(titles)
			}
			await view.getByRole('checkbox', { name: '附带原文' }).check()
			await expect(view).toContainText('随包原文')
			const destination = join(root, '灯塔作品包.novelive')
			await pick([destination], () => button('选择位置').click(), true)
			await button('导出作品包').click()
			await expect(view).toContainText('已导出作品包')
			const checked = await page.evaluate(async (packagePath) => {
				const read = await window.novelive.host.share?.call({
					operation: 'inspectImport',
					packagePath,
				})
				if (!read?.ok) throw new Error('找不到刚用界面导出的作品包')
				return read.result.works
			}, destination)
			await copyFile(destination, output)
			expect(await readFile(output)).toEqual(await readFile(destination))
			expect(checked).toHaveLength(1)
			expect(checked[0].work.workId).toBe(workId)
			expect(checked[0].chapters.map((row) => row.content)).toEqual(content)
			exported = {
				workId,
				chapters: chapters.map(({ chapterId, title }) => ({
					chapterId,
					title,
				})),
			}
			await shot('47d-noncontiguous-export')
		} finally {
			await server.close()
		}
	})
	if (!exported) throw new Error('导出端未生成待安装的真实文件')
	const { workId, chapters } = exported

	// 新档案不借制作机器的配置、项目、阅读进度或离线模型。
	await withLibrary(async ({ page, root, pick, shot }) => {
		const button = (name: string) => namedButton(page, name)
		const book = page
			.getByTestId('library-book')
			.filter({ has: button('灯塔微光') })
		const install = page.getByTestId('install-page')
		expect((await callCreator(page, 'config.preflight', {})).ok).toBe(false)
		expect((await callCreator(page, 'library.list', {})).works).toEqual([])
		await button('导入作品包').click()
		const received = join(root, '收到的灯塔作品包.novelive')
		await copyFile(output, received)
		expect(await readFile(received)).toEqual(await readFile(output))
		const choose = () =>
			pick([received], () =>
				install.getByText('拖入作品包，或点击选择文件').click(),
			)
		await choose()
		await expect(install).toContainText('灯塔微光')
		await button('安装作品包').click()
		await expect(book).toBeVisible()
		await unlink(received)
		const tab = page.getByRole('tab', { name: '导入的作品', exact: true })
		await expect(tab).toHaveAttribute('aria-selected', 'true')
		const installed = await page.evaluate(async (id) => {
			const api = window.novelive.host.installed
			if (!api) throw new Error('缺少安装版的实际宿主')
			const row = (await api.list()).find((entry) => entry.workId === id)
			if (!row) throw new Error('安装产物未入库')
			return { row, directory: await api.outline(id, row.version) }
		}, workId)
		expect(installed.row.playableCount).toBe(2)
		expect(installed.directory?.chapters.map((row) => row.content)).toEqual(
			content,
		)
		await namedButton(book, '简介与目录').click()
		const [, middle, last] = chapters
		await expect(
			book.getByText(middle.title, { exact: true }).locator('../..'),
		).toContainText('未发布')
		await expect(
			book
				.getByText(middle.title, { exact: true })
				.locator('../..')
				.getByRole('button', { name: '游玩', exact: true }),
		).toHaveCount(0)
		await book
			.getByText(last.title, { exact: true })
			.locator('../..')
			.getByRole('button', { name: '游玩', exact: true })
			.click()
		const player = page.locator('.nl-player')
		await expect(player).toHaveAttribute('data-chapter-id', last.chapterId)
		await expect(player.locator('canvas')).toBeVisible()
		await expect(player.locator('.nl-text-display')).not.toBeEmpty()
		for (const text of ['问制作组', '去剧本', '确认本章'])
			await expect(button(text)).toHaveCount(0)
		await shot('47d-no-model-player')
		await button('自动').click()
		await expect(player.getByText('已读到最新进度')).toBeVisible({
			timeout: 30_000,
		})
		await expect(player.getByText('全书完')).toHaveCount(0)
		await expect(button('进入故事')).toHaveCount(0)
		const key = installedProgressKey(workId, installed.row.version)
		const progress = () =>
			page.evaluate((id) => window.novelive.host.progress?.load(id), key)
		await expect
			.poll(async () => (await progress())?.mainline?.chapterId)
			.toBe(last.chapterId)
		const before = await progress()
		await button('菜单').click()
		await button('返回书库').click()
		await button('导入作品包').click()
		await copyFile(output, received)
		await choose()
		await install.getByRole('tab', { name: '另存独立工程' }).click()
		const saved = join(root, '另存灯塔')
		await mkdir(saved)
		await pick([saved], () => button('选择文件夹').click())
		await button('导入为工程').click()
		await expect(page.getByTestId('library-page')).toBeVisible()
		const { works } = await callCreator(page, 'library.list', {})
		expect(works).toHaveLength(1)
		expect(works[0].project?.directory).toContain(saved)
		expect(
			(
				await callCreator(page, 'production.playerStatus', {
					workId: works[0].workId,
				})
			).chapters.map((row) => row.playable),
		).toEqual(published)
		expect(await progress()).toEqual(before)
	})
})
