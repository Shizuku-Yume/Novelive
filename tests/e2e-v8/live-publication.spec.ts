import type { DraftContent } from '@novelive/creator/contract'
import { expect, test } from '@playwright/test'
import { callCreator, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('S43 · 发布后的文字、表情与删句刷新打开的舞台', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const at = { workId, chapterId: 'ch0001' }
			await publishV8Chapter(page, workId, { artwork: true })
			await page.getByRole('button', { name: '试玩', exact: true }).click()
			const player = page.locator('.nl-player')
			const stage = player.locator('.nl-player-stage')
			const dialogue = stage.locator('.nl-text-display')
			const toast = page.getByText('已更新', { exact: true })
			const first = '夜色沉沉，细雨敲打着旧校舍的玻璃窗。'
			await expect(dialogue).toContainText(first)
			await expect(stage.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await page.keyboard.press('PageDown')
			await expect(dialogue).toContainText('你终于来了。')
			await expect(player).toHaveAttribute('data-sentence-id', '0002')
			const url = page.url()
			const original = await stage.boundingBox()
			const read = () => callCreator(page, 'production.playerChapter', at)
			const events = await page.evaluateHandle(({ workId, chapterId }) => {
				const ids: (string | undefined)[] = []
				const off = window.novelive.on('event', ({ scope, scopeId, event }) => {
					if (
						scope === 'work' &&
						scopeId === workId &&
						event.type === 'chapter.changed' &&
						event.payload.chapterId === chapterId
					)
						ids.push(event.payload.publicationId)
				})
				return { ids, off }
			}, at)
			const published: string[] = []
			const current = async () =>
				(await callCreator(page, 'editor.snapshot', at)).chapter.scenes[0]
			async function apply(content: DraftContent, sentence: string) {
				await expect(toast).toBeHidden()
				const before = await read()
				if (!before.publication?.publicationId)
					throw new Error('修改剧本前没有可玩发布')
				const { draft } = await callCreator(page, 'crew.draft.put', {
					workId,
					ownerId: at.chapterId,
					kind: 'script',
					baseRevision: before.publication.chapterRevision,
					content,
				})
				const key = { workId, draftId: draft.draftId }
				const { impactRef } = await callCreator(
					page,
					'editor.previewImpact',
					key,
				)
				const receipt = await callCreator(page, 'editor.applyDraft', {
					...key,
					impactRef,
				})
				const after = await read()
				const id = after.publication?.publicationId
				if (!id) throw new Error('剧本交付后没有可玩发布')
				expect(id).not.toBe(before.publication.publicationId)
				expect(receipt.publicationId).toBe(id)
				expect(after.publication?.chapterRevision).toBe(
					receipt.writes[0].revision,
				)
				await expect(toast).toBeVisible()
				published.push(id)
				expect(await events.evaluate(({ ids }) => ids)).toEqual(published)
				await expect(player).toHaveAttribute('data-chapter-id', at.chapterId)
				await expect(player).toHaveAttribute('data-sentence-id', sentence)
				expect(page.url()).toBe(url)
				expect(await stage.boundingBox()).toEqual(original)
				return after
			}
			try {
				const edited = '灯光照在门边的钥匙上。'
				const { sceneId } = await current()
				await apply(
					{
						edits: [
							{
								sceneId,
								edit: {
									kind: 'text',
									lineId: '0002',
									previous: 'alice: “你终于来了。”',
									next: `alice: “${edited}”`,
								},
							},
						],
					},
					'0002',
				)
				await expect(dialogue).toContainText(edited)
				// The script UI sends full scenes, not individual edits, for structural changes.
				const neutral = 'alice/casual/neutral'
				const smile = 'alice/casual/smile'
				const portrait = await current()
				const priorPath = (await read()).registry.entries.find(
					(e) => e.id === neutral,
				)?.path
				expect(priorPath).toBeTruthy()
				const paths = new Set<string>()
				const capture = (request: { url(): string }) =>
					paths.add(decodeURIComponent(request.url()))
				page.on('request', capture)
				const next = await apply(
					{
						scenes: [
							{
								sceneId,
								sourceIds: portrait.sourceIds,
								nvs: portrait.nvs.replace(
									`@show ${neutral} center`,
									`@show ${smile} center`,
								),
							},
						],
					},
					'0002',
				)
				const updatedPath = next.registry.entries.find(
					(e) => e.id === smile,
				)?.path
				expect(updatedPath).toBeTruthy()
				expect(updatedPath).not.toBe(priorPath)
				await expect(dialogue).toContainText(edited)
				await page.getByRole('button', { name: '快存', exact: true }).click()
				await expect(page.getByText('存档成功', { exact: true })).toBeVisible()
				page.off('request', capture)
				expect([...paths].some((url) => url.endsWith('/' + updatedPath))).toBe(
					true,
				)
				const saved = await page.evaluate(async (id) => {
					const data = await window.novelive.host.progress?.load(id)
					return data?.saves.find((entry) => entry.slot.kind === 'quick')
						?.snapshot
				}, workId)
				expect(saved?.stage.sprites.center?.assetId).toBe(smile)
				expect(saved?.position.sentenceId).toBe('0002')
				// Removing the last sentence and its cues leaves the preceding sentence
				// in the same scene as the player's nearest remaining position.
				const last = await current()
				const lines = last.nvs.split('\n')
				const remaining = lines.slice(
					0,
					lines.findIndex((line) => line.endsWith('#0001')) + 1,
				)
				const reduced = await apply(
					{
						scenes: [
							{
								sceneId,
								sourceIds: last.sourceIds,
								nvs: remaining.join('\n') + '\n',
							},
						],
					},
					'0001',
				)
				expect(reduced.script).not.toContain('#0002')
				await expect(dialogue).toContainText(first)
			} finally {
				await events.evaluate(({ off }) => off())
				await events.dispose()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
