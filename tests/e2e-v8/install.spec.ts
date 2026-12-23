import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { installedProgressKey } from '@novelive/creator/contract'
import { expect, type Page, test } from '@playwright/test'
import { emptyStage } from '../../packages/player/src/stage/state'
import { formatBytes } from '../../packages/ui/src/format/bytes'
import { withLibrary } from './support/library-window'
import {
	callCreator,
	createV8Project,
	publishV8Chapter,
} from './support/project'

async function release(page: Page, projectRoot: string, destination: string) {
	return page.evaluate(
		async ({ projectRoot, destination }) => {
			const share = window.novelive.host.share
			if (!share) throw new Error('缺少作品包功能')
			const preview = await share.call({
				operation: 'previewExport',
				projectRoot,
				scope: { level: 'series' },
				includeSource: true,
			})
			if (!preview.ok) throw new Error(preview.error.message)
			const output = await share.call({
				operation: 'export',
				manifestId: preview.result.manifestId,
				destination,
				operationId: crypto.randomUUID(),
			})
			if (!output.ok) throw new Error(output.error.message)
			const check = await share.call({
				operation: 'inspectImport',
				packagePath: destination,
			})
			if (!check.ok) throw new Error(check.error.message)
			return check.result.works
		},
		{ projectRoot, destination },
	)
}
const installed = (page: Page) =>
	page.evaluate(() => window.novelive.host.installed?.list())
test('C41–44 S48 R:595、623 · 实包四种版本关系、勾选、迁移、卸载、另存', async () => {
	await withLibrary(async ({ root, page, pick, shot, app, pending }) => {
		const fixture = await createV8Project(page, root)
		const { projectDir, workId, secondWorkId } = fixture
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const choose = (...paths: string[]) =>
			pick(paths, () => page.getByText('拖入作品包，或点击选择文件').click())
		const first = join(root, '初版.novelive')
		const second = join(root, '再版.novelive')
		const saved = join(root, '另存')
		await mkdir(saved)
		const firstBooks = await release(page, projectDir, first)
		expect(firstBooks.map((w) => w.relation)).toEqual(['new', 'new'])
		if (app)
			await app.evaluate(({ app }, file) => {
				app.emit('second-instance', {}, ['novelive', file], process.cwd())
			}, first)
		else {
			pending?.push(first)
			await page.reload()
		}
		await expect(page.getByText('收到作品包')).toBeVisible()
		await expect(page.getByTestId('library-page')).toBeVisible()
		expect(await installed(page)).toEqual([])
		await button('查看').click()
		const form = page.getByTestId('install-page')
		await expect(form.getByText('新作品', { exact: true })).toHaveCount(2)
		await expect(form.getByText('安装后查看目录')).toHaveCount(2)
		await expect(form.getByRole('checkbox')).toHaveCount(0)
		await page.evaluate(() => {
			const stages: string[] = []
			window.novelive.host.share?.onProgress?.((p) => {
				if (p.operation === 'import') {
					if (p.bytesDone !== null && p.bytesTotal !== null && p.bytesDone > 0)
						stages.push('bytes')
					if (p.entriesDone > 0 && p.entriesTotal) stages.push('entries')
					sessionStorage.setItem('package-stages', stages.join(','))
				}
			})
		})
		await button('安装作品包').click()
		await expect(page.getByRole('tab', { name: '导入的作品' })).toHaveAttribute(
			'aria-selected',
			'true',
		)
		await expect(page.getByTestId('library-book')).toHaveCount(2)
		await expect(page.getByTestId('library-book').first()).toContainText('v1')
		expect(
			await page.evaluate(() => sessionStorage.getItem('package-stages')),
		).toMatch(/bytes.*entries/)
		expect((await installed(page))?.map((w) => w.version)).toEqual([1, 1])
		await page
			.getByTestId('library-book')
			.first()
			.getByText('简介与目录')
			.click()
		await expect(
			page.getByTestId('library-book').first().getByText('未发布'),
		).toHaveCount(2)
		await expect(page.getByText('导出与分享')).toHaveCount(0)
		const old = {
			chapterId: 'ch0001',
			sceneId: 'old-scene',
			sentenceId: 'old-line',
		}
		const save = (id: string) =>
			page.evaluate(
				async ({ key, stage, position }) => {
					const host = window.novelive.host.progress
					if (!host) throw new Error('缺少进度宿主')
					await host.save(key, {
						mainline: position,
						read: [position],
						saves: [],
					})
					const entry = await host.saveSlot(
						key,
						{ kind: 'manual', slot: 1 },
						{
							position,
							stage: { ...stage, text: { kind: 'narration', content: [] } },
							active: [],
						},
						{ x: 0, y: 0, width: 160, height: 90 },
					)
					const saved = await host.load(key)
					if (!saved || saved.saves[0].thumbnailRef !== entry.thumbnailRef)
						throw new Error('存档回读不一致')
					return saved
				},
				{
					key: installedProgressKey(id, 1),
					stage: emptyStage(),
					position: old,
				},
			)
		const approvedProgress = await save(workId)
		const oldProgress = await save(secondWorkId)
		expect(oldProgress.saves).toHaveLength(1)
		await publishV8Chapter(page, workId)
		const next = await release(page, projectDir, second)
		expect(next.map((w) => w.relation)).toEqual(['update', 'update'])
		await button('导入作品包').click()
		await choose(first, second)
		await expect(form.getByText('当前版', { exact: true })).toHaveCount(2)
		await expect(form.getByRole('checkbox')).toHaveCount(2)
		await expect(button('安装作品包')).toBeEnabled()
		const incoming = form
			.locator('section')
			.filter({
				has: page.getByRole('heading', { name: '雾港夜色', exact: true }),
			})
			.filter({ has: page.getByRole('checkbox') })
			.last()
		await expect(incoming).toContainText('安装后游玩')
		await incoming.getByText('目录与素材').click()
		const visual = next.find((w) => w.work.workId === workId)
		if (!visual) throw new Error('缺少第一部作品')
		for (const [key, stat] of Object.entries(visual.assetStats))
			await expect(incoming).toContainText(
				`${({ sprite: '立绘', expression: '表情', background: '背景', cg: '插画' } as Record<string, string>)[key]} ${stat.count} · ${formatBytes(stat.bytes, 'zh-CN')}`,
			)
		await expect(incoming.getByRole('checkbox')).toBeChecked()
		await form.getByRole('checkbox').last().uncheck()
		await button('安装作品包').click()
		await expect(page.getByTestId('library-page')).toBeVisible()
		const versions = await installed(page)
		expect(versions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ workId, version: 2 }),
				expect.objectContaining({ workId: secondWorkId, version: 1 }),
			]),
		)
		const load = (id: string, v: number) =>
			page.evaluate(
				(key) => window.novelive.host.progress?.load(key),
				installedProgressKey(id, v),
			)
		expect(await load(secondWorkId, 1)).toEqual(oldProgress)
		const migrated = await load(workId, 2)
		expect(migrated?.mainline?.chapterId).toBe(old.chapterId)
		expect(migrated?.mainline?.sentenceId).not.toBe(old.sentenceId)
		expect(migrated?.read).toEqual([])
		expect(migrated?.saves).toEqual([])
		const legacy = (key: string) =>
			page.evaluate(
				(key) => window.novelive.host.progress?.listLegacy?.(key),
				key,
			)
		expect(await legacy(installedProgressKey(workId, 2))).toEqual([
			{ version: 1, saves: approvedProgress.saves },
		])
		expect(await legacy(installedProgressKey(secondWorkId, 1))).toEqual([])
		await button('导入作品包').click()
		await choose(first, second)
		await expect(form.getByText('旧版', { exact: true })).toHaveCount(1)
		await expect(form.getByRole('checkbox')).toHaveCount(1)
		await expect(form.getByText('当前版', { exact: true })).toHaveCount(2)
		await form.getByRole('checkbox').uncheck()
		await expect(button('安装作品包')).toBeDisabled()
		await shot('install')
		await button('移除').first().click()
		await page.getByRole('tab', { name: '另存独立工程' }).click()
		await pick([saved], () => button('选择文件夹').click())
		await shot('install-project')
		await button('导入为工程').click()
		await expect(page.getByTestId('library-page')).toBeVisible()
		const works = (await callCreator(page, 'library.list', {})).works
		expect(
			works.filter((w) => w.project?.directory.startsWith(saved)),
		).toHaveLength(2)
		expect(
			works.filter((w) => w.project?.directory === projectDir),
		).toHaveLength(2)
		expect(await installed(page)).toEqual(versions)
		await page.getByRole('tab', { name: '导入的作品' }).click()
		const secondCard = page
			.getByTestId('library-book')
			.filter({ hasText: '第二卷 海港灯影' })
		await secondCard.getByText('简介与目录').click()
		await button('卸载').click()
		await expect(page.getByRole('dialog')).toContainText('保留存档与已读记录')
		await page.getByTestId('library-confirm').click()
		await expect(secondCard).toHaveCount(0)
		await button('导入作品包').click()
		await choose(first)
		await expect(form.getByText('新作品', { exact: true })).toHaveCount(1)
		await expect(form.getByText('旧版', { exact: true })).toHaveCount(1)
		await button('安装作品包').click()
		await expect(page.getByTestId('library-page')).toBeVisible()
		expect(await load(secondWorkId, 1)).toEqual(oldProgress)
		expect(
			(await installed(page))?.find((w) => w.workId === workId)?.version,
		).toBe(2)
	})
})

test('R:623 · 损坏包修复重试、取消不留安装条目', async () => {
	await withLibrary(async ({ root, page, pick }) => {
		const { projectDir } = await createV8Project(page, root)
		const file = join(root, '损坏.novelive')
		const valid = join(root, '有效.novelive')
		await release(page, projectDir, valid)
		await writeFile(file, 'not a package')
		await page.getByText('导入作品包', { exact: true }).click()
		await pick([file], () =>
			page.getByText('拖入作品包，或点击选择文件').click(),
		)
		await expect(page.getByRole('alert')).toContainText(/作品包/)
		expect(await installed(page)).toEqual([])
		await writeFile(file, await readFile(valid))
		await page.getByText('重试', { exact: true }).click()
		await expect(page.getByText('新作品', { exact: true })).toHaveCount(2)
		const cancelled = page.evaluate(() => {
			const { promise, resolve } = Promise.withResolvers<void>()
			const observer = new MutationObserver(() => {
				const cancel = [...document.querySelectorAll('button')].find(
					(el) => el.textContent === '取消',
				)
				if (cancel) {
					observer.disconnect()
					cancel.click()
					resolve()
				}
			})
			observer.observe(document.body, { childList: true, subtree: true })
			return promise
		})
		await page.getByText('安装作品包', { exact: true }).click()
		await cancelled
		const install = page.getByRole('button', {
			name: '安装作品包',
			exact: true,
		})
		await expect(install).toBeEnabled()
		await expect(page.getByRole('alert')).toHaveCount(0)
		expect(await installed(page)).toEqual([])
		await install.click()
		await expect(page.getByTestId('library-page')).toBeVisible()
		expect(await installed(page)).toHaveLength(2)
	})
})
