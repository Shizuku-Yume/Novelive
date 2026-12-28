import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { toolActivity } from '../../../packages/creator/src/app/handlers/tool-activity'
import { createTextReplaceTool } from '../../../packages/creator/src/crew/tools/replace'
import { createScriptSearchTool } from '../../../packages/creator/src/crew/tools/script-search'
import { publishChapter } from '../../../packages/creator/src/domain/publication'
import { loadPlayerChapter } from '../../../packages/creator/src/project/player'
import { replayScenario } from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import {
	chapterId,
	ref,
	scene,
	sceneId,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const glossary = projectFiles.glossary({ level: 'work', volumeId, workId })
const rain = { find: '雨声', replace: '雷声' }
const firstPath = projectFiles.scene(ref, sceneId)
const second = { ...ref, chapterId: 'ch-2' }
const secondPath = projectFiles.scene(second, sceneId)
const producer = {
	workId,
	role: 'producer',
	anchorKind: 'work',
	anchorId: workId,
} as const

it('只换台词不记术语；章内句号唯一定位，不扩大范围；相同写法只计命中', () =>
	replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', producer)
		const tool = createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		const message = (
			args: Parameters<typeof tool.execute>[1],
			result: Awaited<ReturnType<typeof tool.execute>>,
		) =>
			tool.present(args, result, {
				toolName: tool.name,
				toolCallId: 'replace',
				status: 'success',
			}).summary
		await scene(p, ': 雨声。 #aaaa\n: 雨声。 #bbbb')
		const unchanged = { ...rain, replace: '雨声', chapterIds: [chapterId] }
		const initial = p.store.listChapters(workId)
		const noop = await tool.execute('noop', unchanged)
		expect(noop.details).toMatchObject({
			hits: 2,
			count: 0,
			remembered: false,
			chapterIds: [],
			entries: [],
		})
		expect(message(unchanged, noop)).toContain('相同')
		expect(p.store.listChapters(workId)).toEqual(initial)
		expect(p.store.listProposals(workId)).toEqual([])
		const range = await tool.execute('partial', {
			...rain,
			from: { chapterId, lineId: 'bbbb' },
		})
		expect(range.details).toMatchObject({
			hits: 2,
			count: 2,
			remembered: false,
			chapterIds: [chapterId, 'ch-2'],
		})
		expect((await p.readFile(firstPath)).toString()).toContain(
			': 雨声。 #aaaa\n: 雷声。 #bbbb',
		)
		expect(await p.readOptional(glossary)).toBeUndefined()
		const edited = await tool.execute('script', { ...rain, bible: false })
		expect(edited.details).toMatchObject({
			count: 1,
			remembered: false,
			chapterIds: [chapterId],
		})
		expect(await p.readOptional(glossary)).toBeUndefined()
		const noHit = await tool.execute('nothing', {
			...rain,
			bible: false,
			replace: '雨点',
		})
		expect(noHit.details).toMatchObject({
			hits: 0,
			count: 0,
			entries: [],
			remembered: false,
		})
		expect(message(rain, noHit)).toContain('没有找到')
		expect(await p.readOptional(glossary)).toBeUndefined()
		const memory = await tool.execute('remember', rain)
		expect(memory.details).toMatchObject({
			hits: 0,
			count: 0,
			entries: [],
			remembered: true,
			chapterIds: [],
		})
		expect(message(rain, memory)).toContain('术语表')
		const activity = toolActivity(
			p,
			workId,
			'text_replace',
			{ ...memory.details },
			(text) => text,
		)
		expect(activity?.rows).toContainEqual(
			expect.objectContaining({ label: '已记入术语表', value: '雨声 → 雷声' }),
		)
		const revision = p.store.getWork(workId)?.revision
		for (const limit of [
			{ bible: false },
			{ chapterIds: [chapterId] },
			{ before: { chapterId: 'ch-2' } },
		]) {
			const result = await tool.execute('limited', {
				...rain,
				replace: '雨点',
				...limit,
			})
			expect(result.details?.remembered).toBe(false)
			expect((await p.read(glossary)).entries[0].written).toBe('雷声')
		}
		expect(p.store.getWork(workId)?.revision).toBe(revision)
		const updated = await tool.execute('update', { ...rain, replace: '雨点' })
		expect(updated.details).toMatchObject({ count: 0, remembered: true })
		expect((await p.read(glossary)).entries[0].written).toBe('雨点')
	}))

it('混合换行按解析器行号含起点、不含终点，保留每一处原换行', () =>
	replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', producer)
		const tool = createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		const b = { chapterId, lineId: '#bbbb' }
		const input = 'scene X\rsource p0001\n: 雨声 #aaaa\n: 雨声 #bbbb\n'
		await p.writeFile(firstPath, input)
		const prefix = await tool.execute('prefix', { ...rain, before: b })
		expect(prefix.details).toMatchObject({ hits: 1, count: 1 })
		expect((await p.readFile(firstPath)).toString()).toBe(
			'scene X\rsource p0001\n: 雷声 #aaaa\n: 雨声 #bbbb\n',
		)
		const mixed =
			'scene X\rsource p0001\n: 雨声 #aaaa\r: 雨声 #bbbb\r\n: 雨声 #cccc\r'
		await p.writeFile(firstPath, mixed)
		const middle = await tool.execute('middle', {
			...rain,
			from: b,
			before: { chapterId, lineId: '#cccc' },
		})
		expect(middle.details).toMatchObject({ hits: 1, count: 1 })
		expect((await p.readFile(firstPath)).toString()).toBe(
			'scene X\rsource p0001\n: 雨声 #aaaa\r: 雷声 #bbbb\r\n: 雨声 #cccc\r',
		)
	}))

it.each([
	{ written: '旧译', note: '雨声' },
	{ written: '旧译', translated: '旧译', note: '雨声' },
	{ written: '雷声', translated: '旧译', note: '雨声' },
])('记住本作译名时备注也命中，不改系列术语：%j', (fields) =>
	replayScenario(async (h, p) => {
		const series = projectFiles.glossary({ level: 'series' })
		const term = {
			id: 'rain',
			status: 'confirmed' as const,
			original: '雨声',
			category: '术语',
			...fields,
		}
		await p.write(series, { formatVersion, entries: [term] })
		const { session } = await h.call('session.open', producer)
		const result = await createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		}).execute('remember', rain)
		expect(result.details).toMatchObject({
			remembered: true,
			count: 3,
			hits: 3,
		})
		expect((await p.read(series)).entries).toEqual([term])
		expect((await p.read(glossary)).entries).toEqual([
			{
				...term,
				citations: expect.any(Array),
				written: '雷声',
				note: '雷声',
				...('translated' in term ? { translated: '雷声' } : {}),
			},
		])
	}),
)

it('先核对全部范围，后章定位失败、倒序或未知选章均不改变已发布剧本', () =>
	replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', producer)
		const tool = createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		await scene(p, ': 雨声。 #aaaa\n: 雨声。 #bbbb')
		for (const chapter of [ref, second])
			expect((await publishChapter(p, chapter, 'production')).changed).toBe(
				true,
			)
		const chapters = p.store.listChapters(workId)
		const bytes = await p.readFile(firstPath)
		const bad = { chapterId: 'ch-2', sceneId: '00000000' }
		for (const range of [
			{ before: bad },
			{ before: bad, chapterIds: [chapterId] },
			{ chapterIds: [chapterId, 'missing'] },
			{ from: { chapterId, lineId: 'ffff' } },
			{ from: { chapterId: 'ch-2' }, before: { chapterId } },
			{
				from: { chapterId, lineId: 'bbbb' },
				before: { chapterId, lineId: 'aaaa' },
			},
		]) {
			await expect(
				tool.execute('invalid', { ...rain, ...range }),
			).rejects.toThrow(/起止位置|没有|起点/)
		}

		expect(p.store.listChapters(workId)).toEqual(chapters)
		expect(await p.readFile(firstPath)).toEqual(bytes)
		expect(p.store.listProposals(workId)).toEqual([])
		expect(await p.readOptional(glossary)).toBeUndefined()
	}))

it('多章、共享设定、术语与动作卡同生共灭，最后一步失败也不留下投影或修订', () =>
	replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', producer)
		const tool = createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		await p.write(glossary, {
			formatVersion,
			entries: ['a', 'b'].map((id) => ({
				id,
				status: 'confirmed' as const,
				original: id,
				written: '雨声',
				category: '术语',
			})),
		})
		const snapshot = async () => ({
			files: await Promise.all(
				[firstPath, secondPath, glossary.path].map((path) => p.readFile(path)),
			),
			db: [
				'work',
				'chapter',
				'bible_object',
				'session_entry',
				'proposal',
				'file_write_intent',
				'chapter_asset_ref',
			].map((table) => p.database.prepare(`SELECT * FROM ${table}`).all()),
		})
		const before = await snapshot()
		p.database.exec(
			`CREATE TEMP TRIGGER fail_replace AFTER INSERT ON proposal WHEN NEW.action_kind='text_replace' BEGIN SELECT RAISE(ABORT,'late proposal failure'); END`,
		)
		await expect(tool.execute('fail', rain)).rejects.toThrow(
			'late proposal failure',
		)
		expect(await snapshot()).toEqual(before)
		p.database.exec('DROP TRIGGER fail_replace')
		const controller = new AbortController()
		p.database.function('stop_replace', () => {
			controller.abort()
			return 0
		})
		p.database.exec(
			`CREATE TEMP TRIGGER cancel_replace AFTER INSERT ON proposal WHEN NEW.action_kind='text_replace' BEGIN SELECT stop_replace(); END`,
		)
		await expect(
			tool.execute('cancel', rain, controller.signal),
		).rejects.toMatchObject({ name: 'AbortError' })
		expect(await snapshot()).toEqual(before)
		p.database.exec('DROP TRIGGER cancel_replace')
		const result = await tool.execute('ok', rain)
		expect(result.details).toMatchObject({
			count: 4,
			hits: 4,
			remembered: true,
			chapterIds: [chapterId, 'ch-2'],
			proposalId: expect.any(String),
		})
		expect(result.details?.entries).toHaveLength(2)
		expect(
			(await p.read(glossary)).entries.map((e) => [e.original, e.written]),
		).toEqual([
			['a', '雷声'],
			['b', '雷声'],
			['雨声', '雷声'],
		])
		for (const path of [firstPath, secondPath])
			expect((await p.readFile(path)).toString()).toContain('雷声')
		expect(p.store.listProposals(workId)).toMatchObject([
			{ status: 'executed', actionKind: 'text_replace' },
		])
	}))

it.each([false, true])(
	'真实会话只刷新成功提交的章节，定位失败显示原因（失败：%s）',
	(invalid) =>
		replayScenario(
			async (h, p) => {
				for (const chapter of [ref, second])
					expect((await publishChapter(p, chapter, 'production')).changed).toBe(
						true,
					)
				const { session } = await h.call('session.open', producer)
				const address = { workId, sessionId: session.sessionId }
				const revisions = () =>
					p.database
						.prepare(
							'SELECT c.chapter_id,p.chapter_revision FROM chapter c JOIN chapter_publication p ON p.publication_id=c.publication_id ORDER BY c.chapter_id',
						)
						.all()
				const initial = revisions()
				await h.call('session.send', { ...address, text: '把雨声改为雷声。' })
				await h.settled()
				const { entries } = await h.call('session.get', address)
				if (invalid) {
					expect(JSON.stringify(entries)).toContain('起止位置找不到')
					expect(JSON.stringify(entries)).not.toContain('没有找到「雨声」')
					expect(revisions()).toEqual(initial)
					expect(p.store.listChapters(workId).map((c) => c.revision)).toEqual(
						initial.map((c) => c.chapter_revision),
					)
				} else {
					expect(revisions()).toEqual(
						initial.map((c) => ({
							...c,
							chapter_revision: Number(c.chapter_revision) + 1,
						})),
					)
					expect(JSON.stringify(entries.map((e) => e.activity))).toContain(
						'已记入术语表',
					)
				}
			},
			() => ({
				offlineTurn(n) {
					if (n === 1)
						return kernelSse(
							'text_replace',
							invalid
								? {
										...rain,
										before: { chapterId: 'ch-2', sceneId: '00000000' },
									}
								: rain,
						)
				},
			}),
		),
)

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
