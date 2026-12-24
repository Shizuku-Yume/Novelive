import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { createTextReplaceTool } from '../../../packages/creator/src/crew/tools/replace'
import { createScriptSearchTool } from '../../../packages/creator/src/crew/tools/script-search'
import { publishChapter } from '../../../packages/creator/src/domain/publication'
import { loadPlayerChapter } from '../../../packages/creator/src/project/player'
import { replayScenario } from '../../fixtures/crew-decisions'
import { chapterId, ref, sceneId, volumeId, workId } from '../../fixtures/v8-k6'

it('改名换掉台词、显示名和设定，不碰编号、别名与原名，已发布章节的名牌立即跟上', () =>
	replayScenario(async (h, p) => {
		const file = projectFiles.character(
			{ level: 'work', workId, volumeId },
			'rem',
		)
		await p.write(file, {
			formatVersion,
			entries: [
				{
					id: 'rem',
					name: 'Rem',
					originalName: 'Rem',
					aliases: [],
					status: 'confirmed',
					identity: 'Rem is a maid.',
				},
			],
		})
		const path = projectFiles.scene(ref, sceneId)
		await p.writeFile(
			path,
			'scene Rem 的早晨\nsource p0001-p0001\n\nrem: Remember me. #1111\nrem (inner) as Rem 的影子: 我是 Rem。 #2222\n: Rem走了。 #3333\n',
		)
		expect((await publishChapter(p, ref, 'production')).changed).toBe(true)
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const result = await createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		}).execute('rename', { find: 'Rem', replace: '雷姆' })
		expect(result.details).toMatchObject({ count: 6, chapterIds: [chapterId] })
		expect((await p.readFile(path)).toString()).toBe(
			'scene 雷姆 的早晨\nsource p0001-p0001\n\nrem: Remember me. #1111\nrem (inner) as 雷姆 的影子: 我是 雷姆。 #2222\n: 雷姆走了。 #3333\n',
		)
		expect((await p.read(file)).entries[0]).toMatchObject({
			id: 'rem',
			name: '雷姆',
			originalName: 'Rem',
			aliases: ['Rem'],
			identity: '雷姆 is a maid.',
		})
		// 换完可以全书检索：按词找、按整行正则找，编号能直接拿去改。
		const search = createScriptSearchTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		const hits = async (query: string, regex = false) =>
			(await search.execute('find', { query, regex })).details?.hits.map(
				({ lineId, shown }) => [lineId, shown],
			)
		expect(await hits('走了')).toEqual([['3333', '雷姆走了。']])
		expect(await hits('^rem\\b.*我是', true)).toEqual([
			['2222', '雷姆 的影子（独白）：我是 雷姆。'],
		])
		expect(await hits('^雷姆走了。$', true)).toHaveLength(1)
		expect(await hits('没有这句')).toEqual([])
		const all = await search.execute('count', {
			query: '^[\\w-]+[^:]*:',
			regex: true,
		})
		expect(all.details?.total).toBe(2)
		expect(JSON.stringify(all.content)).toContain(
			'按说话人（含独白）：雷姆（rem）2',
		)
		const wrong = await search.execute('find', {
			query: '走了',
			chapterIds: ['ch-none'],
		})
		expect(wrong.details?.hits).toHaveLength(1)
		expect(JSON.stringify(wrong.content)).toContain('在其他章找到了')
		// 只换某一句之前的叫法：没写显示名的台词补上名牌，换回去时去掉。
		const tool = createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		// 译名并到已有的人身上：旧写法记成别名和术语，没写的章节也照办。
		p.database
			.prepare(
				'INSERT INTO source_paragraph (work_id,chapter_id,paragraph_id,text) VALUES (?,?,?,?)',
			)
			.run(workId, 'later', 'p0001', '蕾姆推开门。')
		await tool.execute('unify', { find: '蕾姆', replace: '雷姆' })
		expect((await p.read(file)).entries[0]).toMatchObject({
			name: '雷姆',
			aliases: ['Rem', '蕾姆'],
		})
		expect(
			(await p.read(projectFiles.glossary({ level: 'work', workId, volumeId })))
				.entries,
		).toContainEqual(
			expect.objectContaining({ original: '蕾姆', written: '雷姆' }),
		)
		const before = { chapterId, sceneId, lineId: '#2222' }
		await tool.execute('hide', { find: '雷姆', replace: '女仆', before })
		expect((await p.readFile(path)).toString()).toBe(
			'scene 女仆 的早晨\nsource p0001-p0001\n\nrem as 女仆: Remember me. #1111\nrem (inner) as 雷姆 的影子: 我是 雷姆。 #2222\n: 雷姆走了。 #3333\n',
		)
		expect((await p.read(file)).entries[0]).toMatchObject({ name: '雷姆' })
		await tool.execute('show', { find: '女仆', replace: '雷姆', before })
		expect((await p.readFile(path)).toString()).toContain('\nrem: Remember')
		// 改名再改回去，不留下只用过一次的名字。
		await tool.execute('try', { find: '雷姆', replace: '小蓝' })
		expect((await p.read(file)).entries[0]).toMatchObject({
			name: '小蓝',
			aliases: ['Rem', '蕾姆', '雷姆'],
		})
		await tool.execute('undo', { find: '小蓝', replace: '雷姆' })
		expect((await p.read(file)).entries[0]).toMatchObject({
			name: '雷姆',
			aliases: ['Rem', '蕾姆'],
		})
		const played = await loadPlayerChapter(p.root, workId, p.root)
		expect(played.speakerNames.rem).toBe('雷姆')
	}))
