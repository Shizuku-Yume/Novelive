import { expect, test } from '@playwright/test'
import { withArchivist } from './support/archivist'
import { openPlay } from './support/player-paths'
import { callCreator, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('W2 · 导出前按同一角色统一名牌，游玩保留声源与遮名', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const chapterId = 'ch0001'
		const { chapter } = await callCreator(page, 'editor.snapshot', {
			workId,
			chapterId,
		})
		const { rows } = await callCreator(page, 'crew.chapters', { workId })
		const { draft } = await callCreator(page, 'crew.draft.put', {
			workId,
			kind: 'script',
			ownerId: chapterId,
			baseRevision: rows[0].revision,
			content: {
				scenes: [
					{
						sceneId: chapter.scenes[0].sceneId,
						sourceIds: ['p0001', 'p0002'],
						nvs: `scene 来客
source p0001-p0002

@bg corridor/day
@fg alice/casual/neutral
alice as 陌生人: 等等。 #aaaa
alice as Alice · 〔门外〕: 你认识 Alice 吗？ #bbbb
alice: 你好。 #cccc
`,
					},
				],
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await callCreator(page, 'editor.previewImpact', key)
		await callCreator(page, 'editor.applyDraft', { ...key, impactRef })
		const { items } = await callCreator(page, 'bibleAssets.sourcePage', {
			workId,
		})
		await withArchivist(
			page,
			workId,
			items[0].anchor.importId,
			async (write) => {
				await write('glossary', {
					id: 'g-alice',
					original: 'Alice',
					written: '艾莉丝',
					category: '人名',
					status: 'confirmed',
				})
			},
		)
		await page.getByRole('button', { name: '导出与分享' }).click()
		const review = page.getByTestId('nameplate-review')
		await expect(review).toContainText('艾莉丝')
		await expect(review).toContainText('术语表译名')
		await shot('nameplate-review')
		await review.getByRole('button', { name: '统一名牌' }).click()
		await expect(
			page.getByText('已统一本作名牌', { exact: true }),
		).toBeVisible()
		await expect(review).toHaveCount(0)
		await expect(page.getByTestId('release')).toBeVisible()
		await shot('nameplate-clean')
		await openPlay(page)
		const label = page.locator('.nl-player-stage .nl-player-name')
		await expect(label).toHaveText('陌生人')
		await expect(
			page.locator('.nl-player-stage .nl-player-text'),
		).toHaveAttribute('data-text-finished', 'true')
		await shot('nameplate-masked')
		await page.keyboard.press('PageDown')
		await expect(label).toHaveText('艾莉丝 · 〔门外〕')
		await expect(
			page.locator('.nl-player-stage .nl-text-display'),
		).toContainText('你认识 Alice 吗？')
		await expect(
			page.locator('.nl-player-stage .nl-player-text'),
		).toHaveAttribute('data-text-finished', 'true')
		await shot('nameplate-playback')
	})
})
