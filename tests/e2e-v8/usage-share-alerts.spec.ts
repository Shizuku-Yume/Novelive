import { rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'
import {
	callCreator,
	createV8Project,
	publishV8Chapter,
} from './support/project'
import { resizeV8Window } from './support/shoot'

test('C38–40 / R621–622 / S44 · 真实请求、两卷清单与实际版本', async () => {
	test.setTimeout(360000)
	await withLibrary(async ({ page, root, pick, shot }) => {
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const tab = (name: string) =>
			page.getByRole('tab', { name, exact: true }).click()
		const { workId, secondWorkId, projectDir } = await createV8Project(
			page,
			root,
		)
		await publishV8Chapter(page, workId)
		await page.reload()
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await page.getByTestId('nav-role-writer').click()
		const form = page.getByTestId('settings-content')
		const { effectiveBinding } = await callCreator(
			page,
			'crew.roleSettings.get',
			{
				role: 'writer',
			},
		)
		expect(effectiveBinding).toMatchObject({
			providerId: 'v8-offline',
			actualModel: 'w4-text-model',
		})
		await expect(form).toContainText('离线模型 · w4-text-model')
		const binding = form.getByRole('combobox', {
			name: '使用的模型',
			exact: true,
		})
		await binding.selectOption({ label: '跟随主模型' })
		await button('查看供应商').press('Enter')
		await expect(form.getByLabel('供应商名称')).toHaveValue('离线模型')
		await expect(
			page
				.getByTestId('provider-list')
				.getByRole('button', { name: /离线模型/ }),
		).toBeFocused()
		await button('通知').press('Enter')
		await expect(page.getByTestId('shell-notifications')).toBeVisible()
		await page.keyboard.press('Escape')
		await expect(page.getByTestId('shell-notifications')).toHaveCount(0)
		await expect(form.getByLabel('供应商名称')).toHaveValue('离线模型')
		await page.keyboard.press('Escape')
		await expect(button('查看供应商')).toBeFocused()
		await expect(binding.locator('option:checked')).toHaveText('跟随主模型')
		await shot('settings-provider-return')
		await page.getByRole('link', { name: '用量' }).click()
		const usage = page.getByTestId('usage')
		const table = usage.getByTestId('usage-detail')
		const ledger = await callCreator(page, 'usage.list', {
			groupBy: 'work',
			interval: 'day',
		})
		const requests = ledger.records.map((r) => r.usage)
		expect(requests.length).toBeGreaterThan(0)
		expect(new Set(requests.map((r) => r.requestKey)).size).toEqual(
			requests.length,
		)
		const today = new Date()
		today.setHours(0, 0, 0, 0)
		expect(ledger.buckets.every((b) => b.since === today.getTime())).toBe(true)
		const kpis = usage.getByTestId('usage-kpis').locator('strong')
		const metrics = [
			'requestCount',
			'inputTokens',
			'cacheReadTokens',
			'cacheWriteTokens',
			'outputTokens',
			'imageCount',
		] as const
		const values = metrics.map((k) =>
			requests
				.reduce(
					(total, x) =>
						total +
						(x[k] ?? 0) +
						(k === 'inputTokens'
							? x.cacheReadTokens + (x.cacheWriteTokens ?? 0)
							: 0),
					0,
				)
				.toLocaleString('zh-CN'),
		)
		const missing = requests.filter((row) => row.unreported).length
		const showValue = (i: number) => {
			if (i === 0 || i === 5 || missing === 0) return values[i]
			if (missing === requests.length) return '未报告'
			return values[i]
		}
		await expect(kpis).toHaveText(metrics.map((_, i) => showValue(i)))
		const grid = usage.getByRole('group', { name: '图表指标' })
		const cards = grid.getByRole('button')
		const chart = usage.getByTestId('usage-chart')
		await expect(cards).toHaveCount(6)
		await expect(usage.getByRole('combobox', { name: '图表指标' })).toHaveCount(
			0,
		)
		const labels = [
			'调用次数',
			'总输入 Token',
			'其中缓存读取',
			'其中缓存写入',
			'输出 Token',
			'图片',
		]
		await expect(cards.first()).toHaveAttribute('aria-pressed', 'true')
		for (const i of [1, 2, 3, 4, 5, 0]) {
			const card = cards.nth(i)
			if (i === 1) await card.press('Space')
			else await card.click()
			await expect(grid.getByRole('button', { pressed: true })).toContainText(
				labels[i],
			)
			const inactive = grid.getByRole('button', { pressed: false })
			await expect(inactive).toHaveCount(5)
			await expect(card).not.toHaveCSS(
				'border-top-color',
				await inactive
					.first()
					.evaluate((el) => getComputedStyle(el).borderTopColor),
			)
			await expect(
				chart.getByRole('img', { name: labels[i], exact: true }),
			).toBeVisible()
			await expect(chart.getByRole('button').last()).toHaveAccessibleName(
				new RegExp('雾港夜色 ' + showValue(i) + '$'),
			)
		}
		await expect(usage).not.toContainText(/费用|金额|成本|价格|[$￥]/)
		await expect(table).toContainText('雾港夜色')
		const workRow = table.getByRole('row').filter({ hasText: '雾港夜色' })
		await expect(workRow.getByRole('cell').nth(2)).toHaveText(showValue(1))
		await expect(workRow.getByRole('cell').nth(3)).toHaveText(showValue(2))
		await expect(
			usage.getByTestId('usage-chart').getByRole('button'),
		).toHaveCount(7)
		await expect(usage).not.toContainText(workId)
		await shot('usage')
		await table.getByText('雾港夜色').first().click()
		await expect(table).toContainText('雨中的提灯')
		await expect(table).toContainText('跨章')
		const chapters = await callCreator(page, 'usage.list', {
			workId,
			groupBy: 'chapter',
		})
		expect(chapters.groups.filter((g) => g.groupKey === null)).toHaveLength(1)
		await tab('模型')
		const models = Array.from(new Set(requests.map((x) => x.model)))
		for (const model of models) await expect(table).toContainText(model)
		const dispatched = requests.find(
			(r) => r.role === 'writer' && r.kind === 'text',
		)
		expect(dispatched).toMatchObject({
			provider: '离线模型',
			model: effectiveBinding.actualModel,
		})
		await table
			.getByRole('row')
			.filter({ hasText: 'w4-text-model' })
			.press('Enter')
		const detail = page.getByTestId('usage-requests')
		await expect(detail).toContainText('离线模型 · w4-text-model')
		await page.keyboard.press('Escape')
		await expect(detail).toHaveCount(0)
		await tab('职务')
		const roles = await callCreator(page, 'usage.list', {
			workId,
			groupBy: 'role',
		})
		await expect(table.locator('tbody tr')).toHaveCount(roles.groups.length)
		await tab('自定义')
		await usage.getByLabel('结束日期').fill('2020-01-01')
		await expect(usage).toContainText('结束日期不能早于开始日期')
		await usage.getByLabel('开始日期').fill('2020-01-01')
		await expect(usage).toContainText('所选范围没有请求记录')
		await tab('近 30 天')
		await tab('按月')
		await button('筛选用量').click()
		await usage.getByLabel('筛选作品').selectOption(secondWorkId)
		await expect(usage).toContainText('所选范围没有请求记录')
		await usage.getByLabel('筛选作品').selectOption(workId)
		await usage.getByLabel('筛选模型').selectOption(models[0])
		const month = await callCreator(page, 'usage.list', {
			workId,
			model: models[0],
			interval: 'month',
		})
		await expect(kpis.first()).toHaveText(
			month.totals.requestCount.toLocaleString('zh-CN'),
		)
		await page.getByRole('link', { name: '书库' }).click()
		const cover = page
			.getByTestId('library-book')
			.filter({ has: button('雾港夜色') })
			.getByTestId('work-cover-image')
		await expect(cover).toBeVisible()
		const coverSrc = await cover.getAttribute('src')
		await button('雾港夜色').first().click()
		await page.getByTestId('open-studio').click()
		await button('导出与分享').click()
		const view = page.getByTestId('export')
		await expect(view.getByTestId('release')).toHaveCount(1)
		expect(
			await page
				.getByTestId('shell-current-work')
				.getByTestId('work-cover-image')
				.getAttribute('src'),
		).toBe(coverSrc)
		expect(
			await view
				.getByTestId('release')
				.getByTestId('work-cover-image')
				.getAttribute('src'),
		).toBe(coverSrc)
		await tab('本卷')
		await expect(view.getByTestId('release')).toHaveCount(1)
		await tab('全系列')
		await expect(view.getByTestId('release')).toHaveCount(2)
		const chaptersUI = view.getByTestId('export-chapter')
		await expect(chaptersUI.filter({ hasText: '含正文' })).toHaveCount(2)
		await expect(chaptersUI.filter({ hasText: '仅目录' })).toHaveCount(2)
		await expect(chaptersUI.filter({ hasText: '未发布' })).toHaveCount(2)
		await expect(view).toContainText(/\d (?:kB|MB)/)
		await expect(view).not.toContainText('估算')
		await view.getByRole('button', { name: '玩家看到的样子' }).click()
		await expect(view).toContainText('尚不可游玩')
		await view.getByRole('button', { name: '玩家看到的样子' }).click()
		await view.getByRole('checkbox', { name: '附带原文' }).check()
		await expect(view).toContainText('随包原文')
		const output = join(root, '雾港.novelive')
		await pick(
			[join(root, 'not-created', '雾港.novelive')],
			() => button('选择位置').click(),
			true,
		)
		await button('导出作品包').click()
		await expect(view).toContainText('无法写入作品包')
		await pick([output], () => button('更改位置').click(), true)
		// Observe the first real write; trigger the visible cancel control before
		// the small offline archive finishes. No replacement of host or creator.
		const firstProgress = page.evaluate(
			() =>
				new Promise<number | null>((resolve) => {
					const off = window.novelive.host.share?.onProgress?.((event) => {
						if (event.operation !== 'export') return
						const button = Array.from(document.querySelectorAll('button')).find(
							(b) => b.textContent === '取消导出',
						)
						if (!button) return
						off?.()
						button.click()
						resolve(event.entriesTotal)
					})
				}),
		)
		await button('重试导出').click()
		expect(await firstProgress).toBeGreaterThan(1)
		await expect(view).toContainText('已取消导出')
		await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' })
		await tab('本卷')
		await expect(view.getByTestId('release')).toHaveCount(1)
		await tab('全系列')
		await expect(view.getByTestId('release')).toHaveCount(2)

		await expect(button('导出作品包')).toBeEnabled()
		await expect(view).not.toContainText(workId)
		await shot('export')
		await button('通知').click()
		const panel = page.getByTestId('shell-notifications')
		expect(
			await panel
				.getByTestId('notice-group')
				.filter({ hasText: '雾港夜色' })
				.getByTestId('work-cover-image')
				.getAttribute('src'),
		).toBe(coverSrc)
		await shot('export-notifications')
		await button('通知').click()
		await expect(panel).not.toBeVisible()
		await button('导出作品包').click()
		await expect(view).toContainText('已导出作品包')
		const actual = await page.evaluate(async (packagePath) => {
			const check = await window.novelive.host.share?.call({
				operation: 'inspectImport',
				packagePath,
			})
			if (!check?.ok) throw new Error('未能读取作品包')
			return check.result.works
		}, output)
		expect(actual.map((x) => x.work.workId)).toEqual([workId, secondWorkId])
		for (const row of actual)
			await expect(view).toContainText('v' + row.work.version)
		expect(actual[0].chapters.map((c) => c.content)).toEqual([
			'playable',
			'playable',
		])
		expect(
			actual[1].chapters.every((c) => c.content === 'directory_only'),
		).toBe(true)
		expect(actual[0].assetStats.sprite.bytes).toBeGreaterThan(0)
		expect(actual[0].sourceEntries.length).toBeGreaterThan(0)
		// C14: a freely produced work can still be saved to the style library.
		const { assets } = await callCreator(page, 'bibleAssets.list', { workId })
		const styleRef = assets.find((a) => a.kind === 'style')?.currentContent
		if (!styleRef) throw new Error('没有已定稿画风')
		const saved = await callCreator(page, 'styleLibrary.createFromWork', {
			workId,
			styleRef,
			name: '雾港定稿',
		})
		expect(saved.status).toBe('ready')
		await page.getByRole('link', { name: '画风库' }).click()
		await expect(page.getByTestId('styles')).toContainText('雾港定稿')
		await page.getByTestId('styles').getByText('雾港定稿').click()
		await tab('样本')
		await expect(page.getByTestId('style-samples')).toContainText('作品定稿')
		await rename(projectDir, join(root, 'moved-project'))
		const unreadable = await callCreator(page, 'usage.list', {})
		expect(unreadable.unreadableProjects.map((p) => p.reason)).toContain(
			'moved',
		)
		await page.getByRole('link', { name: '用量' }).click()
		await expect(usage).toContainText('项目已移动或删除')
		await expect(usage).not.toContainText(projectDir)
	})
})
test('C25 / S45 · 铃铛已读不销项，系统深链按真实事项重新定位', async () => {
	test.setTimeout(300000)
	await withLibrary(async ({ app, page, root, shot }) => {
		const chapter = '雨中的提灯和旧画背面那条在地图上早已消失的窄巷'
		const source = join(root, '提灯.txt')
		await writeFile(
			source,
			'第一章 旧校舍走廊\n\n爱丽丝走在旧校舍走廊，提灯照出门缝里的一把钥匙。\n窗外雨声大了起来，远处传来猫叫。\n\n第二章 ' +
				chapter +
				'\n\n爱丽丝用钥匙推开门，把提灯举到一幅旧画前。\n画框背后写着一个陌生的地址。\n',
		)
		const { workId } = await createV8Project(page, root, source)
		await publishV8Chapter(page, workId, { failCG: true })
		const read = () => callCreator(page, 'crew.alerts', { workId })
		const original = await read()
		const group = original.groups[0]
		expect(original.unreadCount).toBeGreaterThan(0)
		expect(group.pendingCount).toBeGreaterThan(0)
		const bell = page.getByRole('button', { name: '通知', exact: true })
		await bell.click()
		const notices = page.getByTestId('shell-notifications')
		await expect(notices).toContainText(group.title)
		await expect(
			notices.getByTestId('notice-row').filter({ visible: true }),
		).toHaveCount(group.pending.length)
		await expect(notices).not.toContainText(workId)
		const book = page
			.getByTestId('library-book')
			.filter({ hasText: group.title })
		const coverSrc = await book
			.getByTestId('work-cover-image')
			.getAttribute('src')
		expect(
			await notices
				.getByTestId('notice-group')
				.filter({ hasText: group.title })
				.getByTestId('work-cover-image')
				.getAttribute('src'),
		).toBe(coverSrc)
		const mark = notices.getByRole('button', { name: '全部标为已读' })
		await expect(notices.locator('[data-align="center"]')).toContainText(
			'全部标为已读',
		)
		await expect(mark).toBeEnabled()
		await shot('notifications')
		expect(group.processed.length).toBeGreaterThan(0)
		const summary = notices.locator('summary')
		await summary.click()
		await expect(
			notices.getByTestId('notice-row').filter({ visible: true }),
		).toHaveCount(group.pending.length + group.processed.length)
		await expect(notices).toContainText('已发布')
		const row = notices
			.getByTestId('notice-row')
			.filter({ hasText: chapter })
			.first()
		const title = row.getByText(chapter)
		await expect(row).toHaveAccessibleName(new RegExp(chapter))
		await expect(title).toBeVisible()
		await expect(notices).toHaveCSS('width', '380px')
		expect(await title.getAttribute('title')).toBe(await title.textContent())
		const bounds = await title.evaluate((element) => {
			const time = element.nextElementSibling
			if (!time || !element.parentElement) throw new Error('通知缺少相对时间')
			const rect = element.getBoundingClientRect()
			const stamp = time.getBoundingClientRect()
			return {
				lines: Math.round(
					rect.height / Number.parseFloat(getComputedStyle(element).lineHeight),
				),
				separate: rect.right <= stamp.left,
				time: time.textContent,
				visible:
					stamp.width > 0 &&
					stamp.right <= element.parentElement.getBoundingClientRect().right,
			}
		})
		expect(bounds).toMatchObject({
			lines: 2,
			separate: true,
			visible: true,
			time: expect.stringMatching(/\S/),
		})
		if (app) await resizeV8Window(app, page, 900, 360)
		else await page.setViewportSize({ width: 900, height: 360 })
		const body = notices.locator('[data-scroll-viewport]')
		await body.evaluate((el) => {
			el.scrollTop = 0
		})
		await expect(mark).toBeInViewport()
		const position = await mark.boundingBox()
		const center = await notices.evaluate((el) => {
			const { left, width } = el.getBoundingClientRect()
			return left + width / 2
		})
		if (!position) throw new Error('通知底栏不可见')
		expect(Math.abs(position.x + position.width / 2 - center)).toBeLessThan(1)
		const delta = await body.evaluate((el) => {
			el.scrollTop = el.scrollHeight
			return el.scrollTop
		})
		expect(delta).toBeGreaterThan(0)
		expect(await mark.boundingBox()).toEqual(position)
		if (app) await resizeV8Window(app, page, 1440, 900)
		else await page.setViewportSize({ width: 1440, height: 900 })
		await summary.click()
		await notices.getByRole('button', { name: '全部标为已读' }).click()
		await expect.poll(async () => (await read()).unreadCount).toBe(0)
		await expect(mark).toBeDisabled()
		expect((await read()).groups[0].pendingCount).toBe(group.pendingCount)
		const items = (
			await callCreator(page, 'crew.items', { workId, status: 'open' })
		).items
		const failure = items.find((i) => i.failedAttemptId)
		expect(failure?.failedAttemptId).toBeTruthy()
		expect(failure?.groupId).toBeTruthy()
		const n = group.pending.findIndex(
			(entry) => entry.itemId === failure?.itemId,
		)
		expect(n).toBeGreaterThanOrEqual(0)
		await notices.getByTestId('notice-row').nth(n).click()
		await expect(page.getByTestId('asset-error')).toBeVisible()
		const state = () => page.evaluate(() => history.state.usr)
		expect(await state()).toMatchObject({
			itemId: failure?.itemId,
			attemptId: failure?.failedAttemptId,
			groupId: failure?.groupId,
		})
		const params = new URLSearchParams({
			alert: group.pending[n].alertId,
			target: '{}',
			item: 'obsolete',
		})
		const enter = () =>
			page.evaluate(
				(hash) => {
					location.hash = hash
				},
				'/work/' + workId + '/crew?' + params,
			)
		await page.getByRole('link', { name: '书库' }).click()
		await enter()
		await expect(page.getByTestId('asset-error')).toBeVisible()
		expect(await state()).toMatchObject({
			itemId: failure?.itemId,
			attemptId: failure?.failedAttemptId,
			groupId: failure?.groupId,
		})
		const published = group.processed.find(
			(entry) =>
				entry.kind === 'chapter_ready' &&
				entry.route.publicationRef?.chapterId === 'ch0002',
		)
		if (!published) throw new Error('第二章缺少发布通知')
		params.set('alert', published.alertId)
		await enter()
		await expect(page.locator('.nl-player')).toHaveAttribute(
			'data-chapter-id',
			'ch0002',
		)
	})
})

test('未报告与真零：总计、模型明细和合并柱位不混淆', async () => {
	await withLibrary(async ({ page, root, shot }) => {
		const { workId, projectDir } = await createV8Project(page, root)
		const today = new Date()
		today.setHours(12, 0, 0, 0)
		const legacy = new Date(today)
		legacy.setDate(legacy.getDate() - 8)
		const yesterday = new Date(today)
		yesterday.setDate(yesterday.getDate() - 1)
		// 只造隔离工程账本记录；用真实 Creator 查询与用量页面，无需模型。
		{
			using db = new DatabaseSync(join(projectDir, 'project.db'))
			const add = db.prepare(`INSERT INTO usage
				(request_key, kind, settled, work_id, role, model, connection,
				 input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, created_at, origin)
				VALUES (?, 'text', ?, ?, 'writer', ?, 'offline', ?, ?, ?, ?, ?, ?)`)
			add.run('legacy', 1, workId, 'untracked', 8, 3, null, 2, +legacy, null)
			for (let i = 1; i <= 5; i++)
				add.run(
					`known-${i}`,
					1,
					workId,
					`known-${i}`,
					8_000_000,
					3_000_000,
					9_000_000,
					2,
					+today,
					'production',
				)
			add.run(
				'one-known-missing',
				0,
				workId,
				'known-1',
				0,
				0,
				null,
				0,
				+today,
				'production',
			)
			add.run(
				'zero-today',
				1,
				workId,
				'fixture-zero',
				0,
				0,
				0,
				0,
				+today,
				'chat',
			)
			add.run(
				'missing-today',
				0,
				workId,
				'fixture-missing',
				0,
				0,
				null,
				0,
				+today,
				'bulletin',
			)
			add.run(
				'missing-yesterday',
				0,
				workId,
				'fixture-missing',
				0,
				0,
				null,
				0,
				+yesterday,
				'story',
			)
			db.exec(`UPDATE usage SET origin = 'sample', connection = '青空 / 文字'
				WHERE request_key = 'known-1';
				UPDATE usage SET connection = 'Acme / East / 文字'
				WHERE request_key = 'one-known-missing'`)
		}
		await page.getByRole('link', { name: '用量' }).click()
		const usage = page.getByTestId('usage')
		const kpis = usage.getByTestId('usage-kpis')
		const table = usage.getByTestId('usage-detail')
		const chart = usage.getByTestId('usage-chart')
		await usage.getByRole('tab', { name: '模型', exact: true }).click()
		await kpis.getByRole('button', { name: /总输入 Token/ }).click()
		await expect(kpis.locator('strong')).toHaveText([
			'9',
			'100,000,000',
			'15,000,000',
			'45,000,000',
			'10',
			'0',
		])
		await expect(usage).toContainText('次请求没有返回 Token 数')
		await expect(kpis).toContainText('占总输入 15%')
		await usage.getByRole('tab', { name: '来源', exact: true }).click()
		for (const origin of ['作品制作', '对话', '制片主动播报', '故事互动'])
			await expect(table).toContainText(origin)
		await shot('usage-origins')
		const detail = page.getByTestId('usage-requests')
		const dispatches = detail.getByRole('article')
		await table.getByRole('row').filter({ hasText: '编剧试写' }).press('Enter')
		await expect(dispatches).toHaveCount(1)
		await expect(dispatches).toContainText('青空 · known-1')
		await page.keyboard.press('Escape')
		await expect(detail).toHaveCount(0)
		await usage.getByRole('tab', { name: '模型', exact: true }).click()
		const row = (name: string) =>
			table.getByRole('row').filter({ hasText: name })
		await expect(row('fixture-missing').getByRole('cell')).toHaveText([
			'fixture-missing',
			'2',
			'未报告',
			'未报告',
			'未报告',
			'未报告',
			'0',
		])
		await expect(row('fixture-zero').getByRole('cell')).toHaveText([
			'fixture-zero',
			'1',
			'0',
			'0',
			'0',
			'0',
			'0',
		])
		await expect(row('known-1').getByRole('cell')).toHaveText([
			'known-1',
			'2',
			'20,000,000',
			'3,000,000',
			'9,000,000',
			'2',
			'0',
		])
		await row('known-1').press('Enter')
		await expect(dispatches).toHaveCount(2)
		const sample = dispatches.filter({ hasText: '青空 · known-1' })
		await expect(sample).toContainText('编剧试写')
		await expect(sample).toContainText('缓存写入 9,000,000')
		const production = dispatches.filter({
			hasText: 'Acme / East / 文字 · known-1',
		})
		await expect(production).toContainText('作品制作')
		await expect(production).toContainText('未报告')
		await expect(production).not.toContainText('输出 Token 0')
		const requestList = detail.getByRole('region', { name: '请求明细' })
		await expect(requestList).toBeFocused()
		await page.keyboard.press('Tab')
		await expect(detail.getByRole('button', { name: '关闭' })).toBeFocused()
		await page.keyboard.press('Shift+Tab')
		await expect(detail.getByRole('button', { name: '关闭' })).toBeFocused()
		await shot('usage-model-requests')
		await page.keyboard.press('Escape')
		await expect(row('known-1')).toBeFocused()
		await row('fixture-zero').press('Space')
		await expect(dispatches).toHaveCount(1)
		await expect(dispatches).toContainText('供应商未记录 · fixture-zero')
		await expect(dispatches).toContainText('输出 Token 0')
		await page.keyboard.press('Escape')
		await expect(detail).toHaveCount(0)
		const days = chart.getByRole('button')
		await expect(days.nth(5)).toHaveAccessibleName(/其他 未报告$/)
		await expect(days.last()).toHaveAccessibleName(/其他 0$/)
		await days.last().focus()
		// 浮层只列有数的；没报告的不算 0，照样写出来。
		await expect(chart.locator('[aria-live]')).not.toContainText('其他')
		await days.nth(5).focus()
		await expect(chart.locator('[aria-live]')).toContainText('其他 未报告')

		await usage.getByRole('button', { name: '筛选用量' }).click()
		const models = usage.getByLabel('筛选模型')
		await models.selectOption('fixture-missing')
		await expect(kpis.locator('strong')).toHaveText([
			'2',
			'未报告',
			'未报告',
			'未报告',
			'未报告',
			'0',
		])
		await expect(days.last()).toHaveAccessibleName(/fixture-missing 未报告$/)
		await expect(days.first()).toHaveAccessibleName(/fixture-missing 0$/)
		await models.selectOption('fixture-zero')
		await expect(kpis.locator('strong')).toHaveText([
			'1',
			'0',
			'0',
			'0',
			'0',
			'0',
		])
		await expect(days.last()).toHaveAccessibleName(/fixture-zero 0$/)
		await expect(kpis).not.toContainText('占总输入')
		await models.selectOption('untracked')
		await usage.getByRole('tab', { name: '近 14 天', exact: true }).click()
		await usage.getByRole('tab', { name: '来源', exact: true }).click()
		await expect(row('来源未记录').getByRole('cell')).toHaveText([
			'来源未记录',
			'1',
			'11',
			'3',
			'未报告',
			'2',
			'0',
		])
		await expect(usage).toContainText('1 次请求未记录缓存写入')
		await expect(kpis).not.toContainText('占总输入')
	})
})
