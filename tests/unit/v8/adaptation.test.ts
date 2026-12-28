import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import type {
	WriterComparison,
	WriterPreset,
} from '../../../packages/creator/src/contract/writer'
import {
	buildWriterDraftContext,
	createWriterChapterDraftHook,
	sampleWriterDraft,
} from '../../../packages/creator/src/crew/roles/writer-flow'
import { composeWriting } from '../../../packages/creator/src/crew/writer'
import { SourceIndex } from '../../../packages/creator/src/domain/source'
import { makeProject } from '../../fixtures/crew-decisions'
import { tempdir } from '../../fixtures/tempdir'
import { ref, scene, sceneId, workId } from '../../fixtures/v8-k6'

it('试写和整章都尊重目标语言、预设位置和关闭的约束，不把演出建议当成画面', async () => {
	const root = await tempdir('nl-adaptation-')
	using project = await makeProject(join(root, 'book'), workId, 1)
	const block = {
		role: 'system',
		position: 'system_start',
		content: '',
	} as const
	const preset: WriterPreset = {
		id: 'custom',
		name: '译稿',
		blocks: [
			{ ...block, id: 'voice', name: '文风', enabled: true, source: 'style' },
			{
				...block,
				id: 'off',
				name: '约束',
				enabled: false,
				source: 'constraints',
			},
		],
		writerSettings: {
			style: '保留敬语',
			constraints: '全篇倒叙',
			replacements: [],
		},
	}
	const creationDefaults = {
		language: 'ja',
		stagingDensity: 'aggressive',
	} as const
	const preview = sampleWriterDraft(preset, '她不记得了。', creationDefaults)
	const draft = await buildWriterDraftContext(project, {
		...ref,
		creationDefaults,
		blocks: preset.blocks,
		writerStyle: preset.writerSettings.style,
		writerConstraints: preset.writerSettings.constraints,
	})
	for (const input of [preview, draft]) {
		const { prefix } = composeWriting(preset, input, '')
		const prompt = [prefix, input.systemAddendum, input.userPrompt].join('\n')
		expect(prompt.match(/保留敬语/g)).toHaveLength(1)
		expect(prompt).not.toContain('全篇倒叙')
		expect(prompt).toContain('目标语言：ja')
		expect(prompt).not.toContain('辅以节奏与演出提示')
	}
})

it('试制只用选中段落，保留原段号，不带前章结尾、设定、现稿或章名', async () => {
	const root = await tempdir('nl-excerpt-')
	using project = await makeProject(join(root, 'book'), workId, 2)
	const previous = projectFiles.chapter(ref)
	await project.write(previous, {
		...(await project.read(previous)),
		sceneIds: [sceneId],
	})
	await scene(project, ': 前章秘密。 #abba')
	const next = { ...ref, chapterId: 'ch-2' }
	const path = projectFiles.chapter(next)
	await project.write(path, {
		...(await project.read(path)),
		paragraphIds: ['p0001', 'p0002', 'p0003'],
	})
	await project.writeFile(
		projectFiles.chapterText(next.chapterId),
		'前段。\n\n新稿。\n\n后段。',
	)
	const full = await buildWriterDraftContext(project, next)
	expect(full.context).toContain('前章秘密')
	const options = { ...next, excerpt: true, sourceIds: ['p0002'] }
	const current = await buildWriterDraftContext(project, options)
	expect(current.source).toBe('p0002: 新稿。')
	const frozen = await buildWriterDraftContext(project, {
		...options,
		sampleText: '选中时的原文。',
	})
	expect(frozen.source).toBe('p0002: 选中时的原文。')
	for (const draft of [current, frozen]) {
		expect(draft).toMatchObject({
			context: '',
			bible: '',
			revealedCharacterIds: [],
			paragraphIds: ['p0002'],
		})
		expect(draft.userPrompt).not.toMatch(/前章秘密|前段|后段|雨中庭院/)
		expect(draft.prevChapterId).toBeUndefined()
	}
	await expect(
		buildWriterDraftContext(project, { ...options, sourceIds: [] }),
	).rejects.toThrow('选择试制段落')
	await expect(
		buildWriterDraftContext(project, { ...options, sampleText: '甲\n\n乙' }),
	).rejects.toThrow('段落标识不对应')
})

it('只摘上一章现稿中的同场用语，不把例句当章尾，也不按子串套用译名', async () => {
	const root = await tempdir('nl-phrasing-')
	using project = await makeProject(join(root, 'book'), workId, 3)
	const index = new SourceIndex(project.database)
	const next = { ...ref, chapterId: 'ch-2', prevTailLines: 1 }
	for (const id of [ref.chapterId, 'ch-3'])
		index.updateChapter(workId, id, [
			{ id: 'p0001', text: 'Blue moon. The rest of the night was quiet.' },
		])
	await scene(project, ': 后章才揭晓的译名。 #aaaa', 'ch-3')
	await scene(project, ': 蓝月。 #aaaa\n: 天亮了。 #bbbb')
	const source = projectFiles.chapterText(next.chapterId)
	await project.writeFile(source, 'Another blue moon rose.')
	const draft = await buildWriterDraftContext(project, next)
	expect(draft.previousTail).toBe(': 天亮了。 #bbbb')
	expect(draft.userPrompt.match(/蓝月。/g)).toHaveLength(1)
	expect(draft.userPrompt.match(/天亮了。/g)).toHaveLength(1)
	expect(draft.userPrompt).not.toContain('后章才揭晓')
	const preset: WriterPreset = {
		id: 'repeat',
		name: '两次接续',
		writerSettings: { style: '', constraints: '', replacements: [] },
		blocks: (['system_start', 'before_body'] as const).map((position) => ({
			id: position,
			name: '前情',
			role: 'system',
			source: 'context',
			position,
			content: '',
			enabled: true,
		})),
	}
	const custom = await buildWriterDraftContext(project, {
		...next,
		blocks: preset.blocks,
	})
	const writing = composeWriting(preset, custom, '')
	expect(writing.prefix).toContain('蓝月。')
	const messages = writing.inject([
		{ role: 'user', content: custom.userPrompt, timestamp: 0 },
	])
	const prompt = [writing.prefix, ...messages.map((m) => m.content)].join('\n')
	expect(prompt.match(/蓝月。/g)).toHaveLength(1)
	expect(prompt.match(/天亮了。/g)).toHaveLength(2)
	await scene(project, ': 苍月。 #aaaa\n: 天亮了。 #bbbb')
	const changed = await buildWriterDraftContext(project, next)
	expect(changed.context).toContain('苍月。')
	expect(changed.context).not.toContain('蓝月。')
	const disabled = await buildWriterDraftContext(project, {
		...next,
		prevTailLines: 0,
	})
	expect(disabled.context).toBe('')
	await project.writeFile(source, 'Another blue moonstone.')
	expect((await buildWriterDraftContext(project, next)).context).toBe(
		draft.previousTail,
	)
})

it('样片播放通过校验的正文；普通试写仍显示替换前后的原始差异', async () => {
	const root = await tempdir('nl-preview-')
	using project = await makeProject(join(root, 'book'), workId, 1)
	const raw = '```nvs\nscene 室内\nsource p0002\n\nvisitor as 访客: 到了。\n```'
	for (const excerpt of [true, false]) {
		const previews: WriterComparison[] = []
		const finish = createWriterChapterDraftHook({
			project,
			ref,
			excerpt,
			trial: true,
			paragraphIds: ['p0002'],
			onPreview: (result) => previews.push(result),
			onSteerFix: (issue) => {
				throw new Error(issue)
			},
		})
		await finish({
			message: {
				role: 'assistant',
				content: [{ type: 'text', text: raw }],
				api: 'openai-completions',
				provider: 'custom',
				model: 'test',
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: 'stop',
				timestamp: 0,
			},
			toolResults: [],
			context: { messages: [] },
			newMessages: [],
		})
		expect(previews[0]).toMatchObject({
			beforeText: raw,
			validation: { ok: true },
			afterText: excerpt
				? 'scene 室内\nsource p0002-p0002\n\nvisitor as 访客: 到了。\n'
				: raw,
		})
	}
})
