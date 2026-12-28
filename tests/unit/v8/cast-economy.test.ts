import { projectFiles } from '@novelive/format/model'
import { assert, expect, it, vi } from 'vitest'
import { createAllCrewTools } from '../../../packages/creator/src/crew'
import {
	collectPendingChapterAssets,
	collectPendingInitialVisualTasks,
} from '../../../packages/creator/src/crew/workflow/steps/helpers'
import { initialOutfits } from '../../../packages/creator/src/domain/gates'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	prepareVisualResult,
	replayScenario,
} from '../../fixtures/crew-decisions'
import {
	chapterId,
	plan,
	ref,
	scene,
	sceneId,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

it('临时造型只在分镜用到时出图；常用形态、对手和一拍揭示都保留', () =>
	replayScenario(async (h, project) => {
		const style = await prepareVisualResult({ project, workId, volumeId })
		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId: 'main_visual',
			candidateId: style.candidate.candidateId,
			targetRevision: style.asset.revision,
		})
		await plan(h, project)
		const { sessionId } = project.store.createSession({
			workId,
			role: 'archivist',
			anchorKind: 'bible',
			anchorId: workId,
			title: '核对登场人物',
			origin: 'user',
		})
		const write = createAllCrewTools({
			project,
			workId,
			volumeId,
			role: 'archivist',
			sessionId,
		}).find((tool) => tool.name === 'bible_write')
		assert(write)
		const cast = async (defer: boolean) => {
			const temporary = defer ? { reuse: 'one-off' } : {}
			const result = await write.execute('cast', {
				collection: 'character',
				entries: [
					{
						id: 'hero',
						name: '黄天化',
						major: true,
						costumes: [
							{ id: 'robe', description: '下山道装' },
							{ id: 'cloak', description: '路上临时披的蓑衣', ...temporary },
							{ id: 'armor', description: '红袍金甲', reuse: 'reusable' },
							{ id: 'court', description: '后章朝服', fromChapter: 'ch-2' },
						],
					},
					{ id: 'opponent', name: '魔礼寿', major: true, reuse: 'reusable' },
					{ id: 'boy', name: '红衣道童', major: true, ...temporary },
					{ id: 'guard', name: '挡枪的将军', major: false },
				],
			})
			expect(result.details).toMatchObject({ ok: true })
		}
		const needed = () =>
			initialOutfits(project, workId)
				.missing.map((look) => `${look.characterId}/${look.outfitId}`)
				.sort()
		await cast(false)
		expect(needed()).toEqual([
			'boy/default',
			'hero/armor',
			'hero/cloak',
			'hero/robe',
			'opponent/default',
		])
		// 通用夹具预写了台词；还原到刚导入、尚未写稿的空章节。
		for (const chapter of project.store.listChapters(workId)) {
			const file = projectFiles.chapter(chapter)
			await project.write(file, { ...(await project.read(file)), sceneIds: [] })
		}
		const before = await h.call('crew.pictureForecast', { workId })
		// 旧轮已登记，但还没画。改设定不能抹掉登记，也不能让它绕到章节绘制。
		const register = (
			assetId: string,
			kind: 'character' | 'cg',
			initialVisual = false,
		) =>
			project.store.upsertAsset({
				workId,
				assetId,
				kind,
				scopeId: workId,
				scopeLevel: 'work',
				status: 'pending',
				filePath: `assets/${assetId}.webp`,
				metadata: initialVisual
					? { initialVisual }
					: // 旧稿没有引用索引，画面全部由别章登记。
						{ planned: true, chapterId: 'ch-2' },
			})
		register('hero/cloak/neutral', 'character', true)
		register('boy/default/neutral', 'character', true)
		await cast(true)
		expect(needed()).toEqual(['hero/armor', 'hero/robe', 'opponent/default'])
		expect(collectPendingInitialVisualTasks(project, workId, true)).toEqual([])
		// 制作中每张图都会刷新用量。未开工章节不应随之反复读取、校验正文目录。
		{
			using reads = vi.spyOn(DomainProject.prototype, 'readFile')
			const descriptors = () =>
				reads.mock.calls.filter(([path]) => path.endsWith('/chapter.json'))
			expect(await h.call('crew.pictureForecast', { workId })).toMatchObject({
				min: before.min - 2,
			})
			expect(descriptors().length).toBeGreaterThan(0)
			reads.mockClear()
			project.store.updateAssetStatus(workId, 'hero/cloak/neutral', 'stale')
			await h.call('crew.pictureForecast', { workId })
			expect(descriptors()).toEqual([])
		}
		const chapter = project.store.getChapter(workId, chapterId)
		assert(chapter)
		const collect = async () =>
			(await collectPendingChapterAssets(project, workId, chapter, true))
				.map((task) => task.assetId)
				.sort()
		expect(await collect()).toEqual([])
		const doc = projectFiles.chapter(ref)
		await project.write(doc, {
			...(await project.read(doc)),
			sceneIds: [sceneId],
		})
		register('guard/default/neutral', 'character')
		register('cg-grain-boys', 'cg')
		register('cg-yangjian-burst', 'cg')
		register('cg-fallen-hook', 'cg')
		await scene(
			project,
			[
				'@show guard/default/neutral center',
				': 将军抢上前挡枪。 #aaaa',
				'@cg cg-grain-boys',
				': 双童一同进殿。 #bbbb',
				'@cg cg-yangjian-burst',
				': 杨戬破腹而出。 #cccc',
				'@cg cg-fallen-hook',
				': 钩子一折，宝伞落地。 #dddd',
			].join('\n'),
		)
		expect(await collect()).toEqual([
			'cg-fallen-hook',
			'cg-grain-boys',
			'cg-yangjian-burst',
			'guard/default/neutral',
		])
		const crowd = await h.call('crew.pictureForecast', { workId })
		await scene(project, '@show hero/cloak/neutral left\n: 他冒雨赶路。 #eeee')
		expect(await collect()).toEqual(['hero/cloak/neutral'])
		expect(await h.call('crew.pictureForecast', { workId })).toMatchObject({
			min: crowd.min - 3,
		})
	}))
