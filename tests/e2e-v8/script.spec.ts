import { expect, test } from '@playwright/test'
import { openPlay } from './support/player-paths'
import { callCreator, publishV8Chapter } from './support/project'
import { holdTurn } from './support/source-turn'
import { localCrew, onStudio } from './support/studio'

test('应用后从改动处重看正式稿，不覆盖读者主线或快存', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const player = page.locator('.nl-player')
		const progress = () =>
			page.evaluate((id) => window.novelive.host.progress?.load(id), workId)
		await openPlay(page)
		await expect(player).toHaveAttribute('data-sentence-id', '0001')
		await button('快存').click()
		await expect
			.poll(
				async () => (await progress())?.saves[0]?.snapshot.position.sentenceId,
			)
			.toBe('0001')
		await button('返回作品页').click()
		await button('剧本').click()
		const before = await progress()
		expect(before?.mainline?.sentenceId).toBe('0001')
		const replay = button('从改动处重看')
		await expect(replay).toHaveCount(0)
		const revised = '你终于肯来了。'
		await page
			.getByRole('textbox', { name: '第 2 行', exact: true })
			.fill(revised)
		await button('应用修改').click()
		await button('确认应用').click()
		await expect(replay).toBeVisible()
		const changed = page.locator('[data-testid="script-line"][data-playing]')
		await expect(
			changed.getByRole('textbox', { name: '第 2 行', exact: true }),
		).toHaveValue(revised)
		await expect(changed).toBeInViewport()
		await shot('script-applied')
		await replay.click()
		await expect(player).toHaveAttribute('data-sentence-id', '0002')
		await expect(player.locator('.nl-text-display')).toContainText(revised)
		await expect(button('快存')).toBeDisabled()
		await page.keyboard.press('F5')
		await button('返回剧本').click()
		await expect(page.getByTestId('draft-stage')).toContainText(revised)
		expect(await progress()).toEqual(before)
	})
})

test('从改动处重看先播放句前停顿，再显示目标句并能继续', async () => {
	await onStudio(test.info(), async (page, { workId }) => {
		await publishV8Chapter(page, workId)
		const chapterId = 'ch0001'
		const { chapter } = await callCreator(page, 'editor.snapshot', {
			workId,
			chapterId,
		})
		const { sceneId, sourceIds, nvs } = chapter.scenes[0]
		const revised = nvs.replace(
			'alice: 你终于来了。',
			'@zoom 1.15 target center duration 0.2\n@wait 2 #a001\nalice: 你终于来了。',
		)
		await callCreator(page, 'crew.draft.put', {
			workId,
			ownerId: chapterId,
			kind: 'script',
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
			content: {
				scenes: [
					{ sceneId, sourceIds, nvs: `${revised}\n: 门又关上了。 #a002` },
				],
			},
		})
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		await button('剧本').click()
		await button('应用修改').click()
		await button('确认应用').click()
		await button('从改动处重看').click()
		const player = page.locator('.nl-player')
		// A committed wait beat is idle and text-free. Startup alone is not enough.
		await expect(
			player.locator(
				'.nl-player-stage[aria-busy="false"] .nl-player-overlay:empty',
			),
		).toBeAttached()
		await expect(player).toHaveAttribute('data-sentence-id', '0002')
		await expect(player.locator('.nl-player-text')).toHaveAttribute(
			'data-text-finished',
			'true',
		)
		await page.keyboard.press('PageDown')
		await expect(player).toHaveAttribute('data-sentence-id', 'a002')
	})
})

test('应用对照按新稿顺序列出登场、推近、台词修改和恢复全景', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		const chapterId = 'ch0001'
		const { chapter } = await callCreator(page, 'editor.snapshot', {
			workId,
			chapterId,
		})
		const { sceneId, sourceIds, nvs } = chapter.scenes[0]
		const revised = nvs.replace(
			'alice: 你终于来了。 #0002',
			[
				'@show alice/casual/neutral left',
				'@zoom 1.15 target left duration 0.4',
				'alice: 我等了好久。 #0002',
				'@zoom 1 target stage duration 0.4',
			].join('\n'),
		)
		await callCreator(page, 'crew.draft.put', {
			workId,
			ownerId: chapterId,
			kind: 'script',
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
			content: { scenes: [{ sceneId, sourceIds, nvs: revised }] },
		})
		await page.getByRole('button', { name: '剧本', exact: true }).click()
		await page.getByRole('button', { name: '应用修改', exact: true }).click()
		const review = page.getByTestId('script-apply')
		await expect(
			review.locator('[data-kind="before"], [data-kind="after"]'),
		).toHaveText([
			/新增.*登场.*爱丽丝.*左侧/s,
			/新增.*镜头焦点.*左侧 1\.15×.*0\.4 秒/s,
			/原稿.*你终于来了。/s,
			/修改.*我等了好久。/s,
			/新增.*镜头焦点.*全景 1×.*0\.4 秒/s,
		])
		await expect(review).not.toContainText(/@show|@zoom|#0002|alice\/casual/)
		await shot('script-mixed-diff')
	})
})

test('C16 / B10 / R617：文档编辑、独立字段合并、应用与可玩发布', async () => {
	test.setTimeout(360000)
	await onStudio(test.info(), async (page, { workId }, shot, resize) => {
		page.setDefaultTimeout(15000)
		await publishV8Chapter(page, workId)
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const at = { workId, chapterId: 'ch0001' }
		const player = () => callCreator(page, 'production.playerChapter', at)
		const original = await player()
		const key = {
			workId,
			ownerId: at.chapterId,
			kind: 'script' as const,
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
		}
		const draft = async () =>
			(await callCreator(page, 'crew.draft.get', key)).draft
		const ui = page.getByTestId('script')
		const lines = ui.getByTestId('script-line')
		const line = (n: number) =>
			ui.getByRole('textbox', { name: '第 ' + n + ' 行', exact: true })
		const saved = async () =>
			expect(ui.getByText('已暂存', { exact: true })).toBeVisible()
		await button('剧本').click()
		await expect(lines).toHaveCount(2)
		await expect(line(2)).toHaveValue(/你终于来了/)
		await expect(button('应用修改')).toBeDisabled()
		await expect(ui.locator('[data-reading-width="820"]')).toBeVisible()
		await expect(ui.getByTestId('scene-aside')).toBeHidden()
		await shot('script')
		const clean = await callCreator(page, 'crew.chapters', { workId })
		const queue = async () =>
			(await callCreator(page, 'crew.queue', {})).entries.find(
				(e) => e.workId === workId,
			)?.activeTaskIds
		const priorTasks = await queue()
		await line(1).fill('暂不应用。')
		await saved()
		await expect.poll(draft).not.toBeNull()
		await line(1).press('Control+z')
		await saved()
		await expect.poll(draft).toBeNull()
		await expect(button('应用修改')).toBeDisabled()
		expect(
			(await callCreator(page, 'crew.chapters', { workId })).rows[0].revision,
		).toBe(clean.rows[0].revision)
		expect((await player()).publication).toEqual(original.publication)
		expect(await queue()).toEqual(priorTasks)
		await resize(1920, 1080)
		await expect(ui.getByTestId('scene-aside')).toBeVisible()
		await expect(ui.getByTestId('scene-aside')).toContainText('爱丽丝')
		await line(1).fill('细雨落在长廊尽头。')
		await saved()
		await button('应用修改').click()
		await button('确认应用').click()
		await expect
			.poll(async () => (await player()).script)
			.toContain('细雨落在长廊尽头。')
		expect((await player()).publication).not.toEqual(original.publication)
		await expect(button('应用修改')).toBeDisabled()
		// B10: another writer commits through K4 while the open editor still owns its
		// original snapshot. Untouched fields merge; the same field must show three versions.
		async function concurrent(lineId: string, previous: string, next: string) {
			const { chapter } = await callCreator(page, 'editor.snapshot', at)
			const { draft } = await callCreator(page, 'crew.draft.put', {
				workId,
				kind: 'script',
				ownerId: at.chapterId,
				baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
					.rows[0].revision,
				partId: 'other-editor',
				content: {
					edits: [
						{
							sceneId: chapter.scenes[0].sceneId,
							edit: { kind: 'text', lineId, previous, next },
						},
					],
				},
			})
			const id = { workId, draftId: draft.draftId }
			const { impactRef } = await callCreator(page, 'editor.previewImpact', id)
			await callCreator(page, 'editor.applyDraft', { ...id, impactRef })
		}
		await line(1).fill('长廊有回声。')
		await saved()
		await concurrent(
			'0002',
			'alice: 你终于来了。',
			'alice: 你终于来了。她轻声说。',
		)
		await button('应用修改').click()
		await button('确认应用').click()
		await expect(line(2)).toHaveValue(/轻声说/)
		await expect(line(1)).toHaveValue('长廊有回声。')
		await line(1).fill('长廊没有回声。')
		await saved()
		await concurrent('0001', ': 长廊有回声。', ': 有人从长廊经过。')
		await button('应用修改').click()
		const conflict = page.getByTestId('script-conflict')
		for (const value of ['长廊有回声。', '长廊没有回声。', '有人从长廊经过。'])
			await expect(conflict).toContainText(value)
		await shot('script-conflict')
		await button('改用现稿').click()
		await expect(line(1)).toHaveValue('有人从长廊经过。')
		const crew = await localCrew(page)
		const gate = await holdTurn(page, crew.baseUrl)
		try {
			for (const choice of ['按新稿重来', '旧批次跑完']) {
				const scope = await callCreator(page, 'crew.rework.scope', {
					workId,
					chapterIds: [at.chapterId],
				})
				const target = scope.targets.find(
					(row) => row.targetId === 'corridor/day',
				)
				if (!target) throw new Error('Missing actual downstream image')
				if (choice === '旧批次跑完') crew.holdNextImages(true)
				const args = {
					workId,
					actionKind: 'batch_redraw' as const,
					targets: [target.targetId],
					reason: '让雨滴在灯下更清晰',
				}
				const { previewRef } = await callCreator(
					page,
					'crew.rework.preview',
					args,
				)
				const { batchId } = await callCreator(page, 'crew.rework.propose', {
					...args,
					previewRef,
					start: true,
				})
				if (!batchId) throw new Error('Missing downstream batch')
				if (choice === '按新稿重来') {
					await gate.wait()
					expect(gate.requests[0]).toContain('art_paint')
				} else await crew.waitForHeldImage()
				const prior = await callCreator(page, 'crew.rework.get', {
					workId,
					batchId,
				})
				expect(prior.targets[0].status).toBe('running')
				const text = choice === '旧批次跑完' ? '第一盏灯亮了。' : '雨渐渐停了。'
				await line(1).fill(text)
				await saved()
				await button('应用修改').click()
				const impact = page.getByTestId('script-impact')
				await expect(impact).toContainText('进行中的下游任务')
				await expect(button('确认应用')).toBeDisabled()
				await impact.getByRole('tab', { name: choice }).click()
				if (choice === '旧批次跑完') await shot('script-inflight')
				await button('确认应用').click()
				await expect(button('应用修改')).toBeDisabled()
				await expect.poll(async () => (await player()).script).toContain(text)
				const after = await callCreator(page, 'crew.rework.get', {
					workId,
					batchId,
				})
				expect(after.targets[0].inputRef).toEqual(prior.targets[0].inputRef)
				if (choice === '按新稿重来') {
					expect(after.targets[0].status).toBe('stopped')
					gate.release()
					await expect
						.poll(
							() => crew.requests.filter((r) => r.roleHint === 'image').length,
						)
						.toBeGreaterThan(0)
					await expect
						.poll(
							async () =>
								(
									await callCreator(page, 'crew.rework.scope', {
										workId,
										chapterIds: [at.chapterId],
									})
								).targets.find((t) => t.targetId === target.targetId)?.inputRef
									.inputChapterRevision,
						)
						.toBeGreaterThan(
							Number(prior.targets[0].inputRef.inputChapterRevision),
						)
				} else expect(after.targets[0].status).toBe('running')
				crew.holdNextImages(false)
				crew.releaseHeldImages()
				await expect
					.poll(
						async () =>
							(await callCreator(page, 'crew.rework.get', { workId, batchId }))
								.targets[0].status,
					)
					.not.toBe('running')
				await expect
					.poll(
						async () => (await callCreator(page, 'crew.queue', {})).slotState,
					)
					.toBe('idle')
			}
		} finally {
			crew.releaseHeldImages()
			await gate.close()
			await crew.close()
		}

		const ready = await player()
		key.baseRevision = (
			await callCreator(page, 'crew.chapters', { workId })
		).rows[0].revision
		await line(2).press('Enter')
		await expect(lines).toHaveCount(3)
		await expect(lines.nth(2)).toContainText('爱丽丝')
		await line(3).fill('这把钥匙归你。')
		await line(3).press('Control+d')
		await expect(lines).toHaveCount(4)
		await line(4).fill('下一次别走散。')
		await line(4).press('Alt+ArrowUp')
		await expect(line(3)).toHaveValue('下一次别走散。')
		await line(3).press('Control+z')
		await expect(line(3)).toHaveValue('这把钥匙归你。')
		await line(4).press('@')
		await page
			.getByTestId('line-menu')
			.getByRole('button', { name: '旁白' })
			.click()
		await expect(lines.nth(3)).toContainText('旁白')
		await lines.nth(2).hover()
		await button('选择第 3 行').click()
		await lines.nth(3).hover()
		await button('选择第 4 行').click({ modifiers: ['Shift'] })
		await button('改说话人').click()
		await page
			.getByTestId('line-menu')
			.getByRole('button', { name: '爱丽丝' })
			.click()
		await expect(lines.nth(3)).toContainText('爱丽丝')
		await lines.nth(3).hover()
		await lines
			.nth(3)
			.getByRole('button', { name: '拖动台词' })
			.dragTo(lines.nth(2), { targetPosition: { x: 80, y: 3 } })
		await expect(line(3)).toHaveValue('下一次别走散。')
		await saved()
		await expect
			.poll(async () => (await draft())?.content.scenes?.[0].nvs)
			.toContain('这把钥匙归你。')
		expect((await player()).script).toEqual(ready.script)
		await button('设定集').click()
		await button('剧本').click()
		await expect(line(3)).toHaveValue('下一次别走散。')
		await expect(button('撤销')).toBeDisabled()
		await lines.nth(1).hover()
		await button('编辑第 2 行细节').click()
		await page.getByRole('tab', { name: '内心独白' }).click()
		await ui.getByRole('textbox', { name: '显示名' }).fill('提灯者')
		await button('强调').click()
		await ui.getByRole('textbox', { name: '读音' }).fill('に')
		await button('注音').click()
		await button('变速').click()
		await button('停顿').click()
		await ui.getByText('演出与表情', { exact: true }).click()
		await page.getByRole('tab', { name: '左侧' }).click()
		await ui
			.getByRole('button', { name: /爱丽丝 · 表情/ })
			.last()
			.click()
		await saved()
		const text = (await draft())?.content.scenes?.[0].nvs
		for (const token of [
			'alice (inner) as 提灯者',
			'{em}',
			'{ruby に}',
			'{speed 1}',
			'{wait 1}',
			'@show alice/casual/smile left',
		])
			expect(text).toContain(token)
		await shot('script-inspector', page.getByTestId('line-inspector'))
		await button('收起细节').click()
		await button('应用修改').click()
		await expect(page.getByTestId('script-impact')).toContainText('正式剧本')
		await expect(page.getByText('旧批次跑完')).toHaveCount(0)
		await shot('script-apply')
		await button('确认应用').click()
		await expect(button('应用修改')).toBeDisabled()
		expect(
			(await callCreator(page, 'editor.snapshot', at)).chapter.scenes[0].nvs,
		).toContain('这把钥匙归你。')
		expect(await draft()).toBeNull()
		expect((await player()).script).toContain('这把钥匙归你。')
	})
})

test('B10：两行独立表情异步交错，分别先提交另一稿和当前稿', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			await publishV8Chapter(page, workId)
			const at = { workId, chapterId: 'ch0001' }
			const snapshot = async () =>
				(await callCreator(page, 'editor.snapshot', at)).chapter.scenes[0]
			const revision = async () =>
				(await callCreator(page, 'crew.chapters', { workId })).rows[0].revision
			const ui = page.getByTestId('script')
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const neutral = 'alice/casual/neutral'
			const smile = 'alice/casual/smile'
			async function chooseFirst(face: string) {
				await ui.getByTestId('script-line').first().hover()
				await button('编辑第 1 行细节').click()
				await ui.getByText('演出与表情', { exact: true }).click()
				const faces = ui.getByRole('button', { name: /爱丽丝 · 表情/ })
				await expect(faces).toHaveCount(2)
				await faces.nth(face === smile ? 1 : 0).click()
				await expect(ui.getByText('已暂存', { exact: true })).toBeVisible()
				await button('收起细节').click()
			}
			async function confirm() {
				await button('应用修改').click()
				await button('确认应用').click()
				await expect(button('应用修改')).toBeDisabled()
			}
			await button('剧本').click()
			await chooseFirst(smile)
			await confirm()
			const { sceneId, nvs } = await snapshot()
			// Both expressions are real W4 assets, in the same slot, on two
			// different stable sentences. Compare the entire scene (including IDs).
			const initial = '你终于来了。'
			const scene = (first: string, second: string, text = initial) =>
				nvs
					.replace(`@show ${smile} center\n: `, `@show ${first} center\n: `)
					.replace(
						`@show ${neutral} center\nalice: ${initial} #0002`,
						`@show ${second} center\nalice: ${text} #0002`,
					)
			expect(nvs).toContain(`@show ${smile} center\n: `)
			expect(nvs).toContain(`@show ${neutral} center\nalice: ${initial} #0002`)
			for (const otherFirst of [true, false]) {
				const key = {
					workId,
					kind: 'script' as const,
					ownerId: at.chapterId,
					baseRevision: await revision(),
				}
				// Swap faces, so a lost or duplicated change is observable in either order.
				const [firstBefore, secondBefore] = otherFirst
					? [smile, neutral]
					: [neutral, smile]
				expect((await snapshot()).nvs).toBe(scene(firstBefore, secondBefore))
				const other = { ...key, partId: 'expression-editor' }
				const { draft } = await callCreator(page, 'crew.draft.put', {
					...other,
					content: {
						edits: [
							{
								sceneId,
								edit: {
									kind: 'expression',
									lineId: '0002',
									previous: secondBefore,
									next: firstBefore,
								},
							},
						],
					},
				})
				// Hold the other editor between its durable write and its actual
				// preview. Neither the IPC nor the creator responses are intercepted.
				const gate = Promise.withResolvers<void>()
				const commit = gate.promise.then(async () => {
					const id = { workId, draftId: draft.draftId }
					const { impactRef } = await callCreator(
						page,
						'editor.previewImpact',
						id,
					)
					return callCreator(page, 'editor.applyDraft', { ...id, impactRef })
				})
				await chooseFirst(secondBefore)
				// In reverse order the local author also edits line 2's independent
				// text field. The delayed expression must not restore the old words.
				const text = otherFirst ? initial : '你也听见雨声了吗？'
				if (!otherFirst) {
					await ui
						.getByRole('textbox', { name: '第 2 行', exact: true })
						.fill(text)
					await expect(ui.getByText('已暂存', { exact: true })).toBeVisible()
				}
				expect(
					(await callCreator(page, 'crew.draft.get', key)).draft?.content
						.scenes?.[0].nvs,
				).toBe(scene(secondBefore, secondBefore, text))
				expect(
					(await callCreator(page, 'crew.draft.get', other)).draft?.draftId,
				).toBe(draft.draftId)
				expect(await revision()).toBe(key.baseRevision)
				expect((await snapshot()).nvs).toBe(scene(firstBefore, secondBefore))
				if (!otherFirst) {
					await confirm()
					expect(await revision()).toBe(key.baseRevision + 1)
					expect((await snapshot()).nvs).toBe(
						scene(secondBefore, secondBefore, text),
					)
				}
				gate.resolve()
				const result = await commit
				expect(result.writes[0].revision).toBe(
					key.baseRevision + (otherFirst ? 1 : 2),
				)
				if (otherFirst) {
					expect((await snapshot()).nvs).toBe(scene(firstBefore, firstBefore))
					await confirm()
				}
				expect(await revision()).toBe(key.baseRevision + 2)
				expect((await snapshot()).nvs).toBe(
					scene(secondBefore, firstBefore, text),
				)
				await button('设定集').click()
				await button('剧本').click()
				await expect(ui.getByTestId('script-line')).toHaveCount(2)
				await expect(button('应用修改')).toBeDisabled()
				const reopened = await callCreator(page, 'editor.open', at)
				try {
					expect(reopened.chapter.scenes[0]).toMatchObject({
						sceneId,
						nvs: scene(secondBefore, firstBefore, text),
					})
				} finally {
					await callCreator(page, 'editor.close', {
						...at,
						editorId: reopened.editorId,
					})
				}
			}
		},
		'雨夜神情',
	)
})
