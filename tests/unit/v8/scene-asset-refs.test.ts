import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { createTextReplaceTool } from '../../../packages/creator/src/crew/tools/replace'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	publishChapter,
	snapshot,
} from '../../../packages/creator/src/domain/publication'
import { saveSceneScript } from '../../../packages/creator/src/domain/script'
import { loadPlayerChapter } from '../../../packages/creator/src/project/player'
import { type Harness, replayScenario } from '../../fixtures/crew-decisions'
import {
	chapterId,
	ref,
	scene,
	sceneId,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import { scope } from '../../fixtures/work-packages/series'

const smile = 'ada/coat/smile'
const lines = (look: string) =>
	`@show ${look}/neutral left\n@face ${look.split('/')[0]}/smile\nada as Ada: 你好。 #aaaa`

async function portraits(h: Harness, look: string) {
	await upload(h, `${look}/neutral`, 'white', 0, 'character')
	return upload(h, `${look}/smile`, 'red', 0, 'expression')
}

function faces(p: DomainProject) {
	return p.database
		.prepare(`SELECT chapter_id,chapter_revision,asset_id FROM chapter_asset_ref
			WHERE work_id=? AND usage='face' ORDER BY chapter_id,asset_id`)
		.all(workId)
}

it('统一已发布的名牌后，替换简写表情的正式图会更新播放器', () =>
	replayScenario(async (h, p) => {
		const original = await portraits(h, 'ada/coat')
		await scene(p, lines('ada/coat'))
		await publishChapter(p, ref, 'production')
		await p.write(projectFiles.character(scope, 'ada'), {
			formatVersion,
			entries: [
				{
					id: 'ada',
					name: '艾达',
					originalName: 'Ada',
					aliases: [],
					status: 'confirmed',
				},
			],
		})
		const { impactRef } = await h.call('editor.checkNameplates', { workId })
		await h.call('editor.unifyNameplates', { workId, impactRef })
		const unified = snapshot(p.database, workId, chapterId)
		expect(unified?.scene.script).toContain('ada: 你好。')
		expect(unified?.scene.speakerNames.ada).toBe('艾达')
		expect(faces(p)).toEqual([
			{ chapter_id: chapterId, chapter_revision: 2, asset_id: smile },
		])
		const replacement = await upload(
			h,
			smile,
			'blue',
			original.asset.revision,
			'expression',
		)
		const player = await loadPlayerChapter(
			p.root,
			workId,
			h.cacheDir,
			chapterId,
		)
		expect(player.publication?.publicationId).not.toBe(
			unified?.publication.publicationId,
		)
		expect(player.script).toBe(unified?.scene.script)
		expect(player.registry.entries.find((a) => a.id === smile)?.path).toContain(
			replacement.currentContent.contentId,
		)
	}))

it('批量替换、单场改台词和暂不能发布的手动编辑都保留编译后的表情', () =>
	replayScenario(async (h, p) => {
		const original = await portraits(h, 'ada/coat')
		await scene(p, lines('ada/coat'))
		await publishChapter(p, ref, 'production')
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const tool = createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		await tool.execute('replace', {
			find: '你好',
			replace: '早安',
			bible: false,
		})
		const check = (revision: number) =>
			expect(faces(p)).toEqual([
				{ chapter_id: chapterId, chapter_revision: revision, asset_id: smile },
			])
		check(2)
		const file = projectFiles.scene(ref, sceneId)
		await saveSceneScript(p, {
			ref,
			sceneId,
			source: (await p.readFile(file)).toString().replace('早安', '晚安'),
		})
		check(3)
		await p.removeFile(original.asset.filePath)
		const { draft } = await h.call('crew.draft.put', {
			workId,
			kind: 'script',
			ownerId: chapterId,
			baseRevision: 3,
			content: {
				edits: [
					{
						sceneId,
						edit: {
							kind: 'text',
							lineId: 'aaaa',
							previous: 'ada as Ada: 晚安。',
							next: 'ada as Ada: 明天见。',
						},
					},
				],
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await h.call('editor.previewImpact', key)
		const result = await h.call('editor.applyDraft', { ...key, impactRef })
		expect(result.publicationId).toBeNull()
		check(4)
	}))

it('首次发布前单场保存的简写和完整表情别名都跟随登记图更新', () =>
	replayScenario(async (h, p) => {
		const pose = 'ada/coat/raised'
		await upload(h, 'ada/coat/neutral', 'white', 0, 'character')
		const original = await upload(h, pose, 'red', 0, 'expression')
		const file = projectFiles.assetRegistry(scope)
		const registry = await p.read(file)
		await p.write(file, {
			...registry,
			entries: registry.entries.map((entry) =>
				entry.id === pose ? { ...entry, aliases: [smile] } : entry,
			),
		})
		for (const [id, alias] of [
			[chapterId, 'ada/smile'],
			['ch-2', smile],
		]) {
			await saveSceneScript(p, {
				ref: { ...ref, chapterId: id },
				sceneId,
				source: `scene 海边\nsource p0001-p0001\n\n@show ada/coat/neutral left\n@face ${alias}\n: 回来了。 #aaaa\n`,
			})
		}
		expect(faces(p).map((row) => row.asset_id)).toEqual(['ada/smile', smile])
		const changed = await upload(
			h,
			pose,
			'blue',
			original.asset.revision,
			'expression',
		)
		for (const id of [chapterId, 'ch-2'])
			expect(
				snapshot(p.database, workId, id)?.assets.find((a) => a.id === pose)
					?.contentId,
			).toBe(changed.currentContent.contentId)
		expect(faces(p).map((row) => row.asset_id)).toEqual([pose, pose])
	}))

it('前场换装后，后场退场再登台的旧精确引用不再命中，改刷现稿的表情', () =>
	replayScenario(async (h, p) => {
		const coat = await portraits(h, 'ada/coat')
		const dress = await portraits(h, 'ada/dress')
		const file = projectFiles.chapter(ref)
		await p.write(file, {
			...(await p.read(file)),
			paragraphIds: ['p0001', 'p0002'],
		})
		const enter = (look: string) =>
			saveSceneScript(p, {
				ref,
				sceneId,
				source: `scene 海边\nsource p0001-p0001\n\n@show ada/${look}/neutral left\n: 出门。 #aaaa\n@hide ada\n`,
			})
		await enter('coat')
		await saveSceneScript(p, {
			ref,
			sceneId: '0002abcd',
			source:
				'scene 家中\nsource p0002-p0002\n\n@face ada/smile\n: 回来了。 #bbbb\n',
		})
		await publishChapter(p, ref, 'production')
		const frozen = snapshot(p.database, workId, chapterId)
		expect(frozen?.assets.map((a) => a.id)).toContain(smile)
		await enter('dress')
		h.events.length = 0
		await upload(h, smile, 'green', coat.asset.revision, 'expression')
		expect(snapshot(p.database, workId, chapterId)).toEqual(frozen)
		const next = await upload(
			h,
			'ada/dress/smile',
			'blue',
			dress.asset.revision,
			'expression',
		)
		expect(
			h.events.flatMap((e) =>
				e.type === 'asset.changed' ? [e.payload.chapterIds] : [],
			),
		).toEqual([[], [chapterId]])
		expect(
			snapshot(p.database, workId, chapterId)?.assets.find(
				(a) => a.id === 'ada/dress/smile',
			)?.contentId,
		).toBe(next.currentContent.contentId)
	}))

it('单场换装后两个章节都用同名表情简写时，只刷新当前人物和服装匹配的章节', () =>
	replayScenario(async (h, p) => {
		const original = await portraits(h, 'ada/coat')
		await portraits(h, 'ada/dress')
		await portraits(h, 'bea/coat')
		const second = { ...ref, chapterId: 'ch-2' }
		for (const [chapter, before, after] of [
			[ref, 'ada/dress', 'ada/coat'],
			[second, 'ada/coat', 'ada/dress'],
		] as const) {
			await scene(p, lines(before), chapter.chapterId)
			await publishChapter(p, chapter, 'production')
			await saveSceneScript(p, {
				ref: chapter,
				sceneId,
				source: `scene 海边\nsource p0001-p0001\n\n${lines(after)}\n`,
			})
		}
		expect(faces(p).map((row) => row.asset_id)).toEqual([
			'ada/smile',
			'ada/smile',
		])
		const other = snapshot(p.database, workId, second.chapterId)
		h.events.length = 0
		await upload(h, 'bea/coat/smile', 'green', 1, 'expression')
		const replacement = await upload(
			h,
			smile,
			'blue',
			original.asset.revision,
			'expression',
		)
		expect(
			h.events.flatMap((e) =>
				e.type === 'asset.changed' ? [e.payload.chapterIds] : [],
			),
		).toEqual([[], [chapterId]])
		expect(snapshot(p.database, workId, second.chapterId)).toEqual(other)
		expect(
			snapshot(p.database, workId, chapterId)?.assets.find(
				(a) => a.id === smile,
			)?.contentId,
		).toBe(replacement.currentContent.contentId)
		expect(faces(p).map((row) => row.asset_id)).toEqual([smile, 'ada/smile'])
	}))
