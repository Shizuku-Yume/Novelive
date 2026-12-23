import { projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { createScriptTools } from '../../../packages/creator/src/crew/tools/script'
import {
	applyLineEdits,
	dropSuperseded,
} from '../../../packages/creator/src/crew/tools/script-edit'
import {
	readChapterScripts,
	saveSceneScript,
} from '../../../packages/creator/src/domain/script'
import { replayScenario } from '../../fixtures/crew-decisions'
import { chapterId, ref, sceneId, volumeId, workId } from '../../fixtures/v8-k6'

it('一场删空就并进相邻的场，场次写错时按句子编号找', () =>
	replayScenario(async (h, p) => {
		const chapter = await p.read(projectFiles.chapter(ref))
		await p.write(projectFiles.chapter(ref), {
			...chapter,
			paragraphIds: ['p0001', 'p0002', 'p0003'],
			sceneIds: [sceneId],
		})
		const save = (id: string, source: string) =>
			saveSceneScript(p, { ref, sceneId: id, source, actor: 'writer' })
		await save(sceneId, 'scene 前\nsource p0001-p0001\n\n: 甲。 #1111\n')
		await save(
			'0000000b',
			'scene 重复\nsource p0002-p0003\n\n@wait 1\n: 甲。 #2222\n',
		)
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const tools = createScriptTools({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		const tool = tools.find((t) => t.name === 'edit_scene')
		if (!tool) throw new Error('edit_scene missing')
		const edit = (
			edits: { lineId: string; newLine?: string; remove?: boolean }[],
		) =>
			tool.execute('edit', {
				chapterId,
				sceneId,
				mode: 'replace_lines',
				edits,
			})
		await edit([{ lineId: '#2222', newLine: ': 乙。' }])
		const moved = await readChapterScripts(p, ref)
		expect(moved.scenes[1].source).toContain(': 乙。 #2222')

		const removed = { lineId: '#2222', remove: true }
		expect((await edit([removed])).details).toMatchObject({ ok: true })
		const { scenes } = await readChapterScripts(p, ref)
		expect(scenes.map((s) => s.source)).toEqual([
			'scene 前\nsource p0001-p0003\n\n: 甲。 #1111\n',
		])
		expect(
			(await edit([{ lineId: '#1111', remove: true }])).details,
		).toMatchObject({ ok: false })

		// 整场重写时漏了标题和出处：沿用原来的，不能当成空场删掉。
		await save('0000000c', 'scene 夜\nsource p0002-p0003\n\n: 丁。 #4444\n')
		const bare = await tool.execute('bare', {
			chapterId,
			sceneId: '0000000c',
			mode: 'replace_scene',
			script: ': 丁丁。 #4444\n',
		})
		expect(bare.details).toMatchObject({ ok: true })
		const kept = await readChapterScripts(p, ref)
		expect(kept.scenes.map((s) => s.source)).toEqual([
			'scene 前\nsource p0001-p0003\n\n: 甲。 #1111\n',
			'scene 夜\nsource p0002-p0003\n\n: 丁丁。 #4444\n',
		])
		// 一次写了两场：多出来的那场成为新场次，紧跟在后。
		await tool.execute('split', {
			chapterId,
			sceneId,
			mode: 'replace_scene',
			script:
				'scene 前\nsource p0001-p0001\n\n: 甲。 #1111\nscene 中\nsource p0002-p0002\n\n: 戊。 #5555\n',
		})
		const split = await readChapterScripts(p, ref)
		expect(split.scenes.map((s) => s.parsed.map((x) => x.title))).toEqual([
			['前'],
			['中'],
			['夜'],
		])
		for (const id of [split.scenes[1].sceneId, '0000000c'])
			await tool.execute('drop', {
				chapterId,
				sceneId: id,
				mode: 'remove_scene',
			})

		// 想删一场却从隔壁抄了几句来顶：抄来的不重复写，这一场就没了。
		const extra = 'scene 重演\nsource p0002-p0003\n\n: 丙。 #3333\n'
		for (const change of [
			{ mode: 'remove_scene' as const },
			{
				mode: 'replace_scene' as const,
				script: 'scene 前\nsource p0002-p0003\n\n: 甲。 #1111\n',
			},
		]) {
			await save('0000000c', extra)
			expect((await readChapterScripts(p, ref)).scenes).toHaveLength(2)
			await tool.execute('drop', { chapterId, sceneId: '0000000c', ...change })
			expect(
				(await readChapterScripts(p, ref)).scenes.map((s) => s.source),
			).toEqual(['scene 前\nsource p0001-p0003\n\n: 甲。 #1111\n'])
		}
	}))

it('审稿补写的句子顶掉附近那句近似的旧稿，别人的话和短句不动', () => {
	const old = 'subaru: 大清早一碰面就瞎说什么啊，你这个萝莉！ #a4ed'
	const others = [
		'beatrice: 大清早一碰面就瞎说什么啊，你这个萝莉！ #0001',
		'subaru: 快跑！ #0002',
		'subaru: 我说的是“年下的非攻略对象”。 #99de',
	]
	const fix = [
		'subaru: 大清早的一碰面净瞎说点啥啊，你这个萝莉！ #35b8',
		'subaru: 快跑！ #0003',
	]
	const text = (...lines: string[]) => lines.join('\n')
	expect(
		dropSuperseded(text(old, ...others), text(...fix, old, ...others)),
	).toBe(text(...fix, ...others))
	// 原稿自己就有的近似句不是补写出来的，不碰。
	const twice = text(old, old.replace('a4ed', '0004'), ...others)
	expect(dropSuperseded(twice, twice)).toBe(twice)
})

it('给一句重写舞台指令时取代同一处的旧指令，别人和别句的不动', () => {
	const source =
		'scene 夜\nsource p0001-p0001\n\n@bg room/night\n@show yi/daily/neutral left\n@show chang/daily/neutral right\n@face chang/daily/cold\n: 二更。 #0001\n@face yi/daily/sad\nyi: 唉。 #0002\n'
	const applied = applyLineEdits(
		source,
		[
			{
				lineId: '0001',
				newLine:
					'@show chang/daily/neutral left\n@show yi/daily/neutral right\n: 二更。',
			},
		],
		'0000000a',
	)
	expect(applied).toEqual({
		ok: true,
		source:
			'scene 夜\nsource p0001-p0001\n\n@bg room/night\n@show chang/daily/neutral left\n@show yi/daily/neutral right\n: 二更。 #0001\n@face yi/daily/sad\nyi: 唉。 #0002\n',
	})
})
