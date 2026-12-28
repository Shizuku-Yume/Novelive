import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { compileScript } from '@novelive/format/script'
import { assert, expect, it } from 'vitest'
import { persistAgentMessage } from '../../../packages/creator/src/agent-runtime'
import { parseImportedRegexRules } from '../../../packages/creator/src/config'
import type {
	WriterBlock,
	WriterPreset,
} from '../../../packages/creator/src/contract/writer'
import { directPrompt } from '../../../packages/creator/src/crew/workflow/steps/direct'
import { ExecutionStore } from '../../../packages/creator/src/domain/execution'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	readChapterScripts,
	saveSceneScript,
	withChapterWriteLock,
} from '../../../packages/creator/src/domain/script'
import { writePreferences } from '../../../packages/creator/src/domain/settings'
import { indexImportedSource } from '../../../packages/creator/src/domain/source'
import {
	sampleDirectory,
	sampleWorkId,
} from '../../../packages/creator/src/domain/usage'
import { startW4OfflineModelServer } from '../../e2e/support/agent-crew-w4-mock-server'
import {
	crewHarness,
	type Harness,
	makeProject,
	noChapterModel,
	prepareVisualResult,
	volumeId,
} from '../../fixtures/crew-decisions'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { chapterId, ref, sceneId, workId } from '../../fixtures/v8-k6'
import {
	draft,
	notes,
	recorded,
	writerReply,
} from '../../fixtures/writer-runtime'

const block = (
	id: string,
	position: WriterBlock['position'],
	source: WriterBlock['source'] = 'custom',
	depth?: number,
): WriterBlock => ({
	id,
	name: '不按名称取值' + id,
	role: position === 'system_start' ? 'system' : 'user',
	enabled: true,
	position,
	source,
	content: source === 'custom' ? id : '',
	...(depth !== undefined ? { depth } : {}),
})
const preset: WriterPreset = {
	id: 'rain',
	name: '雨的预设',
	writerSettings: {
		style: '创作者专属文风',
		constraints: '限制句长',
		replacements: [
			{ name: '正文', find: '雨', replace: '雨声' },
			{ find: '雨声', replace: '雨音', flags: 'g', scope: 'body' },
			{ find: '雨', replace: '关闭', enabled: false },
			{ find: 'scene 雨夜', replace: 'scene 月夜', scope: 'full_script' },
		],
	},
	blocks: [
		block('创作者首段', 'system_start'),
		block('第二块', 'system_start'),
		block('风格', 'before_body', 'style'),
		block('要求', 'before_body', 'constraints'),
		block('深一甲', 'message_depth', 'custom', 1),
		block('深一乙', 'message_depth', 'custom', 1),
		{ ...block('深一系统', 'message_depth', 'custom', 1), role: 'system' },
		block('深二', 'message_depth', 'custom', 2),
		block('来源', 'message_depth', 'source', 2),
		block('设定', 'before_body', 'bible'),
		block('笔记', 'end', 'notes'),
		block('末尾', 'end'),
		{ ...block('不注入', 'end'), enabled: false },
	],
}
const transformed = 'scene 月夜\nsource p0001-p0001\n\n: 雨音中，雨音声。 #aaaa'

it('C33 C34 C35 C36 C37 S21 S22 S23 · JSON 交换、选择、真实备料与试写；按最终上下文定位，不改稿', () =>
	recorded(async ({ call, project, requests }) => {
		const scene = projectFiles.scene(ref, sceneId)
		const before = await project.readFile(scene)
		expect(await call('writer.presets.save', { preset })).toEqual(preset)
		const file = await call('writer.presets.export', { id: preset.id })
		expect(file.fileName).toBe('雨的预设.json')
		expect(JSON.parse(Buffer.from(file.json).toString('utf8'))).toEqual(preset)
		await call('writer.presets.delete', { id: preset.id })
		expect(await call('writer.presets.import', { json: file.json })).toEqual(
			preset,
		)
		const copy = await call('writer.presets.copy', {
			id: preset.id,
			name: '副本',
		})
		expect(copy.id).not.toBe(preset.id)
		expect(copy.blocks[0].id).not.toBe(preset.blocks[0].id)
		await call('writer.presets.default', { id: copy.id })
		await call('writer.presets.select', { id: preset.id, workId })
		expect(await call('writer.presets.list', { workId })).toMatchObject({
			defaultId: copy.id,
			selectedId: preset.id,
			presets: [preset, copy],
		})
		await expect(
			call('writer.presets.import', { json: '[]' }),
		).rejects.toBeDefined()
		await expect(
			call('writer.presets.save', {
				preset: {
					...preset,
					writerSettings: {
						...preset.writerSettings,
						replacements: [
							preset.writerSettings.replacements[0],
							{ find: '[', replace: '' },
						],
					},
				},
			}),
		).rejects.toMatchObject({ message: expect.stringContaining('第 2 条正则') })
		await expect(
			call('writer.presets.import', {
				json: JSON.stringify({
					...preset,
					blocks: [preset.blocks[0], preset.blocks[0]],
				}),
			}),
		).rejects.toMatchObject({
			message: expect.stringContaining('第 2 个提示块'),
		})
		expect(
			parseImportedRegexRules('[{"find":"a","replace":"b"}]'),
		).toMatchObject({ ok: true, rules: [{ find: 'a', replace: 'b' }] })
		await call('crew.rules.add', {
			workId,
			role: 'writer',
			text: '首章修改学习：沿用石桥。',
		})
		const layout = await call('writer.presets.preview', {
			workId,
			chapterId,
			preset,
		})
		expect(layout.messages[0].content).toContain('首章修改学习：沿用石桥。')
		expect(layout.messages[0].content).toContain('目标语言：en')
		expect(
			layout.messages.every(
				(m) => Object.keys(m).sort().join() === 'content,role',
			),
		).toBe(true)
		expect(JSON.stringify(layout)).not.toMatch(
			/<role-rules>|ch-1|p0001|script_read_context|writer_config_read|不注入|笔记 p0001/,
		)
		const preview = await call('writer.presets.test', {
			workId,
			chapterId,
			preset,
		})
		expect(preview).toMatchObject({
			beforeText: draft,
			afterText: transformed,
			validation: { ok: true, issues: [] },
		})
		expect(preview.diff).toContain('雨音中')
		expect(requests).toHaveLength(2)
		const [prep, pen] = requests.map((r) => r.body)
		const tools = prep.tools?.map((t) => t.function.name) ?? []
		expect(tools).toContain('source_read')
		expect(tools).toContain('rules_list')
		expect(tools).toContain('crew_delegate')
		expect(
			tools.every((name) =>
				[
					'source_read',
					'source_search',
					'bible_read',
					'bible_search',
					'script_read_chapter',
					'script_read_context',
					'script_search',
					'craft_read',
					'rules_list',
					'writer_config_read',
					'crew_delegate',
				].includes(name),
			),
		).toBe(true)
		expect(pen).not.toHaveProperty('tools')
		for (const body of [prep, pen]) {
			expect(body.temperature).toBeUndefined()
			expect(body.top_p).toBeUndefined()
		}
		const messages = pen.messages.map((m) =>
			typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
		)
		expect(messages[0].startsWith('创作者首段\n\n第二块')).toBe(true)
		expect(messages[0]).toContain('# 编剧（Writer）')
		const line = messages.join('\n')
		expect(line).not.toContain('不注入')
		expect(line).toContain('首章修改学习：沿用石桥。')
		expect(line).toContain('### 已揭示设定集摘要')
		expect(line).toContain('灯下，雨声渐远。')
		expect(messages.indexOf('深二')).toBeGreaterThan(0)
		expect(messages.indexOf('深二')).toBeLessThan(messages.indexOf('深一甲'))
		expect(messages.indexOf('深一甲')).toBeLessThan(messages.indexOf(notes))
		expect(messages.filter((m) => m === notes)).toHaveLength(1)
		expect(line.match(/灯下，雨声渐远。/g)).toHaveLength(1)
		expect(line.match(/### 已揭示设定集摘要/g)).toHaveLength(1)
		expect(messages.slice(1, 8)).toEqual([
			'深二',
			'p0001: 灯下，雨声渐远。',
			'创作者专属文风',
			'限制句长',
			'深一甲',
			'深一乙',
			'深一系统',
		])
		expect(layout.messages.slice(1, 8).map((m) => m.content)).toEqual([
			'深二',
			'第 1 段: 灯下，雨声渐远。',
			'创作者专属文风',
			'限制句长',
			'深一甲',
			'深一乙',
			'深一系统',
		])
		expect(layout.messages.map((m) => m.role)).toEqual(
			pen.messages.filter((m) => m.content !== notes).map((m) => m.role),
		)
		expect(layout.messages.at(-1)?.content).toBe('末尾')
		expect(messages.indexOf('深一甲') + 1).toBe(messages.indexOf('深一乙'))
		expect(messages.indexOf('创作者专属文风') + 1).toBe(
			messages.indexOf('限制句长'),
		)
		expect(messages.indexOf('深一乙') + 1).toBe(messages.indexOf('深一系统'))
		expect(pen.messages[messages.indexOf('深一系统')].role).toBe('system')
		expect(messages.slice(-2)).toEqual([notes, '末尾'])
		expect(line.match(/创作者专属文风/g)).toHaveLength(1)
		expect(line.match(/限制句长/g)).toHaveLength(1)
		expect(await project.readFile(scene)).toEqual(before)
		expect(
			(await call('usage.list', { workId, groupBy: 'origin' })).groups,
		).toMatchObject([{ groupKey: 'sample', requestCount: 2 }])
		expect(
			project.store
				.listSessions(workId, { role: 'writer' })
				.every((s) => !s.inputHash && !s.progress?.validatedOutputRef),
		).toBe(true)
		expect((await call('crew.queue', {})).entries).toEqual([])
	}))

it('92-7 · 预览读未保存草稿、空资料、片段、选场，不创建样例工程或落笔会话；关闭来源不从备料历史漏回', () =>
	recorded(async ({ call, project, requests, dataDir }) => {
		const before = requests.length
		const version = () => project.database.prepare('PRAGMA data_version').get()
		const prior = version()
		const db = join(project.root, projectFiles.database)
		const files = await readdir(project.root)
		const main = await readFile(db)
		const wal = await readFile(`${db}-wal`)
		const unsaved = {
			...preset,
			blocks: [block('未保存首段', 'system_start'), ...preset.blocks],
		}
		const empty = await call('writer.presets.preview', { preset: unsaved })
		expect(empty.messages[0].content.startsWith('未保存首段')).toBe(true)
		expect(empty.messages.some((m) => m.role === 'assistant')).toBe(false)
		expect(JSON.stringify(empty)).not.toMatch(
			/灯下|已揭示设定集摘要|笔记 p0001|上一章（/,
		)
		const sample = await call('writer.presets.preview', {
			preset: unsaved,
			sampleText: '原样输入。\r\n\r\n第二段。',
		})
		expect(sample.messages.map((m) => m.content)).toContain(
			'第 1 段: 原样输入。\n\n第 2 段: 第二段。',
		)
		await expect(
			call('writer.presets.preview', { preset, workId: sampleWorkId }),
		).rejects.toMatchObject({ code: 'invalid_config' })
		expect(existsSync(join(dataDir, sampleDirectory))).toBe(false)
		const scene = await call('writer.presets.preview', {
			preset,
			workId,
			chapterId,
			sceneId,
		})
		expect(JSON.stringify(scene)).toContain('仅重写以下选定场次')
		await expect(
			call('writer.presets.preview', {
				preset,
				workId,
				chapterId,
				sceneId,
				sampleText: '坏组合',
			}),
		).rejects.toMatchObject({ code: 'invalid_config' })
		await expect(
			call('writer.presets.preview', { preset, workId, chapterId: 'missing' }),
		).rejects.toMatchObject({ code: 'invalid_config' })
		const off = {
			...unsaved,
			blocks: unsaved.blocks.map((b) =>
				b.source === 'custom' ? b : { ...b, enabled: false },
			),
		}
		const hidden = await call('writer.presets.preview', {
			preset: off,
			workId,
			chapterId,
		})
		const disabled =
			/创作者专属文风|限制句长|灯下，雨声渐远|已揭示设定集摘要|笔记 p0001/
		expect(JSON.stringify(hidden)).not.toMatch(disabled)
		expect(requests).toHaveLength(before)
		expect(project.store.listSessions(workId, { role: 'writer' })).toEqual([])
		expect(version()).toEqual(prior)
		expect(await readdir(project.root)).toEqual(files)
		expect((await readFile(db)).equals(main)).toBe(true)
		expect((await readFile(`${db}-wal`)).equals(wal)).toBe(true)
		expect((await call('writer.presets.list', {})).presets).toEqual([])
		await call('writer.presets.test', { preset: off, workId, chapterId })
		expect(requests).toHaveLength(2)
		expect(JSON.stringify(requests[0].body.messages)).toContain(
			'灯下，雨声渐远。',
		)
		expect(JSON.stringify(requests[1].body.messages)).not.toMatch(disabled)
		expect(requests[1].body.messages.map((m) => m.role)).toEqual(
			hidden.messages.map((m) => m.role),
		)
	}))

it('92-7 · 冷工程预览不创建 WAL、共享内存或执行恢复', () =>
	recorded(async ({ call, project }) => {
		const dir = project.root
		project.close()
		const db = join(dir, projectFiles.database)
		const files = await readdir(dir)
		const bytes = await readFile(db)
		const view = await call('writer.presets.preview', {
			workId,
			chapterId,
			preset,
		})
		expect(JSON.stringify(view)).toContain('灯下，雨声渐远。')
		expect(await readdir(dir)).toEqual(files)
		expect((await readFile(db)).equals(bytes)).toBe(true)
		await call('writer.presets.test', { workId, chapterId, preset })
	}))

it('69 · 同值显式选择保留来源，备料取预设与职务交集，试写、正式落笔、接续键使用生效设置', () =>
	recorded(async ({ call, project, requests, configure, start }) => {
		await configure()
		const first: WriterPreset = {
			...preset,
			preparationTools: ['source_read', 'rules_list'],
		}
		const other: WriterPreset = {
			...first,
			id: 'rain-b',
			preparationTools: ['source_read', 'script_read_context'],
		}
		await call('writer.presets.save', { preset: first })
		await call('writer.presets.save', { preset: other })
		const list = () => call('writer.presets.list', { workId })
		const file = await call('writer.presets.export', { id: first.id })
		expect(JSON.parse(file.json).preparationTools).toEqual(
			first.preparationTools,
		)
		expect(await call('writer.presets.import', { json: file.json })).toEqual(
			first,
		)
		await expect(
			call('writer.presets.import', {
				json: JSON.stringify({ ...first, preparationTools: ['rules_write'] }),
			}),
		).rejects.toMatchObject({ code: 'invalid_config' })
		await call('writer.presets.default', { id: first.id })
		expect(await list()).toMatchObject({
			selectedId: first.id,
			overrideId: null,
		})
		await call('writer.presets.select', { workId, id: first.id })
		expect(await list()).toMatchObject({
			selectedId: first.id,
			overrideId: first.id,
			defaultId: first.id,
		})
		await call('writer.presets.default', { id: other.id })
		expect(await list()).toMatchObject({
			selectedId: first.id,
			overrideId: first.id,
			defaultId: other.id,
		})
		await call('config.update', {
			creationDefaults: { language: 'zh-CN', requirements: '保留前言。' },
			production: {
				roleSettings: { writer: { toolPermissions: { source_read: false } } },
			},
		})
		const read = () => call('workSettings.get', { workId })
		await call('workSettings.save', {
			workId,
			revision: (await read()).revision,
			patch: {
				followGlobal: [
					'language',
					'requirements',
					'adaptation',
					'stagingDensity',
				],
			},
		})
		const trial = async (p: WriterPreset) => {
			const sessions = () =>
				project.store.listSessions(workId, { role: 'writer' })
			const seen = new Set(sessions().map((s) => s.sessionId))
			const result = await call('writer.presets.test', {
				workId,
				chapterId,
				preset: p,
			})
			expect(result.validation.ok).toBe(true)
			const key = sessions().find((s) => !seen.has(s.sessionId))?.progress
				?.inputKey
			expect(key).toEqual(expect.any(String))
			return key
		}
		const prior = await trial(first)
		const creationDefaults = {
			language: 'ja',
			requirements: '保留雨声和脚步声。',
			adaptation: 'condensed',
			stagingDensity: 'aggressive',
		} as const
		await call('config.update', {
			creationDefaults: { requirements: creationDefaults.requirements },
		})
		const changed = await trial(first)
		expect(changed).not.toBe(prior)
		await call('config.update', { creationDefaults })
		expect((await read()).settings).toMatchObject(creationDefaults)
		expect(await trial(first)).not.toBe(changed)
		await trial({ ...first, preparationTools: [] })
		await call('writer.presets.select', { workId, id: null })
		expect(await list()).toMatchObject({
			selectedId: other.id,
			overrideId: null,
		})
		await call('writer.presets.default', { id: first.id })
		expect(await list()).toMatchObject({
			selectedId: first.id,
			overrideId: null,
		})
		await call('writer.presets.default', { id: other.id })
		const result = await start()
		expect(result, JSON.stringify(result)).toMatchObject({ state: 'done' })
		const notesRequests = requests
			.map((r) => r.body)
			.filter((r) => JSON.stringify(r.messages[0]).includes('Writer notes'))
		const writing = requests
			.map((r) => r.body)
			.filter((r) => JSON.stringify(r.messages[0]).includes('# 编剧（Writer）'))
		expect(
			notesRequests.map((r) => r.tools?.map((t) => t.function.name)),
		).toEqual([
			['rules_list'],
			['rules_list'],
			['rules_list'],
			undefined,
			['script_read_context'],
		])
		expect(writing).toHaveLength(5)
		expect(JSON.stringify(writing[0].messages[0])).toContain('保留前言。')
		expect(JSON.stringify(writing[1].messages[0])).toContain('目标语言：zh-CN')
		expect(JSON.stringify(writing[1].messages[0])).toContain(
			creationDefaults.requirements,
		)
		for (const body of writing) expect(body).not.toHaveProperty('tools')
		for (const body of writing.slice(2)) {
			const prompt = JSON.stringify(body.messages[0])
			expect(prompt).toContain('目标语言：ja')
			expect(prompt).toContain('精炼紧凑')
			expect(prompt).toContain('高密度')
			expect(prompt).toContain(creationDefaults.requirements)
			expect(prompt).not.toContain('保留前言。')
		}
		expect(
			project.store.findSessionByAnchor(workId, 'writer', 'chapter', chapterId)
				?.inputHash,
		).toBeTruthy()
	}))

it('S22 · 多次不同的校验错误持续修正；整章交付后才记录复用凭据，同一任务与会话始终无工具落笔', () =>
	recorded(
		async ({ project, requests, call, configure, start }) => {
			await call('writer.presets.save', { preset })
			await call('writer.presets.select', { workId, id: preset.id })
			await configure()
			const result = await start()
			expect(result, JSON.stringify(result)).toMatchObject({ state: 'done' })
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer, '已交付剧本应有对应的编剧会话')
			expect(writer.progress).toMatchObject({
				phase: 'validated',
				notesRef: expect.any(String),
				validatedOutputRef: { chapterId, sceneIds: [sceneId] },
			})
			expect(writer.inputHash).toBeTruthy()
			expect(
				(await project.readFile(projectFiles.scene(ref, sceneId)))
					.toString()
					.trim(),
			).toBe(transformed)
			expect(requests).toHaveLength(8)
			expect(JSON.stringify(requests[0].body.messages)).toContain('Archivist')
			expect(JSON.stringify(requests[1].body.messages)).toContain(
				'Writer notes',
			)
			for (const { body } of requests.slice(2))
				expect(body).not.toHaveProperty('tools')
			const records = (await call('usage.list', { workId })).records.filter(
				(r) => r.usage.role === 'writer',
			)
			expect(new Set(records.map((r) => r.usage.sessionId))).toEqual(
				new Set([writer.sessionId]),
			)
			expect(new Set(records.map((r) => r.usage.taskId)).size).toBe(1)
			expect(records).toHaveLength(7)
		},
		(r, n) =>
			n <= 2
				? writerReply(r)
				: textSse(n <= 7 ? '未交付，正在修正 ' + n : draft),
	))

it('只把当前稿有出处的表演提示交给导演，改稿后不再沿用', () =>
	recorded(
		async ({ project, configure, start }) => {
			await configure()
			expect(await start()).toMatchObject({ state: 'done' })
			const chapter = project.store.getChapter(workId, chapterId)
			assert(chapter)
			const brief = await directPrompt(project, chapter)
			expect(brief).toContain('p0001：让观众先听雨。')
			expect(brief).not.toMatch(/无关备忘|不是这一章/)
			expect(
				(await project.readFile(projectFiles.scene(ref, sceneId)))
					.toString()
					.trim(),
			).toBe(draft)
			await saveSceneScript(project, {
				ref,
				sceneId,
				source: draft.replace('雨中，雨声。', '天晴了。'),
			})
			expect(await directPrompt(project, chapter)).not.toContain(
				'让观众先听雨。',
			)
		},
		(r) =>
			JSON.stringify(r.body.messages[0]).includes('Writer notes')
				? textSse(
						'无关备忘\n[演出 p0001] 让观众先听雨。\n[演出 p9999] 不是这一章。',
					)
				: writerReply(r),
	))

it('C37 · 试写校验问题保留位置，选场改写验证出处和角色，不伪造有效稿', () =>
	recorded(
		async ({ call, project }) => {
			const before = await project.readFile(projectFiles.scene(ref, sceneId))
			const result = await call('writer.presets.test', {
				workId,
				chapterId,
				sceneId,
				preset,
			})
			expect(result.validation.ok).toBe(false)
			expect(result.validation.issues.join(' ')).toMatch(/原文出处/)
			expect(result.validation.issues.join(' ')).toMatch(
				/第 1 场第 .*不在设定集/,
			)
			expect(await project.readFile(projectFiles.scene(ref, sceneId))).toEqual(
				before,
			)
		},
		(r, n) =>
			n === 1
				? writerReply(r)
				: textSse('scene 雨夜\nsource p0002-p0003\n\nghost: 雨。'),
	))

it('F21 · 旧默认、预设、作品覆盖和导入文件的采样不进入试写与生产，保留模型输出能力', () =>
	recorded(async ({ call, dataDir, project, requests, configure, start }) => {
		const writer = {
			...preset.writerSettings,
			sampling: { temperature: 0.47, topP: 0.73, maxOutputTokens: 1 },
		}
		const legacy = { ...preset, writerSettings: writer }
		const file = join(dataDir, 'config.json')
		const config = JSON.parse(await readFile(file, 'utf8'))
		config.models.writing.maxOutputTokens = 4321
		config.production = {
			roleModels: {},
			writer,
			writerCatalog: { defaultId: preset.id, presets: [legacy] },
		}
		await writeFile(file, JSON.stringify(config))
		const opened = await call('config.get', {})
		assert('production' in opened)
		expect(opened.production.writer).toEqual(preset.writerSettings)
		expect(opened.production.writerCatalog?.presets).toEqual([preset])
		writePreferences(project, workId, { writerOverride: writer })
		const role = await call('crew.roleSettings.get', { workId, role: 'writer' })
		expect(role.overrides.writer).toEqual(preset.writerSettings)
		const imported = await call('writer.presets.import', {
			json: JSON.stringify(legacy),
		})
		expect(imported).toEqual(preset)
		const exported = await call('writer.presets.export', { id: preset.id })
		expect(JSON.parse(exported.json)).toEqual(preset)
		const trial = await call('writer.presets.test', {
			workId,
			chapterId,
			preset: imported,
		})
		expect(trial.afterText).toBe(transformed)
		await configure()
		expect(await start()).toMatchObject({ state: 'done' })
		const pens = requests.filter((r) =>
			JSON.stringify(r.body.messages[0]).includes('# 编剧（Writer）'),
		)
		expect(pens).toHaveLength(2)
		for (const { body } of pens) {
			expect(body.temperature).toBeUndefined()
			expect(body.top_p).toBeUndefined()
			expect(body.max_tokens ?? body.max_completion_tokens).toBe(4321)
		}
	}))

it('C37 · 不指定作品的片段试写独立记账，沿用供应商默认', () =>
	recorded(async ({ call, requests }) => {
		const result = await call('writer.presets.test', {
			preset: {
				...preset,
				writerSettings: { style: '', constraints: '', replacements: [] },
			},
			sampleText: '独立片段',
		})
		expect(result.beforeText).toBe(draft)
		expect(JSON.stringify(requests[1].body.messages)).toContain('独立片段')
		expect(requests[1].body.top_p).toBeUndefined()
		expect(
			(await call('usage.list', { groupBy: 'origin' })).groups,
		).toMatchObject([{ groupKey: 'sample', requestCount: 2 }])
		expect((await call('usage.list', { workId })).totals.requestCount).toBe(0)
	}))

it('试写保留独立等候，动作续接不串人，后置语气归回问答各自的说话人', () =>
	recorded(
		async ({ call }) => {
			const result = await call('writer.presets.test', {
				preset: {
					...preset,
					writerSettings: {
						...preset.writerSettings,
						replacements: [{ find: '关门', replace: '关城门' }],
					},
				},
				sampleText:
					'老子停了一会儿，接着说。「要关门么？」他迟疑地问。「慢着！」守吏喊道。他按住门闩，说：「有人来了。」我暗想，谁会来呢？',
			})
			expect(result.validation.ok).toBe(true)
			const compiled = compileScript(result.afterText, {
				assets: [],
				speakers: ['sage', 'guard', 'witness'],
				paragraphIds: ['p0001'],
			})
			assert(compiled.ok, JSON.stringify(compiled.diagnostics))
			const { beats } = compiled.scenes[0]
			expect(beats.map((beat) => beat.advance.kind)).toEqual([
				'click',
				'click',
				'click',
				'auto',
				'click',
				'click',
			])
			expect(beats.map((beat) => beat.line)).toMatchObject([
				{ kind: 'narration', content: [{ text: '老子停了一会儿，接着说。' }] },
				{
					speaker: 'sage',
					content: [
						{ text: '要……' },
						{ type: 'pause', seconds: 0.4 },
						{ text: '关城门么？' },
					],
				},
				{
					speaker: 'guard',
					content: [
						{ type: 'open', name: 'shout' },
						{ text: '慢着！' },
						{ type: 'close', name: 'shout' },
					],
				},
				{
					kind: 'narration',
					content: [{ text: '他按住门闩。' }, { type: 'pause', seconds: 1.2 }],
				},
				{ speaker: 'guard', kind: 'dialogue' },
				{ speaker: 'witness', kind: 'inner' },
			])
		},
		(r, n) =>
			n === 1
				? writerReply(r)
				: textSse(`scene 关口
source p0001

: 老子停了一会儿，接着说。
sage as 老子: 要……{wait 0.4}关门么？
guard as 守吏: {shout}慢着！{/shout}
: 他按住门闩。{wait 1.2} cont
guard as 守吏: 有人来了。
witness (inner) as 我: 谁会来呢？`),
	))

it('离线 W4 能区分备料笔记和无工具 .nvs 落笔', async () => {
	const server = await startW4OfflineModelServer()
	try {
		for (const [content, expected] of [
			['# 编剧备料（Writer notes）', '备料笔记'],
			['# 编剧（Writer） .nvs', 'scene 雨夜走廊'],
		]) {
			const response = await fetch(server.baseUrl + '/v1/chat/completions', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					stream: true,
					messages: [{ role: 'system', content }],
				}),
			})
			expect(await response.text()).toContain(expected)
		}
		expect(server.requests.map((r) => r.roleHint)).toEqual([
			'writer_notes',
			'writer',
		])
	} finally {
		await server.close()
	}
})

it('编辑器选场改写走备料和相同预设落笔，生成差异供确认，不能直接覆盖当前场', () =>
	recorded(async ({ call, project, requests }) => {
		await call('writer.presets.save', { preset })
		await call('writer.presets.select', { workId, id: preset.id })
		const before = await project.readFile(projectFiles.scene(ref, sceneId))
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			'灯下，雨声渐远。',
		)
		const { chapter } = await call('editor.snapshot', { workId, chapterId })
		const proposal = await call('editor.rewriteScene', {
			workId,
			chapterId,
			sceneId,
			instruction: '把这场改成夜雨。',
			expectedRevision: chapter.revision,
		})
		expect(proposal.sceneId).toBe(sceneId)
		expect(JSON.stringify(proposal.hunks)).toContain('雨音中')
		expect(requests).toHaveLength(2)
		expect(
			(await call('usage.list', { workId })).records.map((r) => r.usage.origin),
		).toEqual(['editor', 'editor'])
		expect(requests[0].body.tools?.length).toBeGreaterThan(0)
		expect(requests[1].body).not.toHaveProperty('tools')
		expect(requests[1].body.temperature).toBeUndefined()
		expect(JSON.stringify(requests[1].body.messages)).toContain(
			'把这场改成夜雨。',
		)
		expect(await project.readFile(projectFiles.scene(ref, sceneId))).toEqual(
			before,
		)
	}))

it('循环返回相同无效稿触发卡死，不把备料或旧稿当作成功', () =>
	recorded(
		async ({ project, configure, start, requests }) => {
			const before = await project.readFile(projectFiles.scene(ref, sceneId))
			await configure()
			const result = await start()
			expect(result).toMatchObject({
				state: 'needs_attention',
				reason: expect.stringContaining('未交付'),
			})
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer, '未交付的编剧会话应保留校验问题')
			expect(writer.progress).toMatchObject({
				phase: 'writing',
				notesRef: expect.any(String),
			})
			expect(writer.progress?.validatedOutputRef).toBeUndefined()
			expect(writer.progress?.validationIssues).toContainEqual(
				expect.stringContaining('第 1 行'),
			)
			expect(writer.inputHash).toBeNull()
			expect(requests.filter((r) => !r.body.tools)).toHaveLength(2)
			expect(await project.readFile(projectFiles.scene(ref, sceneId))).toEqual(
				before,
			)
		},
		(r) => (r.body.tools ? writerReply(r) : textSse('这是同一个不合格剧本。')),
	))

it('卡死后从写作接续点继续，不重复备料，不把笔记算成交付', () =>
	recorded(
		async ({ call, project, requests, configure, start }) => {
			await configure()
			expect(await start()).toMatchObject({ state: 'needs_attention' })
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer, '继续写作需要原编剧会话')
			const notesRef = writer.progress?.notesRef
			expect(notesRef).toBeTruthy()
			await call('crew.resume', { workId })
			await expect
				.poll(async () => (await call('crew.queue', {})).activeWorkId, {
					timeout: 10000,
				})
				.toBeNull()
			const fresh = project.store.getSession(writer.sessionId)
			expect(
				fresh?.progress,
				JSON.stringify((await call('crew.queue', {})).entries),
			).toMatchObject({ phase: 'validated', notesRef })
			expect(
				requests.filter((r) =>
					JSON.stringify(r.body.messages[0]).includes('Writer notes'),
				),
			).toHaveLength(1)
			expect(requests.at(-1)?.body).not.toHaveProperty('tools')
		},
		(r, n) => (n === 3 || n === 4 ? textSse('同一不合格剧本') : writerReply(r)),
	))

it('69 · 正式落笔卡死后只改全局要求，接续须换键、重新备料并按新要求落笔', () =>
	recorded(
		async ({ call, project, requests, configure, start }) => {
			await configure()
			const read = () => call('workSettings.get', { workId })
			await call('workSettings.save', {
				workId,
				revision: (await read()).revision,
				patch: { followGlobal: ['requirements'] },
			})
			expect(await start()).toMatchObject({ state: 'needs_attention' })
			const writer = () =>
				project.store.findSessionByAnchor(
					workId,
					'writer',
					'chapter',
					chapterId,
				)
			const prior = writer()?.progress
			expect(prior).toMatchObject({
				phase: 'writing',
				inputKey: expect.any(String),
				notesRef: expect.any(String),
			})
			const requirements = '第二段改为只保留雨声。'
			await call('config.update', { creationDefaults: { requirements } })
			expect((await read()).settings.requirements).toBe(requirements)
			await call('crew.resume', { workId })
			await expect
				.poll(async () => (await call('crew.queue', {})).activeWorkId, {
					timeout: 10000,
				})
				.toBeNull()
			const fresh = writer()
			expect(fresh?.progress).toMatchObject({
				phase: 'validated',
				inputKey: expect.any(String),
				notesRef: expect.any(String),
			})
			expect(fresh?.inputHash).toBeTruthy()
			expect(fresh?.progress?.inputKey).not.toBe(prior?.inputKey)
			expect(fresh?.progress?.notesRef).not.toBe(prior?.notesRef)
			expect(
				requests.filter((r) =>
					JSON.stringify(r.body.messages[0]).includes('Writer notes'),
				),
			).toHaveLength(2)
			const pen = requests.at(-1)?.body
			expect(JSON.stringify(pen?.messages[0])).toContain(requirements)
			expect(pen).not.toHaveProperty('tools')
		},
		(r, n) => (n === 3 || n === 4 ? textSse('同一不合格剧本') : writerReply(r)),
	))

it('备料长笔记断点按原引用恢复一次，校正保留本轮候选而重试不带旧稿', async () => {
	const longNotes = `${notes}${'清晨。'.repeat(3000)}庭院笔记末尾`
	const invalid = '本轮未交付的候选'
	await recorded(
		async ({ call, configure, start, project, requests }) => {
			await configure()
			expect(await start()).toMatchObject({ state: 'needs_attention' })
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer)
			const notesRef = writer.progress?.notesRef
			expect(
				project.store
					.listSessionEntries(writer.sessionId)
					.find((e) => e.entryId === notesRef)?.content.message,
			).toMatchObject({ content: [{ type: 'text_ref' }] })
			await call('crew.resume', { workId })
			await expect
				.poll(async () => (await call('crew.queue', {})).activeWorkId)
				.toBeNull()
			expect(
				project.store.getSession(writer.sessionId)?.progress,
			).toMatchObject({ phase: 'validated', notesRef })
			expect(requests).toHaveLength(5)
			expect(JSON.stringify(requests[3].body.messages)).toContain(invalid)
			const resumed = JSON.stringify(requests[4].body.messages)
			expect(resumed.split(longNotes)).toHaveLength(2)
			expect(resumed.split('灯下，雨声渐远。')).toHaveLength(2)
			expect(resumed).not.toContain(invalid)
		},
		(r, n) =>
			n === 2
				? textSse(longNotes)
				: n === 3 || n === 4
					? textSse(invalid)
					: writerReply(r),
	)
})

it('R02c：备料跨执行接续后按 notesRef 落笔，保留接续中的首条插话', () => {
	const steer = '这一段保留庭院落雨的声音。'
	return recorded(
		async ({ call, project, requests, configure, start }) => {
			await configure()
			expect(await start()).toMatchObject({ state: 'needs_attention' })
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer)
			const broken = project.database
				.prepare(
					"SELECT execution_id FROM task_execution WHERE session_id=? AND status='interrupted'",
				)
				.get(writer.sessionId)
			assert(broken)
			const executions = new ExecutionStore(project)
			const original = String(broken.execution_id)
			// 恢复实际运行过的备料：进程在第一次接续收到插话后、下一请求前退出。
			const mid = executions.resume(original)
			await persistAgentMessage(
				project,
				writer.sessionId,
				{
					role: 'user',
					content: steer,
					timestamp: Date.now(),
				},
				{ executionId: mid.executionId, taskId: mid.taskId },
			)
			executions.interrupt(mid.executionId, 'process_exit')
			await call('crew.resume', { workId })
			await expect
				.poll(async () => (await call('crew.queue', {})).activeWorkId)
				.toBeNull()
			const progress = project.store.getSession(writer.sessionId)?.progress
			expect(progress).toMatchObject({ phase: 'validated', taskId: mid.taskId })
			const note = project.store
				.listSessionEntries(writer.sessionId)
				.find((entry) => entry.entryId === progress?.notesRef)
			expect(note?.executionId).toBeTruthy()
			expect(note?.executionId).not.toBe(original)
			expect(executions.get(String(note?.executionId))).toMatchObject({
				taskId: mid.taskId,
				resumesExecutionId: mid.executionId,
			})
			const pen = requests.at(-1)?.body
			expect(pen).not.toHaveProperty('tools')
			expect(JSON.stringify(pen?.messages).split(notes)).toHaveLength(2)
			expect(JSON.stringify(pen?.messages).split(steer)).toHaveLength(2)
			expect(requests).toHaveLength(5)
		},
		(r, n) => {
			if (n === 2)
				return kernelSse('source_read', { chapterId, offset: 0, limit: 2 })
			if (n === 3) return new Response('请求未完成', { status: 401 })
			return writerReply(r)
		},
	)
})

it('备料误交剧本后可立即继续，重新取得笔记再落笔', () =>
	recorded(
		async ({ call, project, requests, configure, start }) => {
			await configure()
			expect(await start()).toMatchObject({ state: 'needs_attention' })
			await call('crew.resume', { workId })
			await expect
				.poll(async () => (await call('crew.queue', {})).activeWorkId)
				.toBeNull()
			expect(
				project.store.findSessionByAnchor(
					workId,
					'writer',
					'chapter',
					chapterId,
				)?.progress,
			).toMatchObject({ phase: 'validated' })
			expect(requests).toHaveLength(4)
			expect(JSON.stringify(requests[3].body.messages)).toContain(notes)
		},
		(r, n) => (n === 2 ? textSse(draft) : writerReply(r)),
	))

async function startWriter(h: Harness, project: DomainProject) {
	await prepareVisualResult({ project, workId, volumeId })
	await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
	await h.call('workflow.update', {
		workId,
		scopeKind: 'work',
		steps: [
			{ stepId: 'outline', role: 'archivist', enabled: true, gate: 'auto' },
			{
				stepId: 'first_chapter_visual',
				role: 'painter',
				enabled: true,
				gate: 'auto',
			},
			{ stepId: 'ch1_playtest', role: 'producer', enabled: true, gate: 'auto' },
			...noChapterModel.map((step) => ({
				...step,
				enabled: step.stepId === 'chapter_write',
			})),
			{
				stepId: 'chapter_inspect',
				role: 'art_supervisor',
				enabled: false,
				gate: 'auto',
			},
		],
	})
	await h.call('crew.start', { workId })
}

it.each([
	'连续纠正',
	'断线接续',
	'现稿已变',
	'提交时停止',
	'提交时纠正',
	'补场时停止',
	'补场纠正后停止',
	'补场回复前停止',
	'排队补答时停止',
])(
	'W3 · 落笔末尾%s：先处理本轮纠正，之后再做的要求不丢失，也不覆盖外部修改',
	async (scenario) => {
		const root = await mkdtemp(join(tmpdir(), 'writer-queue-'))
		const project = await makeProject(join(root, 'book'), workId, 1)
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const consecutive = scenario === '连续纠正'
		const abortPending = scenario === '补场回复前停止'
		const correctedRepair = scenario === '补场纠正后停止' || abortPending
		const repairing = scenario === '补场时停止' || correctedRepair
		const deferred = scenario === '排队补答时停止'
		const repair = 'scene 钟楼\nsource p0002-p0025\n\n: 钟楼的灯亮了。 #bbbb'
		const olderRepair = repair.replace('钟楼的灯亮了。', '钟楼一片漆黑。')
		const correction = '保留第一场，只补第二场，把钟楼的灯点亮。'
		let writerModel = 'first-writer'
		const first = '把雨改成雪。'
		const second = '再加一盏灯。'
		const later = '最后加上钟声。'
		const corrected = draft.replace('雨中，雨声。', '雪中，灯亮了。')
		const final = (consecutive ? corrected : draft).replace(
			'。 #aaaa',
			'，钟声响起。 #aaaa',
		)
		const h = crewHarness(root, 'record', new Map([[workId, project]]), {
			modelId: (role) => (role === 'writer' ? writerModel : 'decision-replay'),
			statuses:
				scenario === '断线接续' || scenario === '现稿已变' || deferred
					? [200, 200, 200, 401, 200]
					: undefined,
			offlineTurn(number) {
				if (number === 1) return textSse('已核对。')
				if (number === 2) return textSse(notes)
				if (repairing && number === 3)
					return textSse(
						`${draft}\n\n${repair.replace(': 钟楼的灯亮了。', 'unknown: 灯呢？')}`,
					)
				if (number === (repairing ? 4 : 3)) {
					const response = textSse(
						correctedRepair ? olderRepair : repairing ? repair : draft,
					)
					return new Response(
						new ReadableStream({
							async start(controller) {
								entered.resolve()
								await release.promise
								controller.enqueue(new Uint8Array(await response.arrayBuffer()))
								controller.close()
							},
						}),
						{ headers: response.headers },
					)
				}
				if (correctedRepair && number === 5) return textSse(repair)
				if (consecutive && number === 4)
					return textSse(draft.replace('雨中，雨声。', '雪中。'))
				if (consecutive && number === 5) return textSse(corrected)
				return textSse(final)
			},
		})
		try {
			if (repairing) {
				const chapter = await project.read(projectFiles.chapter(ref))
				const paragraphs = Array.from({ length: 25 }, (_, i) => ({
					id: `p${String(i + 1).padStart(4, '0')}`,
					text: `庭院里的第${i + 1}声钟响。`,
				}))
				indexImportedSource(project.database, [
					{
						workId,
						volumeId,
						chapters: [{ chapterId, title: chapter.title, paragraphs }],
					},
				])
				await project.write(projectFiles.chapter(ref), {
					...chapter,
					paragraphIds: paragraphs.map((p) => p.id),
				})
			}
			await startWriter(h, project)
			await Promise.race([
				entered.promise,
				h.idle().then(() => {
					throw new Error('未进入落笔。')
				}),
			])
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer)
			const { sessionId } = writer
			const file = projectFiles.scene(ref, sceneId)
			const before = project.store.getChapter(workId, chapterId)?.revision
			assert(before !== undefined)
			if (
				scenario === '提交时停止' ||
				scenario === '提交时纠正' ||
				repairing ||
				deferred
			) {
				const original = await project.readFile(file)
				if (correctedRepair)
					await h.call('session.send', {
						workId,
						sessionId,
						text: correction,
						mode: 'steer',
					})
				if (deferred)
					await h.call('session.send', {
						workId,
						sessionId,
						text: later,
						mode: 'follow_up',
					})
				await withChapterWriteLock(project, workId, chapterId, async () => {
					if (abortPending) {
						await h.call('session.abort', { workId, sessionId })
						release.resolve()
						return
					}
					release.resolve()
					await expect
						.poll(() =>
							project.store
								.listSessionEntries(sessionId)
								.some(
									(entry) =>
										entry.actor === 'assistant' &&
										JSON.stringify(entry.content.message).includes(
											repairing ? ': 钟楼的灯亮了。' : '雨中，雨声。',
										),
								),
						)
						.toBe(true)
					if (scenario !== '提交时纠正')
						expect(
							await h.call('session.abort', { workId, sessionId }),
						).toMatchObject({ aborted: true })
					else
						await h.call('session.send', {
							workId,
							sessionId,
							text: later,
							mode: 'steer',
						})
				})
				await h.idle()
				if (scenario !== '提交时纠正') {
					expect(await project.readFile(file)).toEqual(original)
					expect(project.store.getSession(sessionId)?.status).toBe(
						'interrupted',
					)
					await h.restart()
					await h.call('crew.resume', { workId })
					await h.idle()
					expect(h.requests).toHaveLength(
						correctedRepair ? 5 : repairing || deferred ? 4 : 3,
					)
					expect((await project.readFile(file)).toString().trim()).toBe(draft)
					if (repairing) {
						expect(h.requests[3]).toContain('请只输出下列部分')
						if (correctedRepair) {
							if (abortPending)
								expect(h.requests[4]).not.toContain('钟楼一片漆黑。')
							else expect(h.requests[4]).toContain('钟楼一片漆黑。')
							expect(h.requests[4]).toContain(correction)
						}
						const { scenes } = await readChapterScripts(project, ref)
						expect(scenes.map((scene) => scene.source.trim())).toEqual([
							draft,
							repair,
						])
					}
					if (deferred) {
						expect(h.requests[3]).toContain(later)
						expect(project.store.getSession(sessionId)?.progress?.phase).toBe(
							'writing',
						)
						await h.restart()
						await h.call('crew.resume', { workId })
						await h.idle()
						expect(h.requests).toHaveLength(5)
						expect(JSON.parse(h.requests[4]).messages).toEqual(
							JSON.parse(h.requests[3]).messages,
						)
						expect((await project.readFile(file)).toString().trim()).toBe(final)
					}
				} else {
					expect(h.requests).toHaveLength(4)
					expect(h.requests[3]).toContain(later)
					expect((await project.readFile(file)).toString().trim()).toBe(final)
				}
				expect(project.store.getSession(sessionId)).toMatchObject({
					status: 'done',
					progress: {
						phase: 'validated',
						validatedOutputRef: {
							revision: before + (repairing || deferred ? 2 : 1),
						},
					},
				})
				return
			}
			await h.call('session.send', {
				workId,
				sessionId,
				text: later,
				mode: 'follow_up',
			})
			if (consecutive) {
				writerModel = 'replacement-writer'
				for (const text of [first, second])
					await h.call('session.send', {
						workId,
						sessionId,
						text,
						mode: 'steer',
					})
			}
			release.resolve()
			await h.idle()
			if (consecutive) {
				expect(h.requests).toHaveLength(6)
				expect(JSON.parse(h.requests[2]).model).toBe('first-writer')
				for (const request of h.requests.slice(3))
					expect(JSON.parse(request).model).toBe('replacement-writer')
				expect(h.requests[3]).toContain(first)
				expect(h.requests[3]).not.toContain(second)
				expect(h.requests[4]).toContain(second)
				expect(h.requests[4]).not.toContain(later)
				expect(h.requests[5]).toContain(later)
			} else {
				expect(h.requests).toHaveLength(4)
				expect((await project.readFile(file)).toString().trim()).toBe(draft)
				expect(project.store.getSession(sessionId)?.progress?.phase).toBe(
					'writing',
				)
				const manual = draft.replace('雨中，雨声。', '创作者保留了这句。')
				if (scenario === '现稿已变')
					await saveSceneScript(project, { ref, sceneId, source: manual })
				await h.restart()
				await h.call('crew.resume', { workId })
				const queue = await h.idle()
				if (scenario === '现稿已变') {
					expect(queue.entries.find((e) => e.workId === workId)?.state).toBe(
						'needs_attention',
					)
					expect(h.requests).toHaveLength(4)
					expect((await project.readFile(file)).toString().trim()).toBe(manual)
					return
				}
				expect(h.requests).toHaveLength(5)
				expect(JSON.parse(h.requests[4]).messages).toEqual(
					JSON.parse(h.requests[3]).messages,
				)
			}
			expect((await project.readFile(file)).toString().trim()).toBe(final)
			expect(project.store.getSession(sessionId)).toMatchObject({
				status: 'done',
				progress: {
					phase: 'validated',
					validatedOutputRef: { revision: before + 2 },
				},
			})
		} finally {
			release.resolve()
			await h.shutdown()
			project.close()
			await rm(root, { recursive: true, force: true })
		}
	},
	15000,
)

it.each(['0.3.2', '0.3.3'])(
	'%s 补答 401 重开后使用原备料笔记，不重发备料并正常落笔',
	async (version) => {
		const root = await mkdtemp(join(tmpdir(), 'writer-followup-401-'))
		const project = await makeProject(join(root, 'book'), workId, 1)
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const followUp = '插话：保留窗外的雨声。'
		const h = crewHarness(root, 'record', new Map([[workId, project]]), {
			statuses: [200, 200, 401, 200, 200],
			offlineTurn(number) {
				if (number === 1) return textSse('已核对原文。')
				if (number === 2) {
					const real = textSse(notes)
					return new Response(
						new ReadableStream({
							async start(controller) {
								entered.resolve()
								await release.promise
								controller.enqueue(new Uint8Array(await real.arrayBuffer()))
								controller.close()
							},
						}),
						{ headers: real.headers },
					)
				}
				return textSse(number === 4 ? '收到，落笔会保留雨声。' : draft)
			},
		})
		try {
			await startWriter(h, project)
			await Promise.race([
				entered.promise,
				h.idle().then(() => {
					throw new Error('编剧尚未开始备料，队列已停止。')
				}),
			])
			const writer = project.store.findSessionByAnchor(
				workId,
				'writer',
				'chapter',
				chapterId,
			)
			assert(writer)
			try {
				expect(
					await h.call('session.send', {
						workId,
						sessionId: writer.sessionId,
						text: followUp,
						mode: 'follow_up',
					}),
				).toMatchObject({ effectiveAt: 'after_turn' })
			} finally {
				release.resolve()
			}
			await h.idle()
			expect(h.requests).toHaveLength(3)
			const saved = project.store
				.listSessionEntries(writer.sessionId)
				.find(
					(entry) =>
						entry.actor === 'assistant' &&
						JSON.stringify(entry.content.message).includes(notes),
				)
			assert(saved)
			if (version === '0.3.2') {
				project.database
					.prepare(
						`UPDATE session_entry SET content_json=json_remove(content_json, '$.queuedForModel', '$.modelInputIds') WHERE session_id=?`,
					)
					.run(writer.sessionId)
				project.database
					.prepare(
						`UPDATE task_execution SET input_ref=json_remove(input_ref,'$.modelInputIds') WHERE session_id=?`,
					)
					.run(writer.sessionId)
			}
			await h.restart()
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(h.requests).toHaveLength(5)
			const resumed = JSON.parse(h.requests[3]).messages
			expect(
				resumed
					.filter((entry: { role: string }) => entry.role !== 'system')
					.map((entry: { role: string }) => entry.role),
			).toEqual(['user', 'assistant', 'user'])
			expect(resumed).toEqual(JSON.parse(h.requests[2]).messages)
			expect(JSON.stringify(resumed).split(notes)).toHaveLength(2)
			expect(JSON.stringify(resumed).split(followUp)).toHaveLength(2)
			expect(
				JSON.stringify(JSON.parse(h.requests[4]).messages).split(notes),
			).toHaveLength(2)
			expect(
				project.store.getSession(writer.sessionId)?.progress,
			).toMatchObject({
				phase: 'validated',
				notesRef: saved.entryId,
			})
			expect(
				project.store
					.listSessionEntries(writer.sessionId)
					.filter((entry) => entry.actor === 'user')
					.map((entry) => entry.content.displaySummary ?? entry.effectiveAt),
			).toEqual([
				expect.stringContaining('备料'),
				'after_turn',
				expect.stringContaining('创作'),
			])
		} finally {
			release.resolve()
			await h.shutdown()
			project.close()
			await rm(root, { recursive: true, force: true })
		}
	},
	15000,
)
