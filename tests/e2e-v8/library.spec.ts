import { realpath, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { installedProgressKey } from '@novelive/creator/contract'
import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'
import {
	callCreator,
	createV8Project,
	installV8Work,
	publishV8Chapter,
} from './support/project'

test('S06–08 · 四语即时切换、两种用途、三种空态与免模型安装入口', async () => {
	await withLibrary(async ({ page, shot }) => {
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		for (const [locale, title] of [
			['繁體中文', '歡迎使用 Novelive'],
			['English', 'Welcome to Novelive'],
			['日本語', 'Novelive へようこそ'],
			['简体中文', '欢迎使用 Novelive'],
		]) {
			await button(locale).click()
			await expect(button(locale)).toHaveAttribute('aria-pressed', 'true')
			await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
		}
		await shot('welcome')
		await button('继续').click()
		await expect(button('创作')).toBeEnabled()
		await expect(button('创作')).toHaveAccessibleDescription(
			'导入原文，由制作组改编为视觉小说。',
		)
		await expect(button('只游玩')).toHaveAccessibleDescription(
			'导入作品包直接游玩，无需模型。',
		)
		await shot('welcome-purpose')
		await button('创作').click()
		await expect(
			page.getByRole('heading', { name: '先选一本要改编的书' }),
		).toBeVisible()
		await expect(button('新建作品')).toHaveClass(/primary/)
		await expect(button('导入作品包')).toHaveClass(/secondary/)
		await expect(
			page.getByText('选书无需模型。选好后可以先看样片，试写时再配置。'),
		).toBeVisible()
		expect(await callCreator(page, 'config.get', {})).toMatchObject({
			purpose: 'create',
			language: 'zh-CN',
		})
		await shot('library-empty')
		await button('新建作品').press('Enter')
		await expect(page.getByText('拖入原文，或点击选择文件')).toBeVisible()
		await page.evaluate(() => {
			location.hash = '/welcome'
		})
		await button('继续').click()
		await button('只游玩').click()
		await expect(
			page.getByRole('heading', { name: '导入作品包，开始游玩' }),
		).toBeVisible()
		await expect(
			page.getByText('选择 .novelive 文件，无需配置模型。'),
		).toBeVisible()
		await expect(button('前往模型设置')).toHaveCount(0)
		await button('导入作品包').focus()
		await page.keyboard.press('Tab')
		await expect(button('新建作品')).toBeFocused()
		await expect(button('导入作品包')).toHaveClass(/primary/)
		expect(await callCreator(page, 'config.get', {})).toMatchObject({
			purpose: 'play',
		})
		await shot('library-empty-play')
		await button('导入作品包').press('Enter')
		await expect(page.getByTestId('install-page')).toBeVisible()
		await page.evaluate(() => {
			location.hash = '/welcome'
		})
		await button('跳过引导').click()
		await expect(page.getByTestId('library-page')).toBeVisible()
		await callCreator(page, 'config.update', {
			models: {
				fast: {
					baseUrl: 'http://127.0.0.1:1/v1',
					apiKey: 'local',
					model: 'local',
					contextWindow: 8192,
				},
			},
		})
		await page.reload()
		await expect(page.getByText('制作组已就位')).toBeVisible()
		await expect(button('新建作品')).toHaveClass(/primary/)
		await shot('library-empty-configured')
		await button('新建作品').click()
		await expect(page.getByTestId('create-page')).toBeVisible()
		await page.evaluate(() => {
			location.hash = '/welcome'
		})
		await button('继续').click()
		await button('只游玩').click()
		await expect(
			page.getByRole('heading', { name: '导入作品包，开始游玩' }),
		).toBeVisible()
		await expect(button('导入作品包')).toHaveClass(/primary/)
		await shot('library-empty-play-configured')
	}, true)
})
test('C02/C03/C44 R:595–596 · 真实制作、目录、指定章、分享与失联重定位', async () => {
	await withLibrary(async ({ page, root, shot, pick, app }) => {
		const fixture = await createV8Project(page, root)
		const cards = page.getByTestId('library-book')
		await expect(cards).toHaveCount(2)
		await expect(cards.first()).toContainText('雾港夜色')
		await expect(cards.last()).toContainText('第二卷 海港灯影')
		await expect(page.getByTestId('library-search')).toHaveCount(0)
		await expect(cards.first()).toContainText(/已停止|等待核对原文/)
		await publishV8Chapter(page, fixture.workId)
		const status = await callCreator(page, 'production.playerStatus', {
			workId: fixture.workId,
		})
		const published = status.chapters.find((c) => c.playable)
		if (!published) throw new Error('缺少已发布章节')
		await page.evaluate(
			async ({ id, chapterId }) => {
				const progress = window.novelive.host.progress
				if (!progress) throw new Error('缺少进度宿主')
				const position = { chapterId, sceneId: 'intro', sentenceId: 'opening' }
				await progress.save(id, {
					mainline: position,
					read: [position],
					saves: [],
				})
			},
			{ id: fixture.workId, chapterId: published.chapterId },
		)
		await page.reload()
		await expect(cards.first()).toContainText('已发布 2 /')
		await shot('library')
		const first = cards.first()
		await first.getByText('简介与目录').click()
		await expect(first).toContainText(`最近阅读 · ${published.title}`)
		await expect(first).toContainText('爱丽丝')
		await expect(first).toContainText('已读 1 /')
		await expect(
			first.getByRole('button', { name: '游玩', exact: true }),
		).toHaveCount(2)
		await expect(first.getByText('未发布')).toHaveCount(0)
		await shot('library-details')
		const returnToBook = async () => {
			await page.getByRole('button', { name: '菜单', exact: true }).click()
			await page.getByRole('button', { name: '返回书库', exact: true }).click()
			await first.getByText('简介与目录').click()
		}
		await first.getByText('继续游玩', { exact: true }).click()
		await expect
			.poll(() => page.evaluate(() => history.state?.usr?.player?.chapterId))
			.toBe(published.chapterId)
		await returnToBook()
		await first
			.getByRole('button', { name: '游玩', exact: true })
			.last()
			.click()
		await expect
			.poll(() => page.evaluate(() => history.state?.usr?.player?.chapterId))
			.toBe(status.chapters[1].chapterId)
		await returnToBook()
		const destination = join(root, '分享.novelive')
		await first.getByText('导出与分享').click()
		await expect(page.getByTestId('export')).toContainText('作品包预览')
		await pick(
			[destination],
			() => page.getByRole('button', { name: '选择位置' }).click(),
			true,
		)
		await page.getByRole('button', { name: '导出作品包' }).click()
		await expect(page.getByText('已导出作品包')).toBeVisible()
		expect((await stat(destination)).size).toBeGreaterThan(0)
		await page.getByRole('link', { name: '书库' }).click()
		await first.getByText('简介与目录').click()
		// 无桌面会话时文件管理器可能一直持有 Electron 的管道。只记录交给系统的路径。
		const revealed = await app?.evaluateHandle(({ shell }) => {
			const paths: string[] = []
			shell.showItemInFolder = (path) => {
				paths.push(path)
			}
			return paths
		})
		await first.getByText('在文件夹中显示').click()
		if (revealed) {
			const directory = await realpath(fixture.projectDir)
			await expect.poll(() => revealed.jsonValue()).toEqual([directory])
			await revealed.dispose()
		} else await expect(first).toContainText(fixture.projectDir)
		const moved = join(root, '迁移后的工程')
		await rename(fixture.projectDir, moved)
		await page.evaluate(() => window.dispatchEvent(new Event('focus')))
		await expect(page.getByTestId('shell-current-work')).toHaveCount(0)
		await expect(page.getByText('重新定位')).toHaveCount(2)
		for (let i = 2; i > 0; i--) {
			await pick([moved], () => page.getByText('重新定位').first().click())
			await expect(page.getByText('重新定位')).toHaveCount(i - 1)
		}
		expect(
			(await callCreator(page, 'library.list', {})).works.map(
				(w) => w.project?.directory,
			),
		).toEqual([moved, moved])
		await cards
			.first()
			.getByRole('button', { name: '雾港夜色', exact: true })
			.click()
		await expect(page.getByTestId('shell-current-work')).toBeVisible()
		await page.getByText('多选', { exact: true }).click()
		await page.getByText('全选', { exact: true }).click()
		await page.getByText('永久删除工程', { exact: true }).click()
		await expect(page.getByRole('dialog')).toContainText(moved)
		await shot('library-delete-project')
		await page.getByRole('dialog').getByText('取消', { exact: true }).click()
		expect((await stat(moved)).isDirectory()).toBe(true)
		await expect(page.getByTestId('shell-current-work')).toBeVisible()
		await expect(page.getByRole('dialog')).toHaveCount(0)
		await page
			.getByRole('button', { name: '永久删除工程', exact: true })
			.click()
		await page.getByTestId('library-confirm').click()
		await expect(page.getByTestId('shell-current-work')).toHaveCount(0)
		await expect(stat(moved)).rejects.toMatchObject({ code: 'ENOENT' })
		await expect(cards).toHaveCount(0)
		expect((await callCreator(page, 'library.list', {})).works).toHaveLength(0)
	})
})
test('最近打开：同名工程进作品页，安装版独立续读，目录包定位到对应卡片', async () => {
	await withLibrary(async ({ root, page, shot }) => {
		const { workId, secondWorkId, projectDir } = await createV8Project(
			page,
			root,
		)
		await publishV8Chapter(page, workId)
		const install = async (id: string) => {
			const { volumeId } = await callCreator(page, 'workflow.get', {
				workId: id,
			})
			return installV8Work(
				page,
				projectDir,
				id,
				volumeId,
				join(root, `${id}.novelive`),
			)
		}
		const { book } = await install(workId)
		const { book: directory } = await install(secondWorkId)
		expect(directory.playableCount).toBe(0)
		await page.reload()
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const recent = (title: string, source: string) =>
			button(`最近打开 · ${title} · ${source}`)
		const installed = page.getByRole('tab', { name: '导入的作品' })
		await recent(directory.title, `导入的作品 v${directory.version}`).press(
			'Enter',
		)
		await expect(installed).toHaveAttribute('aria-selected', 'true')
		const entry = page
			.getByTestId('library-book')
			.filter({ hasText: directory.title })
		await expect(entry.getByText('简介与目录')).toBeFocused()
		await expect(entry.getByText('未发布').first()).toBeVisible()
		await expect(entry.getByRole('button', { name: /游玩/ })).toHaveCount(0)
		await shot('library-recent-directory')
		await recent(book.title, '我的工程').press('Enter')
		const work = page.getByTestId('work-page')
		await expect(work.getByRole('heading', { name: book.title })).toBeVisible()
		await expect(work.getByRole('button', { name: '开始游玩' })).toBeVisible()
		await work.getByRole('button', { name: '书库', exact: true }).click()
		await installed.click()
		const playable = page
			.getByTestId('library-book')
			.filter({ hasText: book.title })
		await playable.getByText('简介与目录').click()
		await playable
			.getByRole('button', { name: '游玩', exact: true })
			.last()
			.click()
		const player = page.locator('.nl-player')
		await expect(player).toHaveAttribute('data-chapter-id', 'ch0002')
		await expect(player).toHaveAttribute('data-sentence-id', /.+/)
		// 用当前真实台词作为安装版的续读点，工程和安装版不共享存档。
		await player.evaluate(
			async (el, id) => {
				const { chapterId, sceneId, sentenceId } = (el as HTMLElement).dataset
				const progress = window.novelive.host.progress
				if (!progress || !chapterId || !sceneId || !sentenceId)
					throw new Error('缺少阅读位置')
				const position = { chapterId, sceneId, sentenceId }
				await progress.save(id, {
					mainline: position,
					read: [position],
					saves: [],
				})
			},
			installedProgressKey(book.workId, book.version),
		)
		const back = async () => {
			await button('菜单').click()
			await button('返回书库').click()
		}
		await back()
		const resume = recent(book.title, `导入的作品 v${book.version}`)
		await expect(resume).toContainText('已读 1 章')
		await expect(recent(book.title, '我的工程')).toContainText('未读')
		await resume.press('Enter')
		await expect(player).toHaveAttribute('data-chapter-id', 'ch0002')
		await expect(button('问制作组')).toHaveCount(0)
		await back()
		await expect(installed).toHaveAttribute('aria-selected', 'true')
		await expect(page.getByTestId('shell-current-work')).toHaveCount(0)
		await shot('library-recent-return')
	})
})

test('移除正在打开的作品立即清空侧栏，保留工程和同系列其他卷', async () => {
	await withLibrary(async ({ page, root }) => {
		const { projectDir, secondWorkId } = await createV8Project(page, root)
		const card = page
			.getByTestId('library-book')
			.filter({ hasText: '雾港夜色' })
			.first()
		await card.getByRole('button', { name: '雾港夜色', exact: true }).click()
		const current = page.getByTestId('shell-current-work')
		await expect(current).toBeVisible()
		await card.getByText('简介与目录').click()
		await card.getByText('从书库移除').click()
		await page.getByTestId('library-confirm').click()
		await expect(current).toHaveCount(0)
		expect((await stat(projectDir)).isDirectory()).toBe(true)
		expect(
			(await callCreator(page, 'library.list', {})).works.map((w) => w.workId),
		).toEqual([secondWorkId])
	})
})

test('书库与系列各自超过 20 条才启用搜索，批量移除不删原文', async () => {
	await withLibrary(async ({ root, page }) => {
		const sourcePath = join(root, '春日.txt')
		await writeFile(sourcePath, '第一章 春日\n\n今天是春天的第一天。')
		for (let i = 1; i <= 21; i++) {
			const item = await callCreator(page, 'import.file', {
				sourcePath,
				title: `春日物语 ${i}`,
				folder: root,
				encoding: 'utf-8',
			})
			expect(item.status).toBe('ready')
			if (i === 20) {
				await expect(page.getByTestId('library-book')).toHaveCount(20)
				await expect(page.getByTestId('library-search')).toHaveCount(0)
			}
		}
		await expect(page.getByTestId('library-book')).toHaveCount(21)
		await page.getByRole('button', { name: '下一组' }).click()
		await expect
			.poll(() =>
				page.getByTestId('library-recent').evaluate((el) => el.scrollLeft),
			)
			.toBeGreaterThan(0)
		await page.getByTestId('library-search').click()
		await page.getByTestId('library-search-input').fill('春日物语 21')
		await expect(page.getByTestId('library-book')).toHaveCount(1)
		await page.getByText('新建作品', { exact: true }).click()
		await expect(page).toHaveURL(/#\/create$/)
		await page.getByText('加入已有系列', { exact: true }).click()
		const dialog = page.getByRole('dialog')
		await dialog.getByRole('button', { name: '搜索' }).click()
		await dialog.getByRole('searchbox').fill('春日物语 21')
		await expect(dialog.getByRole('button', { name: /春日物语/ })).toHaveCount(
			1,
		)
		await dialog.getByText('取消').click()
		await page.getByRole('button', { name: '书库', exact: true }).click()
		await page.getByText('多选', { exact: true }).click()
		await page.getByText('全选', { exact: true }).click()
		await page.getByText('从书库移除', { exact: true }).click()
		await page.getByTestId('library-confirm').click()
		await expect(page.getByText('先选一本要改编的书')).toBeVisible()
		expect((await callCreator(page, 'library.list', {})).works).toHaveLength(0)
		expect((await stat(join(root, '春日物语 21'))).isDirectory()).toBe(true)
	})
})
