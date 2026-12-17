import { ok } from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { kernelSse, textSse } from '../fixtures/kernel-sse'
import { picture } from './support/pictures'
import { callCreator, publishV8Chapter } from './support/project'
import { waitFontsAndImages } from './support/shoot'
import { configureCrew, onStudio } from './support/studio'

async function fits(viewport: Locator) {
	await expect
		.poll(() =>
			viewport.evaluate((el) => [
				el.scrollWidth - el.clientWidth,
				el.scrollHeight - el.clientHeight,
				el.scrollTop,
			]),
		)
		.toEqual([0, 0, 0])
}
async function fillsTile(button: Locator) {
	const frame = await button.locator('..').boundingBox()
	expect(frame).not.toBeNull()
	expect(await button.boundingBox()).toEqual(frame)
	const img = button.locator('img')
	await expect(img).toBeVisible()
	expect(await img.boundingBox()).toEqual(frame)
	await expect(img).toHaveCSS('object-fit', 'contain')
}
async function withArchivist(
	page: Page,
	workId: string,
	importId: string,
	run: (
		write: (
			collection: string,
			entry: { id: string } & Record<string, unknown>,
		) => Promise<void>,
	) => Promise<void>,
) {
	const replies: Response[] = []
	const server = createServer(async (req, res) => {
		req.resume()
		const next = replies.shift()
		if (!next) {
			res.writeHead(500).end()
			return
		}
		res
			.writeHead(200, { 'Content-Type': 'text/event-stream' })
			.end(await next.text())
	})
	try {
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		const address = server.address()
		if (!address || typeof address === 'string')
			throw new Error('No local reference endpoint')
		await configureCrew(page, 'http://127.0.0.1:' + address.port)
		const { session } = await callCreator(page, 'session.open', {
			workId,
			role: 'archivist',
			anchorKind: 'import',
			anchorId: importId,
			origin: 'user',
		})
		const write = async (
			collection: string,
			entry: { id: string } & Record<string, unknown>,
		) => {
			const text = '已核对：' + entry.id
			replies.push(
				kernelSse('bible_write', { collection, entry }),
				textSse(text),
			)
			await callCreator(page, 'session.send', {
				workId,
				sessionId: session.sessionId,
				text: '核对设定：' + entry.id,
			})
			await expect
				.poll(
					async () =>
						(
							await callCreator(page, 'session.get', {
								workId,
								sessionId: session.sessionId,
							})
						).entries.at(-1)?.text,
				)
				.toBe(text)
		}
		await run(write)
	} finally {
		await server[Symbol.asyncDispose]()
	}
}

test('R611–613 · 设定集、素材与出处', async () => {
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }, shot, resize) => {
			page.setDefaultTimeout(20000)
			const { candidateAssetId: assetId, candidateId } = await publishV8Chapter(
				page,
				workId,
				{ artwork: true },
			)
			const read = () =>
				callCreator(page, 'bibleAssets.get', { workId, assetId })
			const before = await read()
			const archive = await callCreator(page, 'bibleAssets.list', { workId })
			const b = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const tab = (name: string) =>
				page.getByRole('tab', { name, exact: true }).click()
			const pane = page.getByTestId('bible-main')
			await b('设定集').click()
			await expect(pane).toContainText('爱丽丝')
			await tab('档案')
			await expect(pane).toContainText('Alice')
			await expect(pane).toContainText('金色及肩短发')
			await tab('造型与表情')
			await expect(page.getByRole('searchbox')).toHaveCount(0)
			await expect(
				page
					.getByTestId('bible')
					.getByRole('button', { name: '返回', exact: true }),
			).toHaveCount(0)
			await expect(
				page
					.getByRole('button', { name: '基于候选修改' })
					.filter({ visible: true }),
			).toHaveCount(1)
			for (const width of [1599, 1600]) {
				await resize(width, 900)
				await expect(b('基于候选修改')).toBeInViewport({ ratio: 1 })
				await tab('出场')
				await expect(pane.getByText('出现位置', { exact: true })).toHaveCount(1)
				await expect(
					page.getByTestId('bible').getByText('出现位置', { exact: true }),
				).toHaveCount(1)
				await tab('造型与表情')
				await fits(pane)
			}
			await resize(1440, 900)
			await expect
				.poll(() => pane.evaluate((el) => el.scrollHeight - el.clientHeight))
				.toBe(0)
			await expect(pane.locator('[data-tile-variant="portrait"]')).toHaveCSS(
				'width',
				'180px',
			)
			await expect(pane.locator('[data-tile-variant="portrait"]')).toHaveCSS(
				'height',
				'240px',
			)
			await expect(
				pane.locator('[data-tile-variant="look"]').first(),
			).toHaveCSS('height', '120px')
			const expressions = archive.assets.filter(
				(a) =>
					a.kind === 'expression' &&
					a.assetId.startsWith('alice/') &&
					a.currentContent,
			)
			const expressionTiles = pane.locator('[data-tile-variant="expression"]')
			await expect(expressionTiles).toHaveCount(expressions.length)
			for (const tile of await expressionTiles.all()) {
				await expect(tile).toHaveCSS('width', '120px')
				await expect(tile).toHaveCSS('height', '120px')
			}
			const details = page.getByRole('tablist', { name: '角色详情' })
			await expect(details.getByRole('tab')).toHaveText([
				'造型与表情',
				'档案',
				'出场',
				'关系',
				'资料',
			])
			await details.getByRole('tab', { name: '造型与表情' }).press('ArrowRight')
			await expect(details.getByRole('tab', { name: '档案' })).toBeFocused()
			await tab('造型与表情')
			const nav = (name: string) =>
				page.getByRole('navigation', { name, exact: true })
			const archivePage = page.getByTestId('bible')
			await expect(archivePage.getByRole('combobox')).toHaveCount(0)
			await expect(
				archivePage.getByText('其他角色', { exact: true }),
			).toHaveCount(0)
			await expect(
				archivePage.locator('[data-tile-variant=avatar] img').first(),
			).toHaveCSS('object-fit', 'cover')
			await shot('bible', undefined, async (width) => {
				await fits(pane)
				const portrait = pane.locator('[data-tile-variant=portrait]')
				const candidate = b('基于候选修改')
				await fillsTile(
					portrait.getByRole('button', { name: '爱丽丝', exact: true }),
				)
				await fillsTile(candidate)
				const box = await candidate.boundingBox()
				ok(box)
				expect(box.width * 4).toBe(box.height * 3)
				if (width < 1600) {
					const hero = await portrait.boundingBox()
					ok(hero)
					expect(box.y).toBeGreaterThanOrEqual(hero.y + hero.height)
					await tab('出场')
					await expect(
						pane.getByText('出现位置', { exact: true }),
					).toBeInViewport({ ratio: 1 })
					await tab('造型与表情')
					await waitFontsAndImages(page)
				}
				await expect(
					page.getByTestId('bible').locator('[data-pane-width="300"]'),
				).toBeVisible({ visible: width >= 1600 })
			})
			const hero = pane.getByTestId('bible-picture').first()
			const replace = hero.getByRole('button', { name: '换成我的图' })
			await expect(replace.locator('..')).toHaveCSS('opacity', '0')
			await hero.hover()
			await expect(replace.locator('..')).toHaveCSS('opacity', '1')
			await page.mouse.move(0, 0)
			await replace.focus()
			await expect(replace.locator('..')).toHaveCSS('opacity', '1')
			await expect(hero.getByRole('button', { name: '重画这张' })).toBeVisible()
			await tab('档案')
			await shot('bible-profile')
			await b('让制作组改').click()
			await expect(page.getByTestId('shell-session')).toContainText('爱丽丝')
			await page.keyboard.press('Escape')
			await expect(page.getByTestId('shell-session')).toBeHidden()
			await tab('资料')
			await b('上传参考资料').click()
			await page.getByLabel('补充说明').fill('脸部光影')
			await tab('脸部')
			await shot('bible-references', undefined, async () => {
				await fits(pane)
				const heading = pane.getByRole('tab', { name: '资料', exact: true })
				const editor = page.getByTestId('reference-options')
				const title = await heading.boundingBox()
				const options = await editor.boundingBox()
				ok(options && title)
				expect(options.y).toBeGreaterThanOrEqual(title.y + title.height)
				await expect(b('选择参考图')).toBeInViewport({ ratio: 1 })
			})
			await page
				.getByTestId('reference-options')
				.locator('input[type=file]')
				.setInputFiles({
					name: '参考.webp',
					mimeType: 'image/webp',
					buffer: await picture('awu-standing'),
				})
			await expect
				.poll(async () =>
					(await read()).references.some(
						(ref) => ref.referenceKind === 'face' && ref.note === '脸部光影',
					),
				)
				.toBe(true)
			const after = await read()
			expect(after.asset?.currentContent).toEqual(before.asset?.currentContent)
			expect(after.asset?.status).toBe(before.asset?.status)
			expect(after.asset?.revision).toBe(before.asset?.revision)
			expect(after.candidateGroupIds).toEqual(before.candidateGroupIds)
			await expect(pane).toContainText('脸部光影')
			await expect(
				page.getByText('参考图已添加，正式图不变。', { exact: true }),
			).toBeHidden()
			await shot('bible-reference-added', undefined, async () => {
				await fits(pane)
				await expect(
					pane.getByText('脸部光影', { exact: true }),
				).toBeInViewport({ ratio: 1 })
			})
			await tab('地点')
			const place = archive.bible.location[0]
			await expect(pane).toContainText(place.description)
			await expect(pane.locator('[data-zoom-cap=location]')).toBeVisible()
			const variants = archive.assets.filter(
				(a) => a.kind === 'variant' && a.assetId.split('/')[0] === place.id,
			)
			const variantTiles = pane.locator('[data-tile-variant=scene]')
			await expect(variantTiles).toHaveCount(variants.length)
			for (const tile of await variantTiles.all()) {
				await expect(tile).toHaveCSS('width', '240px')
				await expect(tile).toHaveCSS('height', '135px')
			}
			await shot('bible-places', undefined, async () => {
				await fits(pane)
				const heading = await pane
					.getByRole('heading', { name: place.name })
					.boundingBox()
				const image = await pane.locator('[data-zoom-img]').boundingBox()
				ok(image && heading)
				expect(image.x + image.width).toBeLessThanOrEqual(heading.x)
				await expect(
					archivePage.locator('[data-tile-variant=thumb] img').first(),
				).toBeVisible()
			})
			await tab('插图')
			await expect(pane.getByTestId('bible-picture').first()).toBeVisible()
			const gallery = archivePage.locator('[data-pane-width="300"]')
			const firstScene = pane.getByTestId('bible-picture').first()
			await expect(firstScene.locator('[data-tile-variant=scene]')).toHaveCSS(
				'width',
				'240px',
			)
			await expect(firstScene.locator('[data-tile-variant=scene]')).toHaveCSS(
				'height',
				'135px',
			)
			const selected = firstScene.locator('img')
			await expect(selected).toBeVisible()
			const src = await selected.getAttribute('src')
			ok(src)
			await expect(gallery.getByRole('img')).toHaveAttribute('src', src)
			await expect(gallery).toContainText('来源')
			await expect(gallery).toContainText('本作品 · 剧情插图')
			await expect(gallery.getByTestId('source-link')).toHaveCount(0)
			await shot('bible-gallery')
			await tab('画风')
			await expect(pane).toContainText('参考来源')
			await expect(pane).toContainText(archive.bible.style[0].description)
			await expect(pane).not.toContainText('未核对')
			await expect(pane).toContainText('未记录来源')
			const sample = pane.locator('[data-tile-variant=scene]').first()
			await expect(sample).toHaveCSS('width', '240px')
			await expect(sample).toHaveCSS('height', '135px')
			const styleRef = archive.assets.find(
				(a) => a.kind === 'style',
			)?.currentContent
			ok(styleRef)
			const saved = await callCreator(page, 'styleLibrary.createFromWork', {
				workId,
				styleRef,
				name: '雾港夜雨水彩',
			})
			const adopted = await callCreator(page, 'styleLibrary.selectForWork', {
				workId,
				styleId: saved.id,
			})
			await tab('地点')
			await tab('画风')
			await expect(pane).toContainText('本作所选画风')
			await expect(pane).toContainText(adopted.name)
			await b('原文').click()
			await expect(page.getByTestId('reader')).toBeVisible()
			const { items } = await callCreator(page, 'bibleAssets.sourcePage', {
				workId,
			})
			const { importId } = items[0].anchor
			await withArchivist(page, workId, importId, async (write) => {
				await write('style', {
					...archive.bible.style[0],
					source: {
						kind: 'library',
						styleId: adopted.styleId,
						version: adopted.version,
					},
				})
			})
			const updated = await callCreator(page, 'bibleAssets.list', { workId })
			expect(updated.bible.style[0].source).toEqual({
				kind: 'library',
				styleId: adopted.styleId,
				version: adopted.version,
			})
			await b('设定集').click()
			await tab('画风')
			await expect(pane).toContainText('参考来源')
			await expect(pane).toContainText(
				`画风库 · ${adopted.name} · v${adopted.version}`,
			)
			await expect(pane).not.toContainText(adopted.styleId)
			await expect(pane).not.toContainText('未记录来源')
			await shot('bible-style')
			await tab('世界与术语')
			await expect(pane).toContainText('晨光启程')
			await expect(pane).toContainText(place.description)
			await expect(pane.getByRole('heading', { name: '时间线' })).toHaveCount(
				archive.bible.timeline.length ? 1 : 0,
			)
			await expect(pane.getByRole('heading', { name: '伏笔' })).toHaveCount(
				archive.bible.foreshadowing.length ? 1 : 0,
			)
			await expect(
				pane.getByText('第一章 旧校舍走廊', { exact: true }).first(),
			).toHaveCSS('width', '140px')
			await shot('bible-world-outline')
			await b('译名表').click()
			await expect(page.getByTestId('translations')).toContainText(
				'爱丽丝随身携带的复古铜框提灯',
			)
			for (const name of ['原文', '译名', '注音'])
				await expect(page.getByTestId('translations')).toContainText(name)
			const link = page
				.getByTestId('translations')
				.getByTestId('source-link')
				.first()
			await expect(link).toBeVisible()
			await shot('bible-world')
			await link.click()
			await expect(page.getByTestId('reader')).toContainText('提灯')
			await page.keyboard.press('Escape')
			await expect(page.getByTestId('translations')).toBeVisible()
			await b('世界观').click()
			await expect(nav('截至章节')).toHaveCount(0)
			await b('调整浏览范围').click()
			const firstChapter = nav('截至章节').getByRole('button', {
				name: /旧校舍走廊/,
			})
			await firstChapter.click()
			await expect(firstChapter).toHaveAttribute('aria-current', 'true')
			await expect(pane).toContainText('雨夜初遇')
			await expect(pane).not.toContainText('晨光启程')
			await shot('bible-cutoff')
			await nav('截至章节').getByRole('button', { name: '全部章节' }).click()
			await expect(firstChapter).not.toHaveAttribute('aria-current', 'true')
			await expect(pane).toContainText('晨光启程')
			const series = await callCreator(page, 'crew.series', { workId })
			const switchWork = async (id: string) => {
				const work = series.volumes
					.flatMap((v) => v.works)
					.find((w) => w.workId === id)
				ok(work)
				const button = nav('分卷').getByRole('button', { name: work.title })
				await button.click()
				await expect(button).toHaveAttribute('aria-pressed', 'true')
			}
			await switchWork(secondWorkId)
			await expect(page.getByTestId('shell-current-work')).toContainText(
				'海港灯影',
			)
			await expect(pane).not.toContainText('晨光启程')
			await switchWork(workId)
			await expect(pane).toContainText('晨光启程')
			await tab('待确认')
			await expect(pane.getByTestId('bible-picture').first()).toBeVisible()
			await expect(page.getByText('当前图：已确认')).toBeVisible()
			await shot('bible-pending', undefined, async () => {
				await fits(pane)
				await expect(pane.locator('[data-tile-variant=portrait]')).toHaveCSS(
					'height',
					'240px',
				)
				await fillsTile(b('基于候选修改'))
			})
			await tab('角色')
			expect(archive.bible.relation).toHaveLength(0)
			await expect(page.getByText('相关角色', { exact: true })).toHaveCount(0)
			await tab('出场')
			await expect(page.getByTestId('bible')).toContainText('出现位置')
			await tab('造型与表情')
			await expect(b('基于候选修改')).toBeVisible()
			expect(candidateId).toBeTruthy()
			await tab('原文')
			await expect(page.getByTestId('reader')).toContainText('踏进旧校舍走廊')
			await shot('bible-source')
			await page
				.getByTestId('reader')
				.getByRole('button', { name: '返回', exact: true })
				.click()
			await tab('造型与表情')
			await expect(b('基于候选修改')).toBeVisible()
			await b('基于候选修改').click()
			await expect
				.poll(() => page.evaluate(() => history.state?.usr))
				.toMatchObject({ assetId, candidateId })
		},
		async (root) => {
			const source = join(root, '雾港夜色.txt')
			await writeFile(
				source,
				`第一章 旧校舍走廊

爱丽丝提着复古铜框提灯，踏进旧校舍走廊。她在门边发现了一把钥匙。
她听到窗外的雨落在石阶上，从走廊尽头传来猫的叫声。

第二章 雨中的提灯

爱丽丝打开了窄门，灯光照见墙边的旧画。
她记下画框背面的地址，走出屋子。
`,
			)
			return source
		},
		{ libraryHost: true },
	)
})

test('C17 R611 R612 · 有据的关系和变化由资料员写入，按卷章回读', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot, resize) => {
			page.setDefaultTimeout(15000)
			const source = (
				await callCreator(page, 'bibleAssets.sourcePage', { workId })
			).items
			const first = source[0]
			const chosen = source[1]
			const { importId } = first.anchor
			await withArchivist(page, workId, importId, async (write) => {
				const common = {
					status: 'confirmed',
					firstSeenChapter: first.chapterId,
				}
				const at = {
					chapterId: chosen.chapterId,
					paragraphId: chosen.paragraphId,
				}
				await write('character', {
					...common,
					id: 'alice',
					major: true,
					name: '爱丽丝',
					originalName: 'Alice',
					aliases: ['爱丽'],
					appearance: {
						description: '穿着深色外套',
						keyColors: { hair: '棕色', eyes: '浅蓝', clothing: '深灰' },
						anchorFeatures: ['短发', '圆框眼镜'],
					},
					voice: {
						notes: '音色温和',
						samples: [
							{ paragraphId: first.paragraphId, quote: first.text },
							{ paragraphId: chosen.paragraphId, quote: chosen.text },
						],
					},
					knows: [{ chapterId: chosen.chapterId, fact: '钥匙在门边' }],
					changes: [
						{
							chapterId: chosen.chapterId,
							field: 'identity',
							value: '成为守钥人',
						},
					],
					evidence: [at],
				})
				await write('character', {
					...common,
					id: 'cat',
					name: '小猫',
					aliases: [],
				})
				await write('relation', {
					...common,
					id: 'hall',
					from: 'alice',
					to: 'cat',
					description: '爱丽丝循着小猫的叫声寻找它。',
					evidence: [at],
				})
				await write('location', {
					...common,
					id: 'hallway',
					name: '雨夜长廊',
					description: '窗边挂着一盏提灯。',
				})
				const archive = await callCreator(page, 'bibleAssets.list', { workId })
				expect(archive.bible.relation).toContainEqual(
					expect.objectContaining({
						from: 'alice',
						to: 'cat',
						description: '爱丽丝循着小猫的叫声寻找它。',
					}),
				)
				expect(
					archive.citations?.find((row) => row.target.id === 'alice')?.citation,
				).toEqual(chosen.citation)
				await page.getByRole('button', { name: '设定集', exact: true }).click()
				await page.getByRole('tab', { name: '地点' }).click()
				const place = page.getByRole('button', { name: /雨夜长廊/ })
				await expect(place.locator('small')).toHaveText('第一章 旧校舍走廊')
				await page.getByRole('tab', { name: '角色' }).click()
				const main = page.getByTestId('bible-main')
				const profile = (name: string) =>
					main.getByRole('tab', { name, exact: true }).click()
				await profile('关系')
				await expect(main).toContainText('爱丽丝循着小猫的叫声寻找它。')
				await resize(1080, 720)
				await profile('档案')
				for (const value of ['Alice', '浅蓝', '圆框眼镜', '钥匙在门边'])
					await expect(main).toContainText(value)
				await main.getByText('变化时间线', { exact: true }).click()
				await expect(main).toContainText('成为守钥人')
				await expect(
					main.getByText('成为守钥人', { exact: true }),
				).toBeInViewport({ ratio: 1 })
				await main.getByText('语音例句', { exact: true }).click()
				await expect(main).toContainText(chosen.text)
				await expect(
					main.getByRole('button', { name: '语音例句' }),
				).toHaveAttribute('aria-expanded', 'true')
				const avatar = page
					.getByTestId('bible')
					.locator('[data-tile-variant=avatar]')
					.first()
				await expect(avatar).toHaveText('爱')
				await expect(avatar).toHaveCSS('align-items', 'center')
				await expect(avatar).toHaveCSS('justify-content', 'center')
				await expect(main.locator('[data-tile-variant="look"]')).toHaveCount(0)
				await shot('bible-archive', undefined, async () => {
					await expect(
						main.getByText(chosen.text, { exact: true }),
					).toBeInViewport({ ratio: 1 })
					await fits(main)
					await expect(main.locator('[data-tile-variant=portrait]')).toHaveCSS(
						'justify-content',
						'center',
					)
					await expect(main.locator('[data-tile-variant=portrait]')).toHaveCSS(
						'align-items',
						'center',
					)
				})
				await profile('关系')
				await shot('bible-relations', undefined, async () => {
					await expect(
						main.getByText('爱丽丝循着小猫的叫声寻找它。'),
					).toBeInViewport({ ratio: 1 })
					await expect(main.getByText('相关角色', { exact: true })).toHaveCount(
						1,
					)
					await expect(
						page.getByTestId('bible').getByText('相关角色', { exact: true }),
					).toHaveCount(1)
				})
				await profile('档案')
				await main.getByTestId('source-link').last().click()
				await expect(page.getByTestId('reader').locator('mark')).toHaveText(
					chosen.text,
				)
			})
		},
		undefined,
		{ libraryHost: true },
	)
})

test('长篇设定按内容撑开，世界观条目不重叠', async () => {
	await onStudio(test.info(), async (page, { workId }) => {
		await publishV8Chapter(page, workId)
		await page.getByRole('button', { name: '设定集', exact: true }).click()
		await page.getByRole('tab', { name: '世界与术语' }).click()
		const pane = page.getByTestId('bible-main')
		const progress = pane.getByText('晨光启程', { exact: true })
		await expect(progress).toBeVisible()
		const overflow = await progress.evaluate((el) => {
			// 保留实际条目的结构，用长章节摘要触发面板滚动。
			el.textContent = '清晨的港口，旅人沿着海岸启程。'.repeat(100)
			const row = el.closest('div')
			if (!row) throw new Error('缺少章节行')
			return row.scrollHeight - row.clientHeight
		})
		expect(overflow).toBeLessThanOrEqual(1)
	})
})
