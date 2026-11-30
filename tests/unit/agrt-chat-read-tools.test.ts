import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeContext } from '@earendil-works/pi-ai'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { fitAgentInput } from '../../packages/creator/src/agent/input-budget'
import {
	type ReadToolsOptions,
	readTools,
} from '../../packages/creator/src/chat/read-tools'
import { createReadBible } from '../../packages/creator/src/chat/read-tools-bible'
import { Project } from '../../packages/creator/src/project'
import { SourceIndex } from '../../packages/creator/src/source-index'

/*
 * 只读工具（spec §4.7）：参数只收 id、输出紧凑带 cursor、
 * 报错可执行（"ID 不存在，相近的有 …"）。这些测试断言工具面向
 * 模型的文本契约——不模拟模型，直接执行工具。
 */

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const volumeId = 'vol01'
const paragraphs = [
	{ id: 'p0001', text: '沈复字三白，号梅逸，江苏苏州人。' },
	{ id: 'p0002', text: '余忆童稚时，能张目对日，明察秋毫。' },
	{ id: 'p0003', text: '见藐小之物必细察其纹理，故时有物外之趣。' },
	{ id: 'p0004', text: '夏蚊成雷，私拟作群鹤舞于空中。' },
]

let directory: string | undefined
afterEach(async () => {
	if (directory) await rm(directory, { recursive: true, force: true })
	directory = undefined
})

async function fixture() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-read-tools-'))
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '浮生六记',
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '卷一',
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		formatVersion,
		workId,
		title: '浮生六记',
		version: 0,
		appVersion: '0.1.0',
		minReaderVersion: 1,
		language: 'zh-CN',
		chapterIds: ['ch0001', 'ch0002'],
		settings: {
			...defaultWorkSettings(),
			requirements: '保留原文趣味',
			rules: ['蚊比作鹤的意象必须保留'],
			chapterRules: { ch0002: ['本章不出现杀戮'] },
		},
	})
	const ref = { volumeId, workId, chapterId: 'ch0001' }
	await project.write(projectFiles.chapter(ref), {
		formatVersion,
		chapterId: 'ch0001',
		title: '童趣',
		sceneIds: [],
		paragraphIds: paragraphs.map((paragraph) => paragraph.id),
		cg: [],
	})
	await project.writeFile(
		projectFiles.chapterText('ch0001'),
		`${paragraphs.map((paragraph) => paragraph.text).join('\n\n')}\n`,
	)
	await project.write(projectFiles.chapter({ ...ref, chapterId: 'ch0002' }), {
		formatVersion,
		chapterId: 'ch0002',
		title: '闲情',
		sceneIds: [],
		paragraphIds: ['p0001'],
		cg: [],
	})
	const sourceIndex = new SourceIndex(project.database)
	sourceIndex.updateChapter(workId, 'ch0001', paragraphs)
	project.database
		.prepare(
			'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, ?)',
		)
		.run(workId, '浮生六记', Date.now())
	project.database
		.prepare(
			"INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, 'ch0001', 0, 'published'), (?, 'ch0002', 1, 'waiting')",
		)
		.run(workId, workId)
	const options: ReadToolsOptions = {
		project,
		workId,
		volumeId,
		sourceIndex,
		bible: createReadBible(),
		vision: async () => true,
	}
	const tools = new Map(readTools(options).map((tool) => [tool.name, tool]))
	return { project, tools, sourceIndex }
}

async function run(
	tools: Map<string, ReturnType<typeof readTools>[number]>,
	name: string,
	args: Record<string, unknown>,
): Promise<string> {
	const tool = tools.get(name)
	if (!tool) throw new Error(`tool ${name} not registered`)
	const result = await tool.execute('test-call', args)
	return result.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
}

test('registers exactly the spec §4.7 read tool set', async () => {
	const { tools } = await fixture()
	expect([...tools.keys()].sort()).toEqual(
		[
			'get_work_overview',
			'search_source',
			'read_source',
			'read_script',
			'search_bible',
			'read_bible_entry',
			'list_assets',
			'view_asset',
			'get_production_issues',
			'read_rules',
			'diff_versions',
			'read_trace',
		].sort(),
	)
})

test('get_work_overview lists chapters with status', async () => {
	const { tools } = await fixture()
	const text = await run(tools, 'get_work_overview', {})
	expect(text).toContain('ch0001')
	expect(text).toContain('ch0002')
	expect(text).toContain('published')
	expect(text).toContain('童趣')
})

test('search_source finds paragraphs and returns ids for read_source', async () => {
	const { tools } = await fixture()
	const text = await run(tools, 'search_source', { query: '明察秋毫' })
	expect(text).toContain('ch0001')
	expect(text).toContain('p0002')
	const empty = await run(tools, 'search_source', { query: '不存在的人名' })
	expect(empty).toContain('No source paragraphs match')
})

test('read_source returns the paragraph range in order', async () => {
	const { tools } = await fixture()
	const text = await run(tools, 'read_source', {
		chapterId: 'ch0001',
		from: 'p0001',
		to: 'p0003',
	})
	expect(text).toContain('p0001: 沈复字三白')
	expect(text).toContain('p0003: 见藐小之物')
	expect(text.indexOf('p0001')).toBeLessThan(text.indexOf('p0003'))
})

test('read_source returns a repeatable, revision-bound evidence page', async () => {
	const { tools, project } = await fixture()
	const args = { chapterId: 'ch0001', from: 'p0001', to: 'p0001' }
	const oversized = '沈复'.repeat(5000)
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', [{ id: 'p0001', text: oversized }])
	const first = await run(tools, 'read_source', args)
	expect(Buffer.byteLength(first, 'utf8')).toBeLessThan(6000)
	expect(first).toMatch(/ev:.*ch0001.*p0001/)
	expect(await run(tools, 'read_source', args)).toBe(first)
	const cursor = /cursor "([^"]+)"/.exec(first)?.[1]
	expect(cursor).toBeDefined()
	const next = await run(tools, 'read_source', { ...args, cursor })
	expect(next).not.toBe(first)
	index.updateChapter(workId, 'ch0001', [
		{ id: 'p0001', text: `${oversized}更正` },
	])
	await expect(run(tools, 'read_source', { ...args, cursor })).rejects.toThrow(
		/revision/,
	)
})

test('read_source errors are actionable for unknown chapters and ranges', async () => {
	const { tools } = await fixture()
	await expect(
		run(tools, 'read_source', {
			chapterId: 'ch9999',
			from: 'p0001',
			to: 'p0002',
		}),
	).rejects.toThrow(/ch9999.*not found.*ch0001/s)
	await expect(
		run(tools, 'read_source', {
			chapterId: 'ch0001',
			from: 'p0097',
			to: 'p0099',
		}),
	).rejects.toThrow(/not found|range/i)
})

test('read_script returns citable evidence when an existing chapter has no script', async () => {
	const { project, tools } = await fixture()
	const args = { chapterId: 'ch0001' }
	const list = tools.get('read_script')
	if (!list) throw new Error('read_script not registered')
	const { content, details } = await list.execute('test-call', args)
	const text = content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
	expect(text).toContain('no script yet')
	const handle =
		/^Evidence: (ev:script\/[^\n]+@[a-f0-9]{24}:0-[1-9]\d*)$/m.exec(text)?.[1]
	expect(handle ?? '').toContain(`ev:script/${workId}/ch0001@`)
	expect(details).toMatchObject({ evidenceId: handle })
	await expect(
		run(tools, 'read_script', { ...args, sceneId: 'not-written' }),
	).rejects.toThrow(/scene/i)

	const ref = { volumeId, workId, chapterId: args.chapterId }
	const chapter = await project.read(projectFiles.chapter(ref))
	await project.write(projectFiles.chapter(ref), {
		...chapter,
		sceneIds: ['a1b2c3d4'],
	})
	await project.writeFile(
		projectFiles.scene(ref, 'a1b2c3d4'),
		'scene 庭院\nsource p0001-p0004\n\n: 庭院深深。\n',
	)
	const written = await run(tools, 'read_script', args)
	expect(written).toContain(`Evidence: ev:script/${workId}/ch0001@`)
	expect(written).not.toContain(handle ?? '')
})

test('read_script lists scenes with source coverage once written', async () => {
	const { project, tools } = await fixture()
	const ref = { volumeId, workId, chapterId: 'ch0001' }
	const chapter = await project.read(projectFiles.chapter(ref))
	await project.write(projectFiles.chapter(ref), {
		...chapter,
		sceneIds: ['a1b2c3d4'],
	})
	await project.writeFile(
		projectFiles.scene(ref, 'a1b2c3d4'),
		['scene 庭院', 'source p0001-p0004', '', ': 庭院深深。', ''].join('\n'),
	)
	const list = await run(tools, 'read_script', { chapterId: 'ch0001' })
	expect(list).toContain('a1b2c3d4')
	expect(list).toContain('p0001–p0004')
	const scene = await run(tools, 'read_script', {
		chapterId: 'ch0001',
		sceneId: 'a1b2c3d4',
	})
	expect(scene).toContain(`ev:script/${workId}/ch0001/a1b2c3d4@`)
	expect(scene).toContain('4: : 庭院深深。')
	expect(scene).toContain('庭院深深')
	await expect(
		run(tools, 'read_script', { chapterId: 'ch0001', sceneId: 'ffffffff' }),
	).rejects.toThrow(/ffffffff.*not found.*a1b2c3d4/s)
})

test('read_rules shows work rules and chapter rules', async () => {
	const { tools } = await fixture()
	const text = await run(tools, 'read_rules', {})
	expect(text).toContain('保留原文趣味')
	expect(text).toContain('蚊比作鹤的意象必须保留')
	const chapter = await run(tools, 'read_rules', { chapterId: 'ch0002' })
	expect(chapter).toContain('本章不出现杀戮')
})

test('search_bible and read_bible_entry read series-scope entries', async () => {
	const { project, tools } = await fixture()
	await project.write(projectFiles.character({ level: 'series' }, 'shenfu'), {
		formatVersion,
		entries: [
			{
				id: 'shenfu',
				status: 'confirmed',
				name: '沈复',
				aliases: ['三白'],
				identity: '苏州人，本书作者',
				voice: {
					samples: [
						{ paragraphId: 'p0001', quote: '余忆童稚时' },
						{ paragraphId: 'p0002', quote: '明察秋毫' },
					],
				},
			},
		],
	})
	const found = await run(tools, 'search_bible', { query: '三白' })
	expect(found).toContain('character/shenfu')
	expect(found).toContain('沈复')
	const entry = await run(tools, 'read_bible_entry', {
		kind: 'character',
		entryId: 'shenfu',
	})
	expect(entry).toContain(`ev:bible/${workId}/series/character/shenfu@`)
	expect(entry).toContain('aliases: 三白')
	expect(entry).toContain('voice samples')
	expect(entry).toContain('p0001')
	await expect(
		run(tools, 'read_bible_entry', { kind: 'character', entryId: 'nobody' }),
	).rejects.toThrow(/nobody.*not found/s)
})

test('Bible search cursors cover every matching entry visible under the agent quota', async () => {
	const { project, tools } = await fixture()
	const ids = Array.from(
		{ length: 51 },
		(_, index) => `term-${String(index).padStart(2, '0')}`,
	)
	await project.write(projectFiles.glossary({ level: 'series' }), {
		formatVersion,
		entries: ids.map((id) => ({
			id,
			original: '纸船旧名'.repeat(20),
			written: '纸船别名'.repeat(20),
			category: 'object',
			status: 'confirmed' as const,
			firstSeenChapter: 'ch0001',
		})),
	})
	const visiblePage = async (
		window: number,
		limit: number,
		cursor?: string,
	) => {
		const raw = await run(tools, 'search_bible', {
			query: '纸船',
			limit,
			cursor,
		})
		const fitted = fitAgentInput(
			normalizeContext({
				messages: [
					{
						role: 'toolResult',
						toolCallId: 'search',
						toolName: 'search_bible',
						isError: false,
						content: [{ type: 'text', text: raw }],
						timestamp: 0,
					},
				],
			}),
			window,
			512,
		)
		const result = fitted?.context.messages[0]
		return result?.role === 'toolResult' && result.content[0]?.type === 'text'
			? result.content[0].text
			: ''
	}
	const seen: string[] = []
	let cursor: string | undefined
	for (let i = 0; i < ids.length; i++) {
		const visible = await visiblePage(4096, 50, cursor)
		const matches = Array.from(
			visible.matchAll(/glossary\/(term-\d+)/g),
			(match) => match[1],
		)
		expect(matches.length).toBeGreaterThan(0)
		seen.push(...matches)
		cursor = /cursor "([0-9a-z]+)"/.exec(visible)?.[1]
		if (!cursor) break
	}
	expect(seen).toEqual(ids)

	const omitted = await visiblePage(2048, 50, '1')
	expect(omitted).toContain(
		'Retry separately with the same cursor and a lower limit',
	)
	expect(omitted).not.toMatch(/cursor "[0-9a-z]+"/)
	const retried = await visiblePage(2048, 1, '1')
	expect(retried).toContain('glossary/term-01')
	expect(retried).toContain('cursor "2"')
})

test('list_assets pages through registered assets', async () => {
	const { project, tools } = await fixture()
	const entries = Array.from({ length: 25 }, (_, index) => ({
		id: `char-${String(index).padStart(2, '0')}/base`,
		type: 'character' as const,
		path: `assets/characters/char-${index}.webp`,
		status: 'drawn' as const,
		aliases: [],
	}))
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion,
		entries,
	})
	const first = await run(tools, 'list_assets', {})
	expect(first).toContain('char-00/base')
	expect(first).toContain('cursor')
	const cursor = /cursor "([0-9a-z]+)"/.exec(first)?.[1]
	expect(cursor).toBeDefined()
	const second = await run(tools, 'list_assets', { cursor })
	expect(second).toContain('char-')
	expect(second).not.toContain('char-00/base')
})

test('view_asset attaches the image when the connection supports vision', async () => {
	const { project, tools } = await fixture()
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
		'base64',
	)
	await project.writeFile('assets/characters/shenfu.webp', png)
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'shenfu/base',
				type: 'character',
				path: 'assets/characters/shenfu.webp',
				status: 'drawn',
				aliases: [],
			},
		],
	})
	const tool = tools.get('view_asset')
	if (!tool) throw new Error('view_asset not registered')
	const result = await tool.execute('test-call', { assetId: 'shenfu/base' })
	expect(result.content.some((part) => part.type === 'image')).toBe(true)
	const missing = await run(tools, 'view_asset', {
		assetId: 'missing/base',
	}).then(
		() => '',
		(error: unknown) => String(error),
	)
	expect(missing).toMatch(/not found/)
})

test('view_asset without vision returns metadata and no image', async () => {
	const { project, tools: visionTools, sourceIndex } = await fixture()
	await project.writeFile(
		'assets/characters/shenfu.webp',
		Buffer.from('89504e47', 'hex'),
	)
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'shenfu/base',
				type: 'character',
				path: 'assets/characters/shenfu.webp',
				status: 'drawn',
				aliases: [],
			},
		],
	})
	const blind = new Map(
		readTools({
			project,
			workId,
			volumeId,
			sourceIndex,
			bible: createReadBible(),
			vision: async () => false,
		}).map((tool) => [tool.name, tool]),
	)
	void visionTools
	const tool = blind.get('view_asset')
	if (!tool) throw new Error('view_asset not registered')
	const result = await tool.execute('test-call', { assetId: 'shenfu/base' })
	expect(result.content.every((part) => part.type === 'text')).toBe(true)
	const text = result.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
	expect(text).toContain('cannot see images')
})

test('diff_versions pages the edit history newest first', async () => {
	const { project, tools } = await fixture()
	const insert = project.database.prepare(
		`INSERT INTO history (history_id, work_id, at, origin, kind, chapter_id, scene_id, line_id, asset_id, previous, next)
		 VALUES (?, ?, ?, 'creator', 'text', 'ch0001', NULL, ?, NULL, ?, ?)`,
	)
	for (let index = 0; index < 25; index++)
		insert.run(
			`h${index}`,
			workId,
			1000 + index,
			`l${index}`,
			JSON.stringify('旧文'),
			JSON.stringify('新文'),
		)
	const first = await run(tools, 'diff_versions', { chapterId: 'ch0001' })
	expect(first).toContain('by creator')
	expect(first).toContain('cursor')
	expect(first.indexOf('h24') === -1).toBe(true) // ids never leak; content rows only
	const empty = await run(tools, 'diff_versions', { chapterId: 'ch0002' })
	expect(empty).toContain('No edit history')
})

test('read_trace reports empty journal and lists runs once recorded', async () => {
	const { project, tools } = await fixture()
	const empty = await run(tools, 'read_trace', {})
	expect(empty).toContain('No agent runs recorded')
	project.database
		.prepare(
			`INSERT INTO agent_run (run_id, work_id, stage, scope_key, chapter_id, prompt_id, prompt_version, role, model, api, input_hash, status, usage_json, started_at, ended_at)
			 VALUES ('run-aaaabbbb', ?, 'writing', 'scene:ch0001:s01', 'ch0001', 'writing.scene', 3, 'writing', 'devin-swe-2-1', 'openai-completions', 'hash', 'ok', '{"input":100,"output":50,"cacheRead":30,"cacheWrite":10,"totalTokens":150}', 1000, 2000)`,
		)
		.run(workId)
	project.database
		.prepare(
			`INSERT INTO agent_event (run_id, seq, kind, payload_json, at)
			 VALUES ('run-aaaabbbb', 1, 'request', '{"turn":1,"input":100,"output":50,"cacheRead":30,"cacheWrite":10}', 1000)`,
		)
		.run()
	const list = await run(tools, 'read_trace', { chapterId: 'ch0001' })
	expect(list).toContain('writing')
	expect(list).toContain('writing.scene@3')
	expect(list).toContain('ok')
	const detail = await run(tools, 'read_trace', { runId: 'run-aaaabbbb' })
	expect(detail).toContain('turns 1')
	expect(detail).toContain('cache read 30')
	// The list prints 8-char prefixes, so the tool accepts them back.
	const byPrefix = await run(tools, 'read_trace', { runId: 'run-aaaa' })
	expect(byPrefix).toContain('run run-aaaabbbb')
	expect(byPrefix).toContain('turns 1')
	// A prefix shared by two runs is rejected with the colliding ids named.
	project.database
		.prepare(
			`INSERT INTO agent_run (run_id, work_id, stage, scope_key, chapter_id, prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
			 VALUES ('run-aaaacccc', ?, 'writing', 'scene:ch0001:s02', 'ch0001', 'writing.scene', 3, 'writing', 'devin-swe-2-1', 'openai-completions', 'hash2', 'ok', 3000)`,
		)
		.run(workId)
	await expect(run(tools, 'read_trace', { runId: 'run-aaaa' })).rejects.toThrow(
		/ambiguous: run-aaaacccc, run-aaaabbbb/,
	)
	// The full id still resolves exactly, and unknown ids stay actionable.
	const exact = await run(tools, 'read_trace', { runId: 'run-aaaabbbb' })
	expect(exact).toContain('turns 1')
	await expect(run(tools, 'read_trace', { runId: 'run-zzzz' })).rejects.toThrow(
		/not found/,
	)
	const insertEvent = project.database.prepare(
		`INSERT INTO agent_event (run_id, seq, kind, payload_json, at)
		 VALUES ('run-aaaabbbb', ?, ?, ?, 1000)`,
	)
	for (let seq = 2; seq <= 61; seq++)
		insertEvent.run(
			seq,
			'model_attempt',
			JSON.stringify({ attempt: 1, status: 'completed' }),
		)
	insertEvent.run(62, 'tool_result', JSON.stringify({ tool: 'last_tool' }))
	const first = await run(tools, 'read_trace', { runId: 'run-aaaabbbb' })
	expect(first).toContain('model_attempt')
	expect(first).not.toContain('last_tool')
	const cursor = /cursor "([0-9a-z]+)"/.exec(first)?.[1]
	expect(cursor).toBeDefined()
	const next = await run(tools, 'read_trace', { runId: 'run-aaaabbbb', cursor })
	expect(next).toContain('62. tool_result last_tool')
	expect(next).not.toContain('more events')
})

test('get_production_issues reports clean state then flagged chapters', async () => {
	const { project, tools } = await fixture()
	const clean = await run(tools, 'get_production_issues', {})
	expect(clean).toContain('No production issues')
	project.database
		.prepare(
			"INSERT INTO task (task_id, work_id, kind, ref_id, status, phase, priority, seq, created_at) VALUES ('task-1', ?, 'chapter', 'ch0001', 'needs_attention', 'write', 0, 1, 1000)",
		)
		.run(workId)
	project.database
		.prepare(
			'UPDATE chapter SET flagged = 1 WHERE work_id = ? AND chapter_id = ?',
		)
		.run(workId, 'ch0001')
	const flagged = await run(tools, 'get_production_issues', {})
	expect(flagged).toContain('ch0001')
	expect(flagged).toContain('needs_attention')
})

test('read_script propagates the compile error of a broken chapter script', async () => {
	const { project, tools } = await fixture()
	const ref = { volumeId, workId, chapterId: 'ch0001' }
	const chapter = await project.read(projectFiles.chapter(ref))
	await project.write(projectFiles.chapter(ref), {
		...chapter,
		sceneIds: ['a1b2c3d4'],
	})
	// A scene whose source range does not exist in the chapter fails to compile;
	// the error is the actionable answer, not a half-derived scene list.
	await project.writeFile(
		projectFiles.scene(ref, 'a1b2c3d4'),
		['scene 庭院', 'source p9999-p9999', '', ': 庭院深深。', ''].join('\n'),
	)
	await expect(
		run(tools, 'read_script', { chapterId: 'ch0001' }),
	).rejects.toThrow()
})

test('diff_versions relies on the schema: corrupt JSON history rows cannot exist', async () => {
	// The history table CHECKs json_valid(previous/next) (project/database.ts),
	// so the render path never faces unparseable payloads; inserting one fails.
	const { project } = await fixture()
	expect(() =>
		project.database
			.prepare(
				`INSERT INTO history (history_id, work_id, at, origin, kind, chapter_id, scene_id, line_id, asset_id, previous, next)
				 VALUES ('corrupt', ?, 1, 'creator', 'text', 'ch0001', NULL, NULL, NULL, '{not json', 'null')`,
			)
			.run(workId),
	).toThrow()
})
