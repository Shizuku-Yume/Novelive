import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { buildWriterDraftContext } from '../../../packages/creator/src/crew/roles'
import { createArtDirectTool } from '../../../packages/creator/src/crew/tools/art/direct'
import {
	readSceneScript,
	saveSceneScript,
} from '../../../packages/creator/src/domain/script'
import { replayScenario } from '../../fixtures/crew-decisions'
import { chapterId, ref, sceneId, volumeId, workId } from '../../fixtures/v8-k6'

it('路人的立绘编号跟着说话人走，写下一章时把前文的路人告诉编剧', () =>
	replayScenario(async (h, p) => {
		const chapter = await p.read(projectFiles.chapter(ref))
		await p.write(projectFiles.chapter(ref), {
			...chapter,
			sceneIds: [sceneId],
		})
		await saveSceneScript(p, {
			ref,
			sceneId,
			source: `scene 街口\nsource ${chapter.paragraphIds[0]}\n\nshopkeeper as 水果摊老板: 买不买？ #1111\n`,
			actor: 'writer',
		})
		const { session } = await h.call('session.open', {
			workId,
			role: 'director',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const result = await createArtDirectTool({
			project: p,
			workId,
			volumeId,
			role: 'director',
			sessionId: session.sessionId,
		}).execute('direct', {
			chapterId,
			summary: '让摊主的表情随争论变化。',
			scenes: [
				{
					sceneId,
					directives: [
						{
							atLineId: '',
							op: 'face',
							asset: 'fruit_stall_owner/merchant/neutral',
						},
						{
							atLineId: '#ffff',
							op: 'face',
							asset: 'fruit_stall_owner/merchant/angry',
						},
						{ atLineId: '', op: 'bg', asset: 'nowhere/day' },
					],
					newAssets: [
						{
							id: 'fruit_stall_owner/merchant/neutral',
							kind: 'character',
							name: '水果摊老板·卡德蒙',
							description: '中年男子',
						},
					],
				},
			],
		})
		expect(result.details?.plannedAssetIds).toEqual([
			'shopkeeper/merchant/neutral',
			'shopkeeper/merchant/angry',
		])
		// 行号不对、素材没登记都只影响那一条，其余演出照常写入。
		const { source } = await readSceneScript(p, ref, sceneId)
		expect(source).toContain(
			'@face shopkeeper/merchant/neutral\n@face shopkeeper/merchant/angry\nshopkeeper as',
		)
		expect(source).not.toContain('nowhere')

		const next = { ...ref, chapterId: 'ch-next' }
		await p.write(projectFiles.chapter(next), {
			formatVersion,
			chapterId: next.chapterId,
			title: '下一章',
			paragraphIds: ['p0001'],
			sceneIds: [],
			cg: [],
		})
		await p.writeFile(
			projectFiles.chapterText(next.chapterId),
			'他又来到水果摊。\n',
		)
		p.store.upsertChapter({
			workId,
			volumeId,
			chapterId: next.chapterId,
			title: '下一章',
			seq: 99,
			status: 'pending',
		})
		const { bible } = await buildWriterDraftContext(p, next)
		expect(bible).toContain('`shopkeeper` 水果摊老板')
	}))

it('导演漏登记常态立绘时按设定集补上，人物照常出场', () =>
	replayScenario(async (h, p) => {
		const chapter = await p.read(projectFiles.chapter(ref))
		await p.write(projectFiles.chapter(ref), {
			...chapter,
			sceneIds: [sceneId],
		})
		await saveSceneScript(p, {
			ref,
			sceneId,
			source: `scene 关上\nsource ${chapter.paragraphIds[0]}\n\n: 关上来了人。 #aaaa\nguan: 请进。 #bbbb\n`,
			actor: 'writer',
		})
		await p.write(
			projectFiles.character({ level: 'work', volumeId, workId }, 'guan'),
			{
				formatVersion,
				entries: [
					{
						id: 'guan',
						name: '关尹喜',
						aliases: [],
						identity: '关官',
						costumes: [
							{ id: 'official', name: '官服', description: '深色官服。' },
						],
						status: 'confirmed',
					},
				],
			},
		)
		const { session } = await h.call('session.open', {
			workId,
			role: 'director',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const result = await createArtDirectTool({
			project: p,
			workId,
			volumeId,
			role: 'director',
			sessionId: session.sessionId,
		}).execute('direct', {
			chapterId,
			summary: '关尹喜登场，随后露出笑容。',
			scenes: [
				{
					sceneId,
					directives: [
						{ atLineId: 'aaaa', op: 'show', asset: 'guan/official/neutral' },
						{ atLineId: 'bbbb', op: 'face', asset: 'guan/official/smiling' },
					],
					newAssets: [
						{
							id: 'guan/official/smiling',
							kind: 'expression',
							name: '关尹喜·热情',
							description: '眉眼舒展。',
						},
					],
				},
			],
		})
		expect(result.details?.plannedAssetIds).toEqual([
			'guan/official/neutral',
			'guan/official/smiling',
		])
		expect((await readSceneScript(p, ref, sceneId)).source).toContain(
			'@show guan/official/neutral',
		)
	}))
