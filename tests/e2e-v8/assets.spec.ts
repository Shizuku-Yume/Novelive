import { expect, test } from '@playwright/test'
import { draw, picture, pictureServer } from './support/pictures'
import { callCreator } from './support/project'
import { onStudio } from './support/studio'

test('C21–C24、R610/613、S38–40、S42：同类失败、六种处理、真实重画批次', async () => {
	test.setTimeout(420000)
	await onStudio(test.info(), async (page, { workId }, shot) => {
		page.setDefaultTimeout(16000)
		page.on('console', (msg) => {
			if (msg.type() === 'error') console.log('error', msg.text().slice(0, 260))
		})
		const server = await pictureServer(page)
		try {
			const b = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const tab = (name: string) =>
				page.getByRole('tab', { name, exact: true }).click()
			const items = async () =>
				(
					await callCreator(page, 'crew.items', { workId, status: 'open' })
				).items.filter((x) => x.failedAttemptId)
			const book = async () =>
				(await callCreator(page, 'bibleAssets.list', { workId })).assets
			const asset = async (assetId: string) =>
				(await callCreator(page, 'bibleAssets.get', { workId, assetId })).asset
			await callCreator(page, 'workflow.applyPreset', {
				workId,
				preset: 'full_auto',
			})
			await callCreator(page, 'crew.start', { workId, autoStart: true })
			await expect
				.poll(
					async () =>
						(await callCreator(page, 'crew.chapters', { workId })).rows.map(
							(r) => r.published,
						),
					{ timeout: 85000 },
				)
				.toEqual([true, true])
			server.inspect = true
			const inputs = [
				'cg-harbor',
				'cg-tower',
				'cg-book',
				'cg-shore',
				'cg-room',
				'cg-sky',
			]
			const originals = [
				'old-lighthouse',
				'tide-bookshop',
				'key-art',
				'harbor-pier',
				'old-lighthouse',
				'tide-bookshop',
			]
			for (const [index, assetId] of inputs.entries()) {
				await callCreator(page, 'bibleAssets.replaceUpload', {
					workId,
					assetId,
					targetRevision: 0,
					anchorId: 'ch0002',
					kind: 'cg',
					dataBase64: (await picture(originals[index])).toString('base64'),
				})
				await draw(page, workId, assetId, 'cg', true)
			}
			server.inspect = false
			const failures = await items()
			expect(failures).toHaveLength(6)
			expect(new Set(failures.map((e) => e.itemId)).size).toBe(6)
			expect(new Set(failures.map((e) => e.failedAttemptId)).size).toBe(6)
			await b('素材出错').click()
			await expect(b('采用这张')).toBeEnabled()
			const actions = page.getByTestId('error-actions')
			await expect(actions.getByRole('button')).toHaveCount(5)
			await expect(page.getByTestId('resolution')).toContainText(
				'灯塔的光束方向',
			)
			await expect(page.getByTestId('failed-image')).toBeInViewport()
			const stripImage = page
				.getByTestId('failed-image')
				.first()
				.locator('button:has(img)')
			const original = await stripImage.locator('img').getAttribute('src')
			if (!original) throw new Error('素材缩略图缺少图源')
			await stripImage.press('Space')
			const zoom = page.getByRole('dialog').locator('[data-zoom-img]')
			await expect(zoom).toBeVisible()
			await expect(zoom).toHaveAttribute('src', original)
			await page.keyboard.press('Escape')
			await expect(zoom).toBeHidden()
			await expect(stripImage).toBeFocused()
			await shot('asset-error', undefined, async (width) => {
				await expect(b('采用这张')).toBeInViewport()
				if (width < 1440) return
				for (const viewport of ['error-content', 'error-actions']) {
					expect(
						await page
							.getByTestId(viewport)
							.evaluate((e) => e.scrollHeight - e.clientHeight),
					).toBeLessThanOrEqual(1)
				}
			})
			const next = () => b('查看下一张').click()
			const done = async (index: number) => {
				await expect
					.poll(async () => (await items()).map((x) => x.itemId), {
						timeout: 30000,
					})
					.not.toContain(failures[index].itemId)
				await expect.poll(async () => (await items()).length).toBe(5 - index)
			}
			const first = failures[0]
			const initial = await asset(first.target.id)
			await b('采用这张').click()
			await done(0)
			expect((await asset(first.target.id))?.revision).toBe(
				(initial?.revision ?? 0) + 1,
			)
			expect(
				(await callCreator(page, 'crew.item', { workId, itemId: first.itemId }))
					.status,
			).toBe('resolved')
			expect((await items())[0].failedAttemptId).toBe(
				failures[1].failedAttemptId,
			)
			await next()
			await b('跳过这张').click()
			await done(1)
			expect(
				(
					await callCreator(page, 'crew.item', {
						workId,
						itemId: failures[1].itemId,
					})
				).status,
			).toBe('resolved')
			expect(
				(
					await callCreator(page, 'workflow.publication', {
						workId,
						chapterId: 'ch0002',
					})
				).playable,
			).toBe(true)
			await next()
			await b('先用占位发布').click()
			await done(2)
			expect(await asset(failures[2].target.id)).toMatchObject({
				status: 'placeholder',
			})
			expect(
				await callCreator(page, 'crew.item', {
					workId,
					itemId: failures[2].itemId,
				}),
			).toMatchObject({ sourceKind: 'placeholder', status: 'open' })
			await next()
			await b('改画面再画').click()
			await page.getByLabel('修改意见').fill('改成海湾远景')
			await b('比较方案').click()
			await expect(page.getByTestId('visual-plan')).toContainText(
				'近景里的灯塔',
			)
			await expect(page.getByTestId('visual-plan')).toContainText(
				'把灯塔移到海湾远端',
			)
			expect((await items())[0].failedAttemptId).toBe(
				failures[3].failedAttemptId,
			)
			await shot('asset-plan')
			await b('采用新方案').click()
			await done(3)
			await expect
				.poll(async () => (await asset(failures[3].target.id))?.status)
				.toBe('drawn')
			await next()
			await b('换说法重试').click()
			await page.getByLabel('修改意见').fill('让岸边留一道微光')
			await b('提交重试').click()
			await done(4)
			await expect
				.poll(async () => (await asset(failures[4].target.id))?.status)
				.toBe('drawn')
			await next()
			server.hold = true
			const last = failures[5]
			const failedAttemptId = last.failedAttemptId
			const expectedRevision = last.target.revision
			if (!failedAttemptId || typeof expectedRevision !== 'number')
				throw new Error('缺少失败标识或版本。')
			const assetId = last.target.id
			const rival = await callCreator(page, 'workflow.asset.proposeVisual', {
				workId,
				assetId,
				itemId: last.itemId,
				expectedRevision,
				failedAttemptId,
				instruction: '灯塔改在远端',
			})
			const ref = rival.item.decisionRef
			if (!ref) throw new Error('缺少改画面决定。')
			const before = server.requests.length
			await b('原样重试').click()
			await expect(page.getByTestId('resolution')).toContainText('处理中')
			await expect.poll(() => server.requests.length).toBeGreaterThan(before)
			await expect(page.getByTestId('asset-error')).toContainText(
				'出错图片 · 1',
			)
			await expect(
				page
					.getByTestId('asset-error')
					.getByRole('button')
					.filter({ hasText: '处理中' }),
			).toHaveCount(1)
			// The retry has already claimed this failure. A late approval must
			// report the winning action, not approve the rival plan or draw twice.
			const { receipt } = await callCreator(page, 'session.proposal.resolve', {
				workId,
				proposalId: ref.proposalId,
				gateId: ref.gateId,
				itemId: ref.itemId,
				partId: ref.partId,
				target: ref.target,
				expectedRevision: ref.resultRevision,
				decision: 'approve',
				decisionId: crypto.randomUUID(),
				selection: {
					assetId,
					failedAttemptId,
					planRevision: rival.planRevision,
				},
			})
			expect(receipt).toMatchObject({
				itemId: last.itemId,
				acceptedSelection: null,
			})
			expect(receipt.summary).toContain('原图重试')
			expect(server.requests.length).toBe(before + 1)
			await shot('asset-retry')
			server.hold = false
			server.release()
			await done(5)
			await expect
				.poll(async () => (await asset(failures[5].target.id))?.status)
				.toBe('drawn')
			await b('返回制作台').first().click()
			await expect(b('素材出错')).toHaveCount(0)
			const scope = await callCreator(page, 'crew.rework.scope', { workId })
			const corridor = scope.targets.find((x) => x.kind === 'location')
			expect(corridor?.uses.length).toBeGreaterThan(1)
			await draw(page, workId, 'alice/casual/neutral', 'character')
			await b('重画').click()
			const tiles = page.getByTestId('redraw-tile')
			const select = (i: number) =>
				tiles.nth(i).getByRole('button').first().click()
			await select(0)
			await expect(page.getByTestId('selected-pictures')).toContainText(
				'雨中的提灯',
			)
			const selected = page.getByTestId('selected-pictures')
			await shot('redraw', undefined, async () => {
				const remove = selected.getByRole('button', { name: '移除' })
				const tops = await remove.evaluateAll((buttons) =>
					buttons.map((button) => button.getBoundingClientRect().top),
				)
				expect(tops.length).toBeGreaterThan(1)
				expect(tops[1]).toBe(tops[0])
			})
			const expand = page
				.getByRole('button', { name: /^\d+ \/ \d+ 张$/ })
				.first()
			await expand.click()
			await expect(expand).toHaveAttribute('aria-expanded', 'true')
			await expect(
				page.getByRole('button', { name: /旧校舍走廊/ }).first(),
			).toBeVisible()
			await shot('redraw-expanded')
			await expand.click()
			await tab('按角色')
			await expect(tiles).not.toHaveCount(0)
			await tab('按地点')
			await expect(tiles).not.toHaveCount(0)
			await tab('只看过期')
			await expect(page.getByTestId('selected-pictures')).toContainText(
				'旧校舍走廊',
			)
			await tab('只看出错')
			await tab('全部')
			await tab('单张')
			await b('清空').click()
			await tiles
				.filter({ hasText: '立绘' })
				.first()
				.getByRole('button')
				.click()
			await page
				.getByTestId('redraw-source')
				.first()
				.getByRole('button')
				.click()
			await page.getByLabel('每张候选数').fill('2')
			await b('造型不一致').click()
			await expect(selected.locator('img')).toHaveCSS('object-fit', 'contain')
			await shot('redraw-candidate-source')
			await b('预览影响').click()
			await expect(page.getByTestId('redraw-preview')).toContainText(
				'生成 2 张候选',
			)
			await b('返回修改').click()
			await b('清空').click()
			await page.getByLabel('每张候选数').fill('1')
			const available = await book()
			const redraw = inputs
				.slice(0, 4)
				.filter(
					(id) => available.find((a) => a.assetId === id)?.status === 'drawn',
				)
			expect(redraw.length).toBeGreaterThanOrEqual(2)
			if (!corridor) throw new Error('缺少跨章使用的走廊场景。')
			const ids = [corridor.targetId, ...inputs]
				.filter(
					(id) => available.find((a) => a.assetId === id)?.status === 'drawn',
				)
				.slice(0, 4)
			expect(ids.length).toBeGreaterThanOrEqual(3)
			const beforeDraw = await Promise.all(ids.map(asset))
			for (const id of ids)
				await select(scope.targets.findIndex((x) => x.targetId === id))
			await b('构图不合适').click()
			await shot('redraw-settings')
			await b('预览影响').click()
			server.fail = 1
			await b('开始重画').click()
			const readBatch = async () => {
				const batchId = await page.evaluate(
					(workId) => sessionStorage.getItem('redraw:' + workId),
					workId,
				)
				if (!batchId) throw new Error('未获得批次')
				return callCreator(page, 'crew.rework.get', { workId, batchId })
			}
			await expect(page.getByTestId('comparison')).toBeVisible()
			await expect
				.poll(async () => (await readBatch()).status, { timeout: 50000 })
				.toBe('partial_failure')
			const partial = await readBatch()
			const successful = partial.targets.filter((x) => x.status === 'success')
			expect(successful.length).toBe(ids.length - 1)
			await shot('redraw-failed')
			await b('只重试失败项').click()
			await expect
				.poll(async () => (await readBatch()).status, { timeout: 50000 })
				.toBe('success')
			const result = await readBatch()
			for (const prior of successful)
				expect(
					result.targets.find((x) => x.targetId === prior.targetId)
						?.candidateIds,
				).toEqual(prior.candidateIds)
			expect(result.targets.map((x) => x.targetId).sort()).toEqual(
				[...ids].sort(),
			)
			const cards = page.locator('[data-compare-item]')
			await expect(cards).toHaveCount(ids.length)
			for (const [i, id] of ids.entries())
				expect((await asset(id))?.currentContent).toEqual(
					beforeDraw[i]?.currentContent,
				)
			await cards.nth(0).locator('[data-current]').click()
			await cards
				.nth(1)
				.locator('[data-compare-option]:not([data-current])')
				.first()
				.click()
			await shot('redraw-candidates', undefined, async (width) => {
				const tops = await cards.evaluateAll((nodes) =>
					nodes.map((n) => n.getBoundingClientRect().top),
				)
				expect(tops.filter((y) => y === tops[0]).length).toBeGreaterThanOrEqual(
					width >= 1920 ? 3 : 2,
				)
			})
			await cards
				.filter({ hasText: '旧校舍走廊' })
				.getByRole('button', { name: '使用位置' })
				.click()
			await expect(cards).toHaveCount(1)
			await expect(page.getByRole('button', { name: /应用选择/ })).toHaveCount(
				0,
			)
			await expect(
				page.getByRole('heading', { name: '使用位置' }),
			).toBeVisible()
			await expect(cards).toContainText('雨中的提灯')
			await shot('redraw-options')
			await b('返回全部候选').click()
			await b('应用选择 · 2 张').click()
			await expect(cards).toHaveCount(ids.length - 2)
			const kept = result.targets[0].targetId
			const adopted = result.targets[1].targetId
			expect((await asset(kept))?.currentContent).toEqual(
				beforeDraw[ids.indexOf(kept)]?.currentContent,
			)
			expect((await asset(adopted))?.revision).toBe(
				(beforeDraw[ids.indexOf(adopted)]?.revision ?? 0) + 1,
			)
			await b('全部保留当前图').click()
			await b(`应用选择 · ${ids.length - 2} 张`).click()
			await expect(page.getByText('没有待选图片')).toBeInViewport()
			await shot('redraw-empty', undefined, async () => {
				const pane = await page
					.getByTestId('comparison')
					.locator('[data-pane-width="main"]')
					.boundingBox()
				const empty = await page.getByText('没有待选图片').boundingBox()
				if (!pane || !empty) throw new Error('未显示重画空态')
				expect(Math.abs((empty.y - pane.y) / pane.height - 0.5)).toBeLessThan(
					0.1,
				)
			})
			await b('返回重画').click()
			server.hold = true
			await b('预览影响').click()
			await b('开始重画').click()
			await b('停止重画').click()
			await expect.poll(async () => (await readBatch()).status).toBe('stopped')
			server.hold = false
			server.release()
		} finally {
			await server.close()
		}
	})
})

test('正式插图 502 · 未收到图时只允许重画选中的这一张', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const server = await pictureServer(page)
			try {
				server.requiredCG = true
				server.illustrationError = 502
				await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
				})
				await callCreator(page, 'crew.start', { workId, autoStart: true })
				const notice = page.getByTestId('studio-unknown')
				await expect(notice).toContainText('未收到 1 张图，服务商可能已计费', {
					timeout: 85000,
				})
				const pending = (
					await callCreator(page, 'crew.items', { workId, status: 'open' })
				).items.find(
					(item) =>
						item.target.id === 'cg-ch0002-dawn' &&
						item.sourceKind === 'asset_failure',
				)
				if (!pending?.imageDeliveryUnknown)
					throw new Error('未绑定到原插图请求')
				const { requestKey, executionId } = pending.imageDeliveryUnknown
				const request = () =>
					callCreator(page, 'crew.item', { workId, itemId: requestKey })
				expect(await request()).toMatchObject({
					status: 'open',
					target: { id: executionId },
				})
				await page
					.getByRole('button', { name: '素材出错', exact: true })
					.click()
				await expect(page.getByTestId('resolution')).toContainText(
					'未收到图片，服务商可能已计费。重画可能重复计费。',
				)
				const actions = page.getByTestId('error-actions')
				await expect(
					actions.getByRole('button', {
						name: /原样重试|换说法重试|改画面再画/,
					}),
				).toHaveCount(0)
				expect(server.illustrationRequests).toBe(1)
				server.illustrationError = undefined
				await actions.getByRole('button', { name: '允许重画这张' }).click()
				await expect.poll(async () => (await request()).status).toBe('resolved')
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'bibleAssets.get', {
									workId,
									assetId: pending.target.id,
								})
							).asset?.status,
						{ timeout: 50000 },
					)
					.toBe('drawn')
				expect(server.illustrationRequests).toBe(2)
				await expect(notice).toHaveCount(0)
			} finally {
				await server.close()
			}
		},
		undefined,
		'未收到的晨光',
	)
})

test('35b · 必需插图出错并跳过后，缺件仍阻止发布', async () => {
	test.setTimeout(180000)
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const server = await pictureServer(page)
			page.setDefaultTimeout(12000)
			const b = (name: string) =>
				page.getByRole('button', { name, exact: true })
			try {
				server.requiredCG = true
				server.illustrationError = 400
				const assetId = 'cg-ch0002-dawn'
				await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
				})
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'chapter',
					scopeId: 'ch0002',
					steps: [
						{
							stepId: 'chapter_paint',
							enabled: true,
							role: 'painter',
							gate: 'auto',
							failurePolicy: 'stop_and_wait',
							maxRetries: 0,
						},
					],
				})
				await callCreator(page, 'crew.start', { workId, autoStart: true })
				const issue = async () =>
					(
						await callCreator(page, 'crew.items', { workId, status: 'open' })
					).items.find((x) => x.target.id === assetId)
				await expect
					.poll(async () => (await issue())?.sourceKind, { timeout: 50000 })
					.toBe('asset_failure')
				const item = await issue()
				if (!item?.failedAttemptId) throw new Error('未产生绘制失败。')
				const published = () =>
					callCreator(page, 'workflow.publication', {
						workId,
						chapterId: 'ch0002',
					})
				expect(
					(
						await callCreator(page, 'workflow.chapter.chain', {
							workId,
							chapterId: 'ch0002',
						})
					).scenes.flatMap((x) => x.assetIds),
				).toContain(assetId)
				expect((await published()).missingRefs).toContain(assetId)
				await b('素材出错').click()
				await b('跳过这张').click()
				await expect(page.getByTestId('resolution')).toContainText(
					'仍缺 1 张，暂不可发布',
				)
				expect(await published()).toMatchObject({
					missingRefs: [assetId],
					playable: false,
					published: false,
				})
				expect(
					await callCreator(page, 'crew.item', { workId, itemId: item.itemId }),
				).toMatchObject({ sourceKind: 'missing', status: 'open' })
				expect(
					(
						await callCreator(page, 'workflow.publication', {
							workId,
							chapterId: 'ch0001',
						})
					).playable,
				).toBe(true)
			} finally {
				await server.close()
			}
		},
		undefined,
		'不可缺的晨光',
	)
})

test('35b · 回看造型提交真实派生范围重画，产出派生表情候选', async () => {
	test.setTimeout(180000)
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const server = await pictureServer(page)
			server.smileChapter = 'ch0001'
			page.setDefaultTimeout(30000)
			page.on('console', (m) => {
				if (m.type() === 'error') console.log(m.text().slice(0, 230))
			})
			try {
				const b = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const asset = async (assetId: string) =>
					(await callCreator(page, 'bibleAssets.get', { workId, assetId }))
						.asset
				const base = 'alice/casual/neutral',
					smile = 'alice/casual/smile'
				const gate = async (kind: string) =>
					await expect
						.poll(
							async () =>
								(
									await callCreator(page, 'crew.items', {
										workId,
										status: 'open',
									})
								).items.map((x) => x.decisionRef?.decisionKind),
							{ timeout: 30000 },
						)
						.toContain(kind)
				const stage = (name: string) =>
					page
						.getByRole('navigation', { name: '制作流程' })
						.getByRole('button', { name, exact: true })
						.click()
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						{
							stepId: 'chapter_inspect',
							enabled: false,
							role: 'art_supervisor',
							gate: 'auto',
						},
					],
				})
				await b('开始制作').click()
				await gate('outline')
				await draw(page, workId, 'main_visual', 'main-visual')
				await stage('目录')
				await b('确认目录').click()
				await gate('choose_style')
				await stage('画风')
				await callCreator(page, 'crew.stop', { workId })
				await b('确认画风').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				await callCreator(page, 'bibleAssets.replaceUpload', {
					workId,
					assetId: base,
					kind: 'character',
					anchorId: 'alice',
					targetRevision: 0,
					dataBase64: (await picture('awu-standing')).toString('base64'),
				})
				await draw(page, workId, base, 'character')
				await b('继续制作').click()
				await gate('choose_outfit')
				await stage('主要角色')
				await b('采用造型').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				await expect
					.poll(
						async () =>
							(await callCreator(page, 'crew.chapters', { workId })).rows[0]
								.published,
						{ timeout: 45000 },
					)
					.toBe(true)
				const old = await asset(base),
					child = await asset(smile)
				expect(child).toMatchObject({ baseAssetId: base, status: 'drawn' })
				await draw(page, workId, base, 'character')
				await page
					.getByRole('navigation', { name: '制作流程' })
					.getByRole('button', { name: '主要角色', exact: true })
					.click()
				await expect(page.getByTestId('visual')).toContainText('回看主要角色')
				await b('候选 1').click()
				await b('查看影响').click()
				await expect(page.getByTestId('impact')).toContainText('涉及 1 张图片')
				await expect(b('重画列出范围')).toBeEnabled()
				const started = page.evaluate(
					(workId) =>
						new Promise<string | null>((done) => {
							const timer = setTimeout(() => {
								stop()
								done(null)
							}, 20000)
							const stop = window.novelive.on('event', ({ event }) => {
								if (
									event.type === 'crew.reworkChanged' &&
									event.payload.workId === workId
								) {
									clearTimeout(timer)
									stop()
									done(event.payload.batchId)
								}
							})
						}),
					workId,
				)
				await b('重画列出范围').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				const batchId = await started
				if (!batchId) throw new Error('回看提交后未收到重画批次。')
				const batch = () =>
					callCreator(page, 'crew.rework.get', { workId, batchId })
				await expect
					.poll(async () => (await batch()).status, { timeout: 45000 })
					.toBe('success')
				const result = await batch()
				expect(result.targets.map((x) => x.targetId)).toEqual([smile])
				const next = await asset(base)
				const derived = await asset(smile)
				expect(next?.revision).toBe((old?.revision ?? 0) + 1)
				expect(next?.currentContent?.contentId).not.toBe(
					old?.currentContent?.contentId,
				)
				expect(derived).toMatchObject({
					status: 'stale',
					revision: (child?.revision ?? 0) + 1,
					currentContent: child?.currentContent,
				})
				const [target] = result.targets
				expect(target).toMatchObject({
					status: 'success',
					inputRef: {
						baseAssetId: base,
						baseRef: { contentId: next?.currentContent?.contentId },
						assetId: smile,
						assetRevision: derived?.revision,
					},
				})
				expect(target.candidateIds.length).toBeGreaterThanOrEqual(1)
			} finally {
				await server.close()
			}
		},
		undefined,
		'微笑的派生范围',
	)
})

test('35b · 采用出错立绘候选，过期筛选只续画派生表情', async () => {
	test.setTimeout(200000)
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const server = await pictureServer(page)
			server.smileChapter = 'ch0001'
			page.setDefaultTimeout(12000)
			page.on('console', (m) => {
				if (m.type() === 'error') console.log(m.text().slice(0, 230))
			})
			try {
				const b = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const asset = async (assetId: string) =>
					(await callCreator(page, 'bibleAssets.get', { workId, assetId }))
						.asset
				await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
				})
				await callCreator(page, 'crew.start', { workId, autoStart: true })
				await expect
					.poll(
						async () =>
							(await callCreator(page, 'crew.chapters', { workId })).rows.map(
								(x) => x.published,
							),
						{ timeout: 65000 },
					)
					.toEqual([true, true])
				const base = 'alice/casual/neutral',
					smile = 'alice/casual/smile'
				const old = await asset(base),
					child = await asset(smile)
				expect(child).toMatchObject({ baseAssetId: base, status: 'drawn' })
				server.inspect = true
				await draw(page, workId, base, 'character', true)
				server.inspect = false
				await b('素材出错').click()
				await b('采用这张').click()
				await expect
					.poll(async () => (await asset(base))?.revision)
					.toBe((old?.revision ?? 0) + 1)
				await expect
					.poll(async () => (await asset(smile))?.status)
					.toBe('stale')
				const stale = (
					await callCreator(page, 'crew.rework.scope', { workId })
				).targets.filter((x) => x.stale)
				expect(stale.map((x) => x.targetId)).toEqual([smile])
				await b('返回制作台').first().click()
				await b('重画').click()
				await page.getByRole('tab', { name: '单张' }).click()
				await page.getByRole('tab', { name: '只看过期' }).click()
				const tile = page.getByTestId('redraw-tile')
				await expect(tile).toHaveCount(1)
				await expect(tile).toContainText('爱丽丝')
				await tile.getByRole('button').first().click()
				await b('造型不一致').click()
				await b('预览影响').click()
				await b('开始重画').click()
				await expect(page.getByTestId('comparison')).toBeVisible()
				const batchId = await page.evaluate(
					(id) => sessionStorage.getItem(`redraw:${id}`),
					workId,
				)
				if (!batchId) throw new Error('缺少续画批次。')
				const batch = () =>
					callCreator(page, 'crew.rework.get', { workId, batchId })
				expect((await batch()).targets.map((x) => x.targetId)).toEqual([smile])
				await expect
					.poll(async () => (await batch()).status, { timeout: 40000 })
					.toBe('success')
				await page
					.locator('[data-compare-option]:not([data-current])')
					.first()
					.click()
				await b('应用选择 · 1 张').click()
				await expect
					.poll(async () => (await asset(smile))?.status)
					.toBe('drawn')
				expect((await asset(smile))?.revision).toBeGreaterThan(
					child?.revision ?? 0,
				)
				expect((await asset(base))?.revision).toBe((old?.revision ?? 0) + 1)
				expect(
					(
						await callCreator(page, 'crew.rework.scope', { workId })
					).targets.find((t) => t.targetId === smile)?.stale,
				).toBe(false)
			} finally {
				await server.close()
			}
		},
		undefined,
		'造型续画',
	)
})
