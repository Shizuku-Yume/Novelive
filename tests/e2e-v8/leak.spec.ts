// W1：真实 Creator + 真实应用，正常路径和离线故障都不接管 IPC。
import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import { readLocale } from '../../tools/i18n/locales'
import { renderedLocales, scanRenderedCopy } from '../unit/leak-scan'
import { withLibrary } from './support/library-window'
import {
	callCreator,
	createV8Project,
	publishV8Chapter,
} from './support/project'
import {
	changeLanguage,
	languages,
	namedButton,
	renderAudit,
	visit,
} from './support/render-audit'
import { configureCrew, onStudio } from './support/studio'

test('W1 扫描对照：正常英文界面不是泄漏，机器词、数据和编号仍检出', () => {
	expect(
		scanRenderedCopy(
			'No projects yet. Create a work to start adapting your book.',
		),
	).toEqual([])
	const copy = [
		'{"message": "Error details"}',
		'source_search · model_stream_idle',
		'chapterId · ch0004',
		'329a0000-fc9b-4501-ba63-000000000000',
		'详情：[true,null]',
	].join('\n')
	expect(scanRenderedCopy(copy).map(({ label }) => label)).toEqual(
		expect.arrayContaining([
			'原始 JSON',
			'工具名 source_search',
			'英文内部错误码',
			'内部字段名',
			'章节编号',
			'UUID',
		]),
	)
	expect(scanRenderedCopy('详情：[true,null]')).toEqual([
		{ label: '原始 JSON', line: 1 },
	])
	expect(scanRenderedCopy('Hello, and welcome to Novelive.')).toEqual([])
	expect(scanRenderedCopy('Error: request timed out')).toEqual([
		{ label: '未处理的错误栈', line: 1 },
	])
})

test('W1 四语 · 真实两步欢迎、书库、制作和已发布作品的正常屏文案', async () => {
	test.setTimeout(300_000)
	await withLibrary(async ({ page, root }) => {
		const audit = renderAudit(page, test.info())
		const fixedRoutes = [
			['studio', '/studio', 'chapter-board'],
			['queue', '/queue', 'production-queue-page'],
			['bible', '/bible', 'bible'],
			['script', '/script', 'script-lines'],
			['review-import', '/review/import', 'outline'],
			['review-outline', '/review/outline', 'outline'],
			['review-illustrations', '/review/illustrations', 'illustrations'],
			['review-style', '/review/style', 'visual'],
			['review-characters', '/review/characters', 'visual'],
			['redraw', '/redraw', 'redraw'],
			['export', '/export', 'release'],
			['install', '/install', 'install-page'],
			['styles', '/styles', 'styles'],
			['usage', '/usage', 'usage-kpis'],
			['settings-models', '/settings/models', 'provider-list'],
			['settings-writer', '/settings/writer', 'writer'],
			['work-settings', '/work-settings', 'settings-content'],
		] as const
		const fixture = async () => {
			const made = await createV8Project(page, root)
			await publishV8Chapter(page, made.workId, { artwork: true })
			await visit(page, '/styles')
			await namedButton(page, '新建画风').click()
			const dialog = page.getByRole('dialog')
			await dialog.getByRole('textbox', { name: '画风名称' }).fill('水墨晚灯')
			await namedButton(dialog, '创建并添加参考图').click()
			await expect(page.getByTestId('style-detail')).toBeVisible()
			const style = new URL(page.url()).hash.slice(1)
			await visit(page, '/')
			const book = page
				.getByTestId('library-book')
				.filter({ has: namedButton(page, '雾港夜色') })
			await book.getByRole('button', { name: '雾港夜色', exact: true }).click()
			await expect(page.getByTestId('shell-current-work')).toContainText(
				'雾港夜色',
			)
			return { ...made, style, book }
		}
		await namedButton(page, '跳过引导').click()
		const { workId, style, book } = await fixture()
		const heading = page.getByRole('heading', { level: 1 })
		for (const locale of renderedLocales) {
			const copy = (scope: string, key: string) =>
				readLocale(locale, scope)[key]
			await changeLanguage(page, locale)
			await visit(page, '/welcome')
			await namedButton(page, languages[locale]).click()
			await audit.take(
				locale,
				'welcome-language',
				heading.filter({ hasText: copy('welcome', '欢迎使用 Novelive') }),
			)
			await namedButton(page, copy('welcome', '继续')).click()
			await audit.take(
				locale,
				'welcome-purpose',
				heading.filter({ hasText: copy('welcome', '创作还是只游玩') }),
			)
			await namedButton(page, copy('welcome', '创作')).click()
			await audit.take(locale, 'library', book)
			await namedButton(book, '雾港夜色').click()
			await expect(page.getByTestId('shell-current-work')).toContainText(
				'雾港夜色',
			)
			const { works } = await callCreator(page, 'library.list', {})
			expect(works.find((w) => w.workId === workId)?.published).toBe(2)
			await visit(page, `/series?${new URLSearchParams({ work: workId })}`)
			await audit.take(
				locale,
				'series',
				namedButton(page, copy('series', '加入一部作品')),
			)
			await visit(page, '/create')
			await audit.take(locale, 'create', page.getByTestId('create-page'))
			for (const [screen, path, id] of fixedRoutes) {
				await visit(page, path)
				await audit.take(locale, screen, page.getByTestId(id))
			}
			await visit(page, style)
			await audit.take(locale, 'style-detail', page.getByTestId('style-detail'))
			await visit(page, '/studio')
			await namedButton(page, copy('shell', '通知')).click()
			await audit.take(
				locale,
				'notifications',
				page.getByTestId('notice-group').first(),
			)
			await page.keyboard.press('Escape')
			await visit(page, '/')
			await book
				.getByRole('button', {
					name: new RegExp(
						`${copy('library', '开始游玩')}|${copy('library', '继续游玩')}`,
					),
				})
				.click()
			await audit.take(
				locale,
				'player',
				page.locator('.nl-player-stage .nl-text-display'),
			)
		}
		await audit.finish(
			[
				'welcome-language',
				'welcome-purpose',
				'library',
				'series',
				'create',
				...fixedRoutes.map(([screen]) => screen),
				'style-detail',
				'notifications',
				'player',
			],
			renderedLocales,
		)
	}, true)
})

test('W1 四语 · 真生图失败与缺模型卡，不泄漏内部原因对象', async () => {
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }) => {
			page.setDefaultTimeout(12000)
			const audit = renderAudit(page, test.info())
			const failed = await publishV8Chapter(page, workId, { failCG: true })
			const open = () =>
				callCreator(page, 'crew.items', { workId, status: 'open' })
			expect((await open()).items).toContainEqual(
				expect.objectContaining({
					sourceKind: 'asset_failure',
					issueKind: 'placeholder',
					invalidImage: true,
					target: expect.objectContaining({ id: failed.failedAssetId }),
				}),
			)
			await callCreator(page, 'config.update', { assignments: { image: null } })
			for (const locale of renderedLocales) {
				await changeLanguage(page, locale)
				await visit(page, '/studio')
				const studio = page.getByTestId('studio')
				await studio
					.getByText('第二卷 海港灯影', { exact: true })
					.first()
					.click()
				await expect(page.getByTestId('shell-current-work')).toContainText(
					'海港灯影',
				)
				expect(
					await callCreator(page, 'config.preflight', { workId: secondWorkId }),
				).toMatchObject({ ok: false })
				await audit.take(locale, 'preflight', page.getByTestId('preflight'))
				await studio.getByText('雾港夜色', { exact: true }).first().click()
				await expect(page.getByTestId('shell-current-work')).toContainText(
					'雾港夜色',
				)
				const copy = readLocale(locale, 'format')
				const rejection = copy['图片服务未接受这张图，请检查图像内容和格式。']
				const needs = studio.getByTestId('needs')
				await expect(needs).toContainText(rejection)
				await expect(needs).toContainText(copy['已使用占位，仍可继续游玩。'])
				await expect(studio).toContainText(
					readLocale(locale, 'studio')['{{count}} 项待处理'].replace(
						'{{count}}',
						'1',
					),
				)
				await visit(page, '/assets')
				const error = page.getByTestId('asset-error')
				await expect(
					error.getByText(`${readLocale(locale, 'assets').出错图片} · 1`, {
						exact: true,
					}),
				).toBeVisible()
				await audit.take(locale, 'asset-error', error)
				await expect(error.getByTestId('resolution')).toContainText(rejection)
				const details = namedButton(error, readLocale(locale, 'kit').详细信息)
				await expect(details).toHaveAttribute('aria-expanded', 'false')
				await expect(error.getByTestId('resolution')).not.toContainText(
					'HTTP 400',
				)
				await details.click()
				await expect(error.getByText(/HTTP 400/).first()).toBeInViewport()
			}
			await audit.finish(['preflight', 'asset-error'], renderedLocales)
		},
		undefined,
		{ libraryHost: true },
	)
})

test('W1 四语 · 离线模型重复卡死，重读会话后的真实异常卡', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			page.setDefaultTimeout(12000)
			let requests = 0
			const internalThought = '模型试跑的内部推理内容，不是小说文字。'
			const offline = createServer((request, response) => {
				requests++
				request.resume()
				const chunk = {
					choices: [
						{
							index: 0,
							delta: {
								role: 'assistant',
								reasoning_content: internalThought,
								content: '细雨不停落在廊前的石阶和青苔上。'.repeat(14),
							},
							finish_reason: null,
						},
					],
				}
				response.writeHead(200, { 'content-type': 'text/event-stream' })
				response.write(`data: ${JSON.stringify(chunk)}\n\n`)
			})
			offline.listen(0, '127.0.0.1')
			await once(offline, 'listening')
			const address = offline.address()
			expect(address).not.toBeNull()
			if (!address || typeof address === 'string')
				throw new Error('离线接口没有 TCP 地址')
			try {
				await configureCrew(page, `http://127.0.0.1:${address.port}`)
				const audit = renderAudit(page, test.info())
				const open = () =>
					page
						.getByTestId('chapter-board')
						.getByRole('button', { name: /旧校舍走廊/ })
						.click()
				await open()
				await namedButton(page.getByTestId('chapter-chain'), '讨论本章').click()
				const field = page.getByTestId('session-compose').getByRole('textbox')
				await field.fill('看看走廊的节奏')
				await field.press('Enter')
				const timeline = page.getByTestId('timeline')
				const reason = '模型输出陷入重复循环'
				await expect(timeline).toContainText(reason)
				await expect(timeline).not.toContainText(internalThought)
				const list = () =>
					callCreator(page, 'session.list', {
						workId,
						anchorKind: 'chapter',
						anchorId: 'ch0001',
					})
				const [{ sessionId }] = (await list()).sessions
				const read = () =>
					callCreator(page, 'session.get', { workId, sessionId })
				expect((await read()).session.status).toBe('error')
				expect(requests).toBe(2)
				await audit.take('zh-CN', 'stalled-session', timeline)
				for (const locale of renderedLocales.slice(1)) {
					await page.keyboard.press('Escape')
					await changeLanguage(page, locale)
					await visit(page, '/studio')
					await open()
					await namedButton(
						page.getByTestId('chapter-chain'),
						readLocale(locale, 'studio').讨论本章,
					).click()
					await expect(timeline).toContainText('看看走廊的节奏')
					await expect(timeline).toContainText(reason)
					await expect(timeline).not.toContainText(internalThought)
					await expect(
						namedButton(timeline, readLocale(locale, 'sessions').继续这次工作),
					).toBeEnabled()
					expect((await read()).session.status).toBe('error')
					expect(requests).toBe(2)
					await audit.take(locale, 'stalled-session', timeline)
				}
				await audit.finish(['stalled-session'], renderedLocales)
			} finally {
				offline.closeAllConnections()
				await offline[Symbol.asyncDispose]()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
