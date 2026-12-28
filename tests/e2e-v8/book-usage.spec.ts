import { expect, test } from '@playwright/test'
import { readLocale } from '../../tools/i18n/locales'
import { callCreator, publishV8Chapter } from './support/project'
import { changeLanguage, namedButton, visit } from './support/render-audit'
import { onStudio } from './support/studio'

test('全书用量：制作中按步骤更新，完工后从制作台复查退稿、预估与跨卷隔离', async () => {
	await onStudio(test.info(), async (page, { workId, secondWorkId }, shot) => {
		const book = page.getByTestId('book-usage')
		const rows = page.getByTestId('book-usage-steps')
		const entry = namedButton(page, '全书用量')
		await entry.click()
		await expect(book).toContainText('全书用量 · 雾港夜色')
		await expect(book).toContainText('已画 0 张')
		await expect(rows).toHaveCount(0)
		let firstChapterImages = 0
		const { candidateAssetId, candidateId } = await publishV8Chapter(
			page,
			workId,
			{
				onPlaytest: async () => {
					const usage = await callCreator(page, 'usage.workSpend', { workId })
					firstChapterImages = usage.totals.imageCount
					expect(firstChapterImages).toBeGreaterThan(0)
					await expect(book).toContainText(`已画 ${firstChapterImages} 张`)
					await expect(rows).toContainText('编写剧本')
					await expect(rows).toContainText('绘制画面')
					await expect(
						page.getByTestId('usage-kpis').locator('strong').last(),
					).toHaveText(String(firstChapterImages))
					await shot('book-usage-live', book)
					const { items } = await callCreator(page, 'crew.items', {
						workId,
						status: 'open',
					})
					const ref = items.find(
						(item) => item.decisionRef?.decisionKind === 'playtest',
					)?.decisionRef
					const { publicationId } = await callCreator(
						page,
						'workflow.publication',
						{ workId, chapterId: 'ch0001' },
					)
					if (!ref || !publicationId) throw new Error('缺少首章试玩确认')
					await callCreator(page, 'session.proposal.resolve', {
						workId,
						proposalId: ref.proposalId,
						gateId: ref.gateId,
						itemId: ref.itemId,
						partId: ref.partId,
						target: ref.target,
						expectedRevision: ref.resultRevision,
						decision: 'approve',
						selection: { publicationId },
						decisionId: crypto.randomUUID(),
					})
				},
			},
		)
		const { totals } = await callCreator(page, 'usage.workSpend', { workId })
		const { pictures, rejected, steps } = await callCreator(
			page,
			'crew.bookUsage',
			{ workId },
		)
		expect(totals.imageCount).toBeGreaterThan(firstChapterImages)
		for (const key of [
			'requestCount',
			'imageCount',
			'totalInputTokens',
			'outputTokens',
		] as const)
			expect(steps.reduce((total, row) => total + row[key], 0)).toBe(
				totals[key],
			)
		await expect(book).toContainText(`已画 ${totals.imageCount} 张`)
		await expect(book).toContainText(
			`最初预计 ${pictures.initial.min}–${pictures.initial.max} 张`,
		)
		await expect(rows).toContainText('其他来源')
		const writer = steps.find((row) => row.stepId === 'chapter_write')
		if (!writer) throw new Error('缺少编写剧本用量')
		const cells = rows
			.getByRole('row')
			.filter({ hasText: '编写剧本' })
			.getByRole('cell')
		await expect(cells.nth(2)).toContainText(
			writer.totalInputTokens.toLocaleString('zh-CN'),
		)
		await expect(cells.nth(3)).toContainText(
			writer.outputTokens.toLocaleString('zh-CN'),
		)
		await expect(book).toContainText(`已退回候选 ${rejected}`)
		for (let n = 0; n < 2; n++) {
			await callCreator(page, 'bibleAssets.rejectCandidate', {
				workId,
				assetId: candidateAssetId,
				candidateId,
			})
			await expect(book).toContainText(`已退回候选 ${rejected + 1}`)
		}
		await visit(page, '/studio')
		await entry.click()
		await expect(book).toContainText(`已画 ${totals.imageCount} 张`)
		await expect(book).toContainText(`已退回候选 ${rejected + 1}`)
		await shot('book-usage-complete', book)
		await namedButton(page, '筛选用量').click()
		await page.getByLabel('筛选作品').selectOption(secondWorkId)
		await expect(book).toContainText('全书用量 · 第二卷 海港灯影')
		await expect(book).toContainText('已画 0 张')
		await expect(rows).toHaveCount(0)
		await page.getByLabel('筛选作品').selectOption(workId)
		await expect(book).toContainText(`已退回候选 ${rejected + 1}`)
		for (const locale of ['en', 'ja', 'zh-TW', 'zh-CN'] as const) {
			const labels = readLocale(locale, 'usage')
			await changeLanguage(page, locale)
			await visit(page, '/studio')
			await namedButton(page, labels.全书用量).click()
			await expect(book).toContainText(`${labels.已退回候选} ${rejected + 1}`)
			await expect(rows).toContainText(labels.制作步骤)
			await expect(rows).toContainText(labels['总输入 Token'])
			await expect(rows).toContainText(labels['输出 Token'])
			await shot(`book-usage-${locale}`, book)
		}
	})
})
