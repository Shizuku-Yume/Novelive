import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type AssetRegistry,
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
	type CreatorFrame,
	validatedEvent,
} from '../../packages/creator/src/contract'
import {
	bibleChangedEvent,
	chapterChangedEvent,
} from '../../packages/creator/src/contract/events'
import { ProjectEditor } from '../../packages/creator/src/editor/history'
import { Project } from '../../packages/creator/src/project'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { createTestCipher } from '../fixtures/test-cipher'

const volumeId = 'v0001'
const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const chapterId = 'ch0001'
const sceneId = 'aabbccdd'
const neutral = 'rin/coat/neutral'
const originalLine = 'rin: 灯亮了。'
const originalScene = [
	'scene 旧屋',
	'source p0001-p0001',
	'',
	`@show duration 0.3 ${neutral} center`,
	`  ${originalLine} #a001  `,
	'',
].join('\r\n')

let directory: string

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-work-events-'))
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

async function fixture({ published = true } = {}) {
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '灯火',
		volumeIds: [volumeId],
	})
	try {
		project.tasks.registerWork({ workId, title: '灯火' })
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '卷一',
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			formatVersion,
			workId,
			title: '灯火',
			version: 0,
			appVersion: '0.1.0',
			minReaderVersion: 1,
			language: 'zh',
			chapterIds: [chapterId],
			settings: defaultWorkSettings(),
		})
		await project.write(projectFiles.chapter({ volumeId, workId, chapterId }), {
			formatVersion,
			chapterId,
			title: '灯',
			sceneIds: [sceneId],
			paragraphIds: ['p0001'],
			cg: [],
		})
		await project.writeFile(projectFiles.chapterText(chapterId), '灯亮了。\n')
		if (published)
			await project.writeFile(
				projectFiles.scene({ volumeId, workId, chapterId }, sceneId),
				originalScene,
			)
		await project.write(projectFiles.character({ level: 'series' }, 'rin'), {
			formatVersion,
			entries: [{ id: 'rin', name: '凛', status: 'confirmed', aliases: [] }],
		})
		await project.write(projectFiles.assetRegistry({ level: 'series' }), {
			formatVersion,
			entries: [
				{
					id: neutral,
					type: 'character',
					status: 'drawn',
					path: `assets/${neutral}.webp`,
					aliases: [],
				} satisfies AssetRegistry['entries'][number],
			],
		})
		return project
	} catch (error) {
		project.close()
		throw error
	}
}

describe('chapter.changed / bible.changed event schemas', () => {
	test('valid payloads pass validation at the transport boundary', () => {
		for (const event of [
			{
				type: 'chapter.changed',
				payload: { workId, chapterId, reason: 'edit' },
			},
			{
				type: 'chapter.changed',
				payload: { workId, chapterId, revision: 'abc', reason: 'rewrite' },
			},
			{ type: 'bible.changed', payload: { workId, reason: 'proposal' } },
			{
				type: 'bible.changed',
				payload: { workId, volumeId, reason: 'synthesis' },
			},
		]) {
			expect(validatedEvent(event).type, event.type).toBe(event.type)
		}
	})

	test('invalid reasons and missing fields are rejected', () => {
		expect(
			chapterChangedEvent.check({
				type: 'chapter.changed',
				payload: { workId, chapterId, reason: 'not-a-reason' },
			}),
		).toBe(false)
		expect(
			chapterChangedEvent.check({
				type: 'chapter.changed',
				payload: { workId, reason: 'edit' },
			}),
		).toBe(false)
		expect(
			bibleChangedEvent.check({
				type: 'bible.changed',
				payload: { workId, reason: 'republish' },
			}),
		).toBe(false)
		expect(() =>
			validatedEvent({
				type: 'bible.changed',
				payload: { workId, reason: 'keep' },
			}),
		).not.toThrow()
	})
})

describe('ProjectEditor chapter.changed notifications', () => {
	test('editLine and undo publish the committed revision with their reason', async () => {
		using project = await fixture()
		const fired: { chapterId: string; revision: string; reason: string }[] = []
		const editor = new ProjectEditor(
			project,
			volumeId,
			workId,
			(chapter, revision, reason) =>
				fired.push({ chapterId: chapter, revision, reason }),
		)
		const opened = await editor.open({ workId, chapterId })
		const edited = await editor.editLine({
			workId,
			chapterId,
			editorId: opened.editorId,
			sceneId,
			expectedRevision: opened.chapter.revision,
			edit: {
				kind: 'text',
				lineId: 'a001',
				previous: originalLine,
				next: 'rin: 灯灭了。',
			},
		})
		expect(fired).toEqual([
			{ chapterId, revision: edited.revision, reason: 'edit' },
		])
		const undone = await editor.undo({
			workId,
			chapterId,
			editorId: opened.editorId,
			expectedRevision: edited.revision,
		})
		expect(fired.at(-1)).toEqual({
			chapterId,
			revision: undone.chapter.revision,
			reason: 'undo',
		})
		expect(fired).toHaveLength(2)
	})

	test('opening a chapter whose scene files were never written throws unpublished', async () => {
		// 章节的 sceneIds 已登记但场景文件从未落盘——对应制作从未跑到
		// stage 的真实状态；深层链接进编辑器的错误必须是 contract 里的
		// unpublished，而不是原生 ENOENT。
		using project = await fixture({ published: false })
		const editor = new ProjectEditor(project, volumeId, workId)
		await expect(editor.open({ workId, chapterId })).rejects.toMatchObject({
			code: 'unpublished',
		})
		await expect(editor.open({ workId, chapterId })).rejects.not.toMatchObject({
			code: 'ENOENT',
		})
	})
})

describe('runtime event publication', () => {
	test('editor.editLine through the registry reaches the event sink as chapter.changed', async () => {
		// 工程句柄只用来落盘 fixture；运行时通过 binding 自行打开，
		// 不用 `using`——close 之后所有权移交 runtime 的会话缓存。
		const project = await fixture()
		const root = project.root
		project.close()
		const dataDir = join(directory, 'data')
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', workId), root)
		const frames: CreatorFrame[] = []
		const runtime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
			onEvent: (frame) => frames.push(frame),
		})
		try {
			const signal = new AbortController().signal
			const opened = (await runtime.registry.run(
				'editor.open',
				{ workId, chapterId },
				signal,
			)) as { editorId: string; chapter: { revision: string } }
			await runtime.registry.run(
				'editor.editLine',
				{
					workId,
					chapterId,
					editorId: opened.editorId,
					sceneId,
					expectedRevision: opened.chapter.revision,
					edit: {
						kind: 'text',
						lineId: 'a001',
						previous: originalLine,
						next: 'rin: 灯灭了。',
					},
				},
				signal,
			)
			const events = frames.filter(
				(frame): frame is Extract<CreatorFrame, { type: 'event' }> =>
					frame.type === 'event',
			)
			const changed = events.find(
				(frame) => frame.envelope.event.type === 'chapter.changed',
			)
			expect(changed).toBeDefined()
			if (!changed || changed.envelope.event.type !== 'chapter.changed')
				throw new Error('chapter.changed missing')
			expect(changed.envelope.scope).toBe('work')
			expect(changed.envelope.scopeId).toBe(workId)
			expect(changed.envelope.event.payload).toMatchObject({
				workId,
				chapterId,
				reason: 'edit',
			})
			// 发送端校验过的事件必须也能穿过接收端校验（同一份 schema）。
			expect(() => validatedEvent(changed.envelope.event)).not.toThrow()
		} finally {
			await runtime.shutdown()
		}
	})
})
