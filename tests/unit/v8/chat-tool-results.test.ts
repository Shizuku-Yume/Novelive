import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { replayScenario } from '../../fixtures/crew-decisions'
import { kernelSseTurn } from '../../fixtures/kernel-sse'
import { upload } from '../../fixtures/v8-k6'
import { scope } from '../../fixtures/work-packages/series'

const { workId } = scope
const chapterId = 'ch-1'

it('制片核对流程、目录、原文和人物，重开后只展示结果并保留原文出处', async () => {
	await replayScenario(
		async (h, p) => {
			await p.writeFile(projectFiles.chapterText(chapterId), '灯下，雨声渐远。')
			await p.write(projectFiles.character(scope, 'private_rin'), {
				formatVersion,
				entries: [
					{
						id: 'private_rin',
						name: '凛',
						aliases: ['小凛'],
						status: 'confirmed',
						speech: '短句',
						identity: '资料：assets/private.png',
						appearance: { description: '银发' },
						references: [
							{ path: 'assets/private.png', description: '人物参考' },
						],
					},
				],
			})
			const { session } = await h.call('session.open', {
				workId,
				role: 'producer',
				anchorKind: 'work',
				anchorId: workId,
			})
			const address = { workId, sessionId: session.sessionId }
			await h.call('session.send', {
				...address,
				text: '核对流程、目录、首段和凛的设定',
			})
			await h.settled()
			await h.restart()
			const { entries } = await h.call('session.get', address)
			const activities = entries.flatMap((e) =>
				e.activity ? [e.activity] : [],
			)
			expect(activities.map((a) => a.layout)).toEqual([
				'steps',
				'list',
				'source',
				'fields',
			])
			const [plan, directory, source, character] = activities
			expect(plan.rows[0].label).toBe('作品状态')
			expect(plan.rows[0].step).toBeUndefined()
			expect(plan.rows[1]).toMatchObject({
				label: '卷大纲与资料整理',
				step: { index: 1, role: 'archivist', gate: 'manual' },
			})
			expect(directory.rows.some((r) => r.label.includes('雨中庭院 1'))).toBe(
				true,
			)
			expect(source.rows[1]).toMatchObject({
				value: '灯下，雨声渐远。',
				citation: { anchors: [{ originalParagraphId: 'p0001' }] },
			})
			expect(character.rows).toContainEqual(
				expect.objectContaining({ label: '说话方式', value: '短句' }),
			)
			expect(JSON.stringify(character)).not.toMatch(
				/private_rin|private\.png|bible_read/,
			)
		},
		() => ({
			offlineTurn(n) {
				if (n === 1)
					return kernelSseTurn('', [
						{ name: 'workflow_read_plan', args: {} },
						{ name: 'source_read', args: {} },
						{ name: 'source_read', args: { chapterId } },
						{
							name: 'bible_read',
							args: { collection: 'character', id: 'private_rin' },
						},
					])
			},
		}),
	)
})

it('美术查询可查看已采用的场景图，替换后旧会话不能错配新图', async () => {
	await replayScenario(
		async (h) => {
			const id = 'courtyard/day'
			const first = await upload(h, id, 'navy', 0, 'location')
			const { session } = await h.call('session.open', {
				workId,
				role: 'producer',
				anchorKind: 'work',
				anchorId: workId,
			})
			const address = { workId, sessionId: session.sessionId }
			await h.call('session.send', { ...address, text: '查一下庭院背景' })
			await h.settled()
			async function history() {
				const { entries } = await h.call('session.get', address)
				return entries.flatMap((e) => (e.activity ? [e.activity] : []))
			}
			const [original] = await history()
			expect(original.layout).toBe('media')
			expect(original.rows).toHaveLength(1)
			expect(original.rows[0].cachePath).toBe(
				`crew/${first.currentContent.contentId}.webp`,
			)
			expect(original.rows[0].label).not.toContain(id)
			const next = await upload(
				h,
				id,
				'orange',
				first.asset.revision,
				'location',
			)
			expect(next.currentContent.contentId).not.toBe(
				first.currentContent.contentId,
			)
			await h.restart()
			const [stale] = await history()
			expect(stale.rows[0].cachePath).toBeUndefined()
		},
		() => ({
			offlineTurn(n) {
				if (n === 1)
					return kernelSseTurn('', [
						{
							name: 'assets_read',
							args: { action: 'search', query: 'courtyard' },
						},
					])
			},
		}),
	)
})
