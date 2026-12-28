import { expect, test } from '@playwright/test'
import { withArchivist, withToolSession } from './support/archivist'
import { picture } from './support/pictures'
import { callCreator, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('W3 / W5：成片检查按场定位草稿里未呈现的变化、登场和说话人', async () => {
	await onStudio(test.info(), async (page, { workId }, shot, resize) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const chapterId = 'ch0001'
		const at = { workId, chapterId }
		const { items } = await callCreator(page, 'bibleAssets.sourcePage', {
			workId,
		})
		await withArchivist(
			page,
			workId,
			items[0].anchor.importId,
			async (write) => {
				await write('character', {
					id: 'shen',
					name: '沈默',
					aliases: [],
					firstSeenChapter: chapterId,
					status: 'confirmed',
				})
			},
		)
		await callCreator(page, 'bibleAssets.replaceUpload', {
			workId,
			assetId: 'shen/coat/neutral',
			anchorId: 'shen',
			targetRevision: 0,
			kind: 'character',
			dataBase64: (await picture('shenmo-standing')).toString('base64'),
		})
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const first = chapter.scenes[0].sceneId
		const second = 'eef5f501'
		// 两场同名，句子编号也相同。正式稿两场都正确，草稿只撤掉第二场的交接。
		const scenes = [first, second].map((sceneId, i) => {
			const source = `p000${i + 1}`
			return {
				sceneId,
				sourceIds: [source],
				nvs: `scene 走廊
source ${source}-${source}

@bg corridor/day none
${i ? '@hide shen\n' : ''}@show alice/casual/neutral center
alice: ${i ? '我去拿钥匙。' : '我去开门。'} #0001
@hide alice
: ${i ? '爱丽丝走出了走廊。' : '爱丽丝离开了门口。'} #0002
@show shen/coat/neutral center
: ${i ? '沈默从楼梯口走来。' : '沈默走到了门口。'} #0003
shen: ${i ? '钥匙在我这里。' : '门还锁着。'} #0004
: 他是这层楼的管理员。 #0005
`,
			}
		})
		const save = async (content: typeof scenes) => {
			const { rows } = await callCreator(page, 'crew.chapters', { workId })
			return callCreator(page, 'crew.draft.put', {
				workId,
				kind: 'script',
				ownerId: chapterId,
				baseRevision: rows[0].revision,
				content: { scenes: content },
			})
		}
		const { draft } = await save(scenes)
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await callCreator(page, 'editor.previewImpact', key)
		await callCreator(page, 'editor.applyDraft', { ...key, impactRef })
		await withToolSession(
			page,
			workId,
			{ role: 'reviewer', anchorKind: 'chapter', anchorId: chapterId },
			async (turn) => {
				await turn(
					'review_submit',
					{
						chapterId,
						verdict: 'pass',
						summary: '两场都由沈默接替爱丽丝。',
						issues: [],
						narration: [first, second].map((sceneId) => ({
							sceneId,
							lineId: '0005',
							subjects: ['shen'],
						})),
						visibleChanges: [first, second].flatMap((sceneId, i) => [
							{
								sceneId,
								lineId: '0002',
								change: i ? '爱丽丝离开走廊' : '爱丽丝离开门口',
							},
							{
								sceneId,
								lineId: '0003',
								change: i ? '沈默走到楼梯口' : '沈默走到门口',
								entrants: ['shen'],
							},
						]),
					},
					'走廊里的交接',
				)
			},
		)
		await save([
			scenes[0],
			{
				...scenes[1],
				nvs: scenes[1].nvs
					.replace('@hide alice\n', '')
					.replace('@show shen/coat/neutral center\n', ''),
			},
		])
		await page
			.getByTestId('chapter-board')
			.getByRole('button', { name: /旧校舍走廊/ })
			.click()
		await page
			.getByTestId('chapter-chain')
			.getByRole('button', { name: '成片检查' })
			.click()
		const panel = page.getByTestId('screening')
		const state = panel.getByTestId('screening-state')
		const exit = state.filter({ hasText: '爱丽丝离开走廊' })
		const risk = panel.getByTestId('screening-misattributed')
		const arrival = risk.filter({ hasText: '沈默登场，画面中却是爱丽丝' })
		const speech = risk.filter({ hasText: '沈默在说话，画面中却是爱丽丝' })
		await expect(exit).toContainText('需要处理 · 画面未变')
		await expect(exit).toContainText('第 2 场 · 走廊 · 第 2 行')
		await expect(state.filter({ hasText: '第 1 场' })).toHaveCount(0)
		const narration = risk.filter({
			hasText: '旁白在介绍人物，镜头却对着另一个人',
		})
		await expect(risk).toHaveCount(3)
		await expect(narration).toContainText('第 2 场 · 走廊 · 第 5 行')
		await expect(arrival).toContainText('第 2 场 · 走廊 · 第 3 行')
		await expect(speech).toContainText('第 2 场 · 走廊 · 第 4 行')
		await expect(panel.getByTestId('screening-away')).toHaveCount(0)
		await shot('visible-findings', exit)
		const stage = page.getByTestId('draft-stage')
		const rows = page.getByTestId('scene').nth(1).getByTestId('script-line')
		const back = panel.getByRole('button', { name: '全部线索' })
		for (const [clue, index, line, name] of [
			[exit, 1, '爱丽丝走出了走廊。', 'visible-state'],
			[arrival, 2, '沈默从楼梯口走来。', 'visible-entrant'],
			[narration, 4, '他是这层楼的管理员。', 'visible-narration'],
			[speech, 3, '钥匙在我这里。', 'visible-speaker'],
		] as const) {
			await resize(1280, 800)
			await clue.click()
			const row = rows.nth(index)
			await expect(stage).toContainText(line)
			await expect(row).toHaveAttribute('data-playing', 'true')
			await expect(row).toBeInViewport({ ratio: 1 })
			if (clue === arrival) {
				await back.click()
				await page
					.getByTestId('script-viewport')
					.evaluate((el) => el.scrollTo(0, 0))
				await expect(row).not.toBeInViewport()
				await arrival.click()
				await expect(row).toBeInViewport({ ratio: 1 })
				await expect(stage).toContainText(line)
			}
			if (clue === speech)
				await expect(stage.locator('.nl-player-name')).toHaveText('沈默')
			await shot(name, panel, async () => {
				await expect(row).toBeInViewport({ ratio: 1 })
			})
			if (clue !== speech) await back.click()
		}
		await panel.getByRole('button', { name: '复查本句' }).click()
		await expect(panel).toContainText('选段及前后衔接')
		await expect(speech).toBeVisible()
		await expect(exit).toHaveCount(0)
	})
})
