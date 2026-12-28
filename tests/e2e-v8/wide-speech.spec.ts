import { expect, test } from '@playwright/test'
import { withArchivist, withToolSession } from './support/archivist'
import { callCreator, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('W3 声源：保留听者插画，逐句核对名字条和未交代的来处', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const chapterId = 'ch0001'
		const { items } = await callCreator(page, 'bibleAssets.sourcePage', {
			workId,
		})
		await withArchivist(
			page,
			workId,
			items[0].anchor.importId,
			async (write) => {
				await write('character', {
					id: 'caller',
					name: '楼下的访客',
					aliases: [],
					firstSeenChapter: chapterId,
					status: 'confirmed',
				})
			},
		)
		const { chapter } = await callCreator(page, 'editor.snapshot', {
			workId,
			chapterId,
		})
		const sceneId = chapter.scenes[0].sceneId
		const { rows } = await callCreator(page, 'crew.chapters', { workId })
		const { draft } = await callCreator(page, 'crew.draft.put', {
			workId,
			kind: 'script',
			ownerId: chapterId,
			baseRevision: rows[0].revision,
			content: {
				scenes: [
					{
						sceneId,
						sourceIds: ['p0001', 'p0002'],
						nvs: `scene 楼下的呼声
source p0001-p0002

@bg corridor/day
@fg alice/casual/neutral
caller as 陌生人: 快下来！ #aaaa
caller as 陌生人: 快！ #bbbb
`,
					},
				],
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await callCreator(page, 'editor.previewImpact', key)
		await callCreator(page, 'editor.applyDraft', { ...key, impactRef })
		await withToolSession(
			page,
			workId,
			{ role: 'director', anchorKind: 'chapter', anchorId: chapterId },
			async (turn) => {
				await turn(
					'art_direct',
					{
						chapterId,
						summary: '留在听者的反应上，第一声从楼下传来。',
						scenes: [
							{
								sceneId,
								directives: [],
								offscreen: ['aaaa', 'bbbb'].map((lineId) => ({
									lineId,
									characterId: 'caller',
								})),
								voiceSources: [{ lineId: 'aaaa', source: '楼下' }],
							},
						],
					},
					'楼下的呼声',
				)
			},
		)
		await page
			.getByTestId('chapter-board')
			.getByRole('button', { name: /旧校舍走廊/ })
			.click()
		await page
			.getByTestId('chapter-chain')
			.getByRole('button', { name: '成片检查' })
			.click()
		const clue = page.getByTestId('screening-unfocused')
		await expect(clue).toHaveCount(1)
		await expect(clue).toContainText('陌生人')
		await expect(clue).toContainText('第 2 行')
		await shot('wide-source-finding', clue)
		await clue.click()
		const stage = page.getByTestId('draft-stage')
		await expect(stage.locator('.nl-player-name')).toHaveText(
			'陌生人 · 〔楼下〕',
		)
		await expect(stage).toContainText('快下来！')
		await shot('wide-source-playback', stage)
	})
})
