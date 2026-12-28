import { expect, type Locator, test } from '@playwright/test'
import sharp from 'sharp'
import { picture } from './support/pictures'
import { openPlay } from './support/player-paths'
import { callCreator, installV8Work, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

// The offline W4 portrait is blue against a gray window. Measure the rendered
// silhouette in stage units, not screenshot pixels or a saved thumbnail.
async function portraitWidth(stage: Locator) {
	const {
		data,
		info: { width, height },
	} = await sharp(await stage.locator('canvas').screenshot())
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true })
	let blue = 0
	const row = Math.floor(height * 0.4) * width * 3
	for (let offset = row; offset < row + width * 3; offset += 3) {
		if (
			data[offset + 2] - data[offset] > 90 &&
			data[offset + 1] - data[offset] > 30
		)
			blue++
	}
	return blue / Math.max(width / 960, height / 540)
}

// Sample inside Alice's opaque silhouette. A stale CG would leave this red;
// removing the CG without clearing Alice would leave it blue instead of green.
async function centerColor(stage: Locator) {
	const pixels = await sharp(await stage.locator('canvas').screenshot())
		.resize(96, 54, { fit: 'fill' })
		.extract({ left: 43, top: 19, width: 10, height: 5 })
		.removeAlpha()
		.raw()
		.toBuffer()
	const rgb = [0, 0, 0]
	for (const [i, value] of pixels.entries()) rgb[i % 3] += value / 50
	const [r, g, b] = rgb
	if (r - Math.max(g, b) > 45) return 'lighthouse'
	if (g - Math.max(r, b) > 45) return 'harbor'
	if (b - Math.max(r, g) > 45) return 'alice'
	return rgb
}

test('Stage W4 · 草稿、应用试玩、跳过已读、读档和离线安装重放沿用同一取景', async () => {
	test.setTimeout(240000)
	const info = test.info()
	await onStudio(
		info,
		async (page, { workId, projectDir }, shot) => {
			await publishV8Chapter(page, workId)
			const at = { workId, chapterId: 'ch0001' }
			// The imported chapters each have two source anchors. Use the second
			// chapter for the cut so every scene keeps a distinct real paragraph.
			const second = { workId, chapterId: 'ch0002' }
			for (const [kind, assetId, anchorId, image, tint] of [
				['cg', 'cg-light', 'ch0002', 'old-lighthouse', '#e23e21'],
				['location', 'harbor/day', 'harbor', 'harbor-pier', '#1ba549'],
			] as const) {
				const bytes = await sharp(await picture(image))
					.resize(960, 540)
					.tint(tint)
					.webp()
					.toBuffer()
				await callCreator(page, 'bibleAssets.replaceUpload', {
					workId,
					assetId,
					kind,
					anchorId,
					targetRevision: 0,
					dataBase64: bytes.toString('base64'),
				})
			}
			const opening = (await callCreator(page, 'editor.snapshot', second))
				.chapter.scenes[0]
			const [hall, harbor] = opening.sourceIds
			const { draft } = await callCreator(page, 'crew.draft.put', {
				workId,
				kind: 'script',
				ownerId: second.chapterId,
				baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
					.rows[1].revision,
				content: {
					scenes: [
						{
							sceneId: opening.sceneId,
							sourceIds: [hall],
							nvs: [
								'scene 廊下',
								`source ${hall}`,
								'',
								'@bg corridor/day transition none',
								'@show alice/casual/neutral center transition none',
								'alice: 快看那道光。 #0001',
								'@cg cg-light',
								': 塔灯从窗前扫过。 #0002',
								'',
							].join('\n'),
						},
						{
							sceneId: 'b7ab0003',
							sourceIds: [harbor],
							nvs: [
								'scene 港口',
								`source ${harbor}`,
								'',
								': 远处传来一声汽笛。 #0003',
								'@bg harbor/day transition none',
								': 码头上空无一人。 #0004',
								'',
							].join('\n'),
						},
					],
				},
			})
			const target = { workId, draftId: draft.draftId }
			const { impactRef } = await callCreator(
				page,
				'editor.previewImpact',
				target,
			)
			await callCreator(page, 'editor.applyDraft', { ...target, impactRef })
			const cut = await callCreator(page, 'production.playerChapter', second)
			expect(cut.script).not.toMatch(/@hide|@cg none/)
			expect(cut.script).toContain('@bg harbor/day')
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const player = page.locator('.nl-player')
			const ready = async (sentenceId: string) => {
				await expect(player).toHaveAttribute('data-sentence-id', sentenceId)
				await expect(player.locator('.nl-player-stage')).toHaveAttribute(
					'aria-busy',
					'false',
				)
				await expect(player.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
			}
			const next = async (id: string) => {
				await page.keyboard.press('PageDown')
				await ready(id)
			}
			const checkCut = async (mode: 'playtest' | 'offline') => {
				await button('章节').click()
				await page
					.getByRole('button', { name: new RegExp(cut.chapter.title) })
					.click()
				await expect(player).toHaveAttribute(
					'data-chapter-id',
					second.chapterId,
				)
				await ready('0001')
				await expect.poll(() => centerColor(player)).toBe('alice')
				await next('0002')
				await expect.poll(() => centerColor(player)).toBe('lighthouse')
				await next('0003')
				await expect(player).toHaveAttribute('data-scene-id', 'b7ab0003')
				await expect.poll(() => centerColor(player)).toBe('lighthouse')
				await shot(`stage-${mode}-carried-cg`)
				await next('0004')
				await expect.poll(() => centerColor(player)).toBe('harbor')
				await shot(`stage-${mode}-location-clear`)
			}
			const progress = () =>
				page.evaluate((id) => window.novelive.host.progress?.load(id), workId)
			await openPlay(page)
			await ready('0001')
			await expect
				.poll(async () => (await progress())?.mainline?.sentenceId)
				.toBe('0001')
			await button('返回作品页').click()
			await expect(page.getByTestId('work-page')).toBeVisible()
			const before = await progress()
			const { chapter } = await callCreator(page, 'editor.snapshot', at)
			const { sceneId, sourceIds } = chapter.scenes[0]
			const scenes = [
				{
					sceneId,
					sourceIds: [sourceIds[0]],
					nvs: [
						'scene 雨夜走廊',
						`source ${sourceIds[0]}`,
						'',
						'@bg corridor/day transition none',
						'@show alice/casual/neutral center transition none',
						'@zoom 1.1 target center duration 0.1',
						': 夜色沉沉。 #0001',
						'@zoom 1.5 target center duration 0.2',
						'@shake strength 0.5 duration 0.2',
						'alice: 别开门！ #0002',
						'@zoom 1.1 target center duration 0.2',
						': 钥匙落地。 #0003',
						'',
					].join('\n'),
				},
				{
					sceneId: 'b7ab0002',
					sourceIds: [sourceIds[1]],
					nvs: [
						'scene 门边',
						`source ${sourceIds[1]}`,
						'',
						'@bg corridor/day transition none',
						'alice: 原来是你。 #0004',
						'',
					].join('\n'),
				},
			]
			await callCreator(page, 'crew.draft.put', {
				workId,
				kind: 'script',
				ownerId: at.chapterId,
				baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
					.rows[0].revision,
				content: { scenes },
			})
			await page
				.getByTestId('shell-sidebar')
				.getByRole('button', { name: '剧本', exact: true })
				.click()
			const line = (number: number) =>
				page
					.getByTestId('script')
					.getByTestId('scene')
					.first()
					.getByRole('textbox', { name: `第 ${number} 行`, exact: true })
			await expect(line(2)).toHaveValue('别开门！')
			await line(2).click()
			await button('预览编辑').click()
			const preview = page.getByTestId('draft-stage')
			await expect(preview).toContainText('别开门！')
			await expect.poll(() => portraitWidth(preview)).toBeGreaterThan(100)
			const focus = await portraitWidth(preview)
			await shot('stage-focus-draft', preview)
			await line(1).click()
			await expect(preview).toContainText('夜色沉沉。')
			await expect.poll(() => portraitWidth(preview)).toBeLessThan(focus * 0.85)
			const prior = await portraitWidth(preview)
			expect(prior).toBeGreaterThan(100)
			expect(
				(await callCreator(page, 'editor.snapshot', at)).chapter.revision,
			).toEqual(chapter.revision)
			expect(await progress()).toEqual(before)
			await button('退出预览').click()
			await button('应用修改').click()
			await button('确认应用').click()
			await expect(button('应用修改')).toBeDisabled()
			const applied = await callCreator(page, 'production.playerChapter', at)
			expect(applied.script).toContain('@shake')
			expect(applied.script).not.toContain('@hide')
			const sameFrame = async (expected: number) => {
				await expect
					.poll(async () => Math.abs((await portraitWidth(player)) - expected))
					.toBeLessThan(6)
			}
			await line(1).click()
			await button('预览编辑').click()
			await button('全屏试玩').click()
			await ready('0001')
			await next('0002')
			await sameFrame(focus)
			await next('0003')
			await sameFrame(prior)
			await next('0004')
			await sameFrame(prior)
			await shot('stage-playtest-continuity')
			await checkCut('playtest')
			await button('返回剧本').click()
			await expect(
				page.getByTestId('script').getByTestId('scene').first(),
			).toBeVisible()
			expect(await progress()).toEqual(before)

			await openPlay(page)
			await ready('0001')
			await next('0002')
			await button('快存').click()
			await expect
				.poll(
					async () =>
						(await progress())?.saves.find(
							(entry) => entry.slot.kind === 'quick',
						)?.snapshot,
				)
				.toMatchObject({
					position: { sentenceId: '0002' },
					stage: { camera: { zoom: { target: 'center', scale: 1.5 } } },
					active: expect.arrayContaining([{ restore: 'skip-relative' }]),
				})
			await next('0003')
			await button('快读').click()
			await ready('0002')
			await sameFrame(focus)
			await button('跳过已读').click()
			await ready('0004')
			await button('跳过已读').click()
			await sameFrame(prior)
			await shot('stage-skip-restored')

			const { volumeId } = await callCreator(page, 'workflow.get', { workId })
			const { book, outline } = await installV8Work(
				page,
				projectDir,
				workId,
				volumeId,
				info.outputPath('stage.novelive'),
			)
			const installed = outline.chapters.find(
				(item) => item.chapterId === at.chapterId,
			)
			if (installed?.content !== 'playable')
				throw new Error('导出包缺少可玩的首章')
			await button('菜单').click()
			await button('返回书库').click()
			await page.getByRole('tab', { name: '导入的作品', exact: true }).click()
			const card = page
				.getByTestId('library-book')
				.filter({ hasText: book.title })
			await card.getByText('简介与目录', { exact: true }).click()
			await card
				.getByText(installed.title, { exact: true })
				.locator('../..')
				.getByRole('button', { name: '游玩', exact: true })
				.click()
			await ready('0001')
			await expect(button('去剧本')).toHaveCount(0)
			await next('0002')
			await sameFrame(focus)
			await next('0003')
			await next('0004')
			await sameFrame(prior)
			await shot('stage-offline-continuity')
			await checkCut('offline')
		},
		undefined,
		{ libraryHost: true },
	)
})
