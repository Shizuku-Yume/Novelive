import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import {
	type AssetRegistry,
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { createCreatorRuntime } from '../../packages/creator/src/app/host'
import { createAesGcmCipher } from '../../packages/creator/src/config'
import { commands } from '../../packages/creator/src/contract'
import {
	drainResourceLocks,
	withResourceLock,
} from '../../packages/creator/src/domain/project'
import {
	pendingMarks,
	replaceMarkSuggestions,
} from '../../packages/creator/src/editor/marks'
import { ProjectEditor } from '../../packages/creator/src/editor/revisions/editor'
import {
	captureChapterRules,
	saveRules,
} from '../../packages/creator/src/editor/rules'
import { Project } from '../../packages/creator/src/project'

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const volumeId = 'v0001'
const chapterId = 'ch0001'
const target = { workId, chapterId }
const ref = { ...target, volumeId }
const sceneId = 'aabbccdd'
const secondSceneId = '11223344'
const path = projectFiles.scene(ref, sceneId)
const secondPath = projectFiles.scene(ref, secondSceneId)
const workFile = projectFiles.work(volumeId, workId)
const neutral = 'rin/coat/neutral'
const happy = 'rin/coat/happy'
const otherCostume = 'rin/dress/happy'
const originalLine = 'rin: 灯亮了。'
const originalScene = [
	'scene 旧屋',
	'source p0001-p0001',
	'',
	`@show duration 0.3 ${neutral} center`,
	`  ${originalLine} #a001  `,
	'',
].join('\r\n')
const secondScene = 'scene 门外\nsource p0002-p0002\n\nrin: 走吧。 #a001\n'
const editedLine =
	'rin: {letter}灯{/letter}{ruby míng}明{/ruby}{wait 0.4}{speed 0.6}灭。{/speed}'
let directory: string

test('mark resolution is versioned, persistent, and does not replace a registered mark', async () => {
	using project = await fixture()
	const editor = new ProjectEditor(project, volumeId, workId)
	const before = await editor.open(target)
	const accept = { name: 'glow', css: 'color: #ffa;', perChar: true }
	const reject = { name: 'fade', css: 'opacity: 0.8;', perChar: false }
	await replaceMarkSuggestions(project, volumeId, target, [
		accept,
		reject,
		{ ...accept, css: 'color: red;' },
		{ ...accept, name: 'letter' },
	])
	const pending = await editor.snapshot(target)
	expect(pending.markSuggestions).toEqual([
		{ id: expect.any(String), ...accept },
		{ id: expect.any(String), ...reject },
	])
	expect(
		(await project.read(workFile)).settings.customMarks,
	).not.toHaveProperty('glow')
	const request = {
		...target,
		editorId: before.editorId,
		suggestionId: pending.markSuggestions[0].id,
		expectedRevision: before.chapter.revision,
		decision: 'accept' as const,
	}
	await expect(editor.resolveMark(request)).rejects.toMatchObject({
		code: 'stale_revision',
	})
	const accepted = await editor.resolveMark({
		...request,
		expectedRevision: pending.revision,
	})
	expect(accepted.markSuggestions).toEqual([pending.markSuggestions[1]])
	const rejection = {
		...request,
		suggestionId: pending.markSuggestions[1].id,
		decision: 'reject' as const,
	}
	await expect(
		editor.resolveMark({ ...rejection, expectedRevision: pending.revision }),
	).rejects.toMatchObject({ code: 'stale_revision' })
	const rejected = await editor.resolveMark({
		...rejection,
		expectedRevision: accepted.revision,
	})
	expect(rejected.markSuggestions).toEqual([])
	expect(rejected.revision).not.toBe(accepted.revision)
	await expect(
		editor.resolveMark({ ...rejection, expectedRevision: rejected.revision }),
	).rejects.toMatchObject({ code: 'not_found' })
	using reopened = await Project.open(project.root)
	const view = await new ProjectEditor(reopened, volumeId, workId).open(target)
	expect(view.chapter).toEqual(rejected)
	expect(view.settings.customMarks).toEqual({
		letter: { css: 'color: navy;', perChar: false },
		glow: { css: accept.css, perChar: accept.perChar },
	})
	expect(view.settingsRevision).not.toBe(before.settingsRevision)
})

test('a replacement draft supplants the pending marks only for its own chapter', async () => {
	using project = await fixture()
	const glow = { name: 'glow', css: 'color: #ffa;', perChar: true }
	const fade = { name: 'fade', css: 'opacity: 0.8;', perChar: false }
	const otherChapter = { workId, chapterId: 'ch0002' }
	await replaceMarkSuggestions(project, volumeId, target, [glow, fade])
	await replaceMarkSuggestions(project, volumeId, otherChapter, [glow])
	const previous = pendingMarks(project, target)
	const unaffected = pendingMarks(project, otherChapter)
	const revised = { ...glow, css: 'text-shadow: 0 0 4px #ffa;', perChar: false }
	await replaceMarkSuggestions(project, volumeId, target, [revised])
	const replacement = pendingMarks(project, target)
	expect(replacement).toEqual([{ id: expect.any(String), ...revised }])
	expect(replacement[0].id).not.toBe(previous[0].id)
	await replaceMarkSuggestions(project, volumeId, target, [])
	expect(pendingMarks(project, target)).toEqual([])
	expect(pendingMarks(project, otherChapter)).toEqual(unaffected)
})

test('accepting an unrelated work mark does not invalidate another chapter revision', async () => {
	using project = await fixture()
	const other = { workId, chapterId: 'ch0002' }
	await project.write(projectFiles.chapter({ ...other, volumeId }), {
		formatVersion,
		chapterId: other.chapterId,
		title: '第二章',
		paragraphIds: ['p0001'],
		sceneIds: [],
		cg: [],
	})
	await project.writeFile(projectFiles.chapterText(other.chapterId), '走吧。')
	const editor = new ProjectEditor(project, volumeId, workId)
	await replaceMarkSuggestions(project, volumeId, target, [
		{ name: 'glow', css: 'color: #ffa;', perChar: true },
	])
	const otherBefore = await editor.snapshot(other)
	const { chapter, editorId } = await editor.open(target)
	const accepted = await editor.resolveMark({
		...target,
		editorId,
		expectedRevision: chapter.revision,
		suggestionId: chapter.markSuggestions[0].id,
		decision: 'accept',
	})
	expect(accepted.revision).not.toBe(chapter.revision)
	expect((await editor.snapshot(other)).revision).toBe(otherBefore.revision)
})

async function fixture() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-m2-editing-'))
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '灯火',
		volumeIds: [volumeId],
	})
	try {
		project.registerWork({ workId, title: '灯火' })
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '卷一',
			workIds: [workId],
		})
		await project.write(workFile, {
			formatVersion,
			workId,
			title: '灯火',
			version: 0,
			appVersion: '0.1.0',
			minReaderVersion: 1,
			language: 'zh',
			chapterIds: [chapterId, 'ch0002'],
			settings: {
				...defaultWorkSettings(),
				requirements: '保留主线',
				rules: ['灯是红色的'],
				customMarks: { letter: { css: 'color: navy;', perChar: false } },
			},
		})
		await project.write(projectFiles.chapter(ref), {
			formatVersion,
			chapterId,
			title: '灯',
			sceneIds: [sceneId, secondSceneId],
			paragraphIds: ['p0001', 'p0002'],
			cg: [],
		})
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			'灯亮了。\n\n我们离开了。\n',
		)
		await project.writeFile(path, originalScene)
		await project.writeFile(secondPath, secondScene)
		await project.write(projectFiles.character({ level: 'series' }, 'rin'), {
			formatVersion,
			entries: [{ id: 'rin', name: '凛', status: 'confirmed', aliases: [] }],
		})
		await project.write(projectFiles.assetRegistry({ level: 'series' }), {
			formatVersion,
			entries: [neutral, happy, otherCostume].map(
				(id): AssetRegistry['entries'][number] => ({
					id,
					type: id === neutral ? 'character' : 'expression',
					status: 'drawn',
					path: `assets/${id}.webp`,
					aliases: [],
				}),
			),
		})
		return project
	} catch (error) {
		project.close()
		throw error
	}
}

afterEach(() => rm(directory, { recursive: true, force: true }))

const editor = (project: Project) =>
	new ProjectEditor(project, volumeId, workId)

function changes(project: Project) {
	return project.database
		.prepare(
			"SELECT json_extract(content_json, '$.card.change.before') AS before, json_extract(content_json, '$.card.change.after') AS after FROM session_entry WHERE kind = 'card' AND json_extract(content_json,'$.card.change.kind')='text' ORDER BY rowid",
		)
		.all()
}
test('edits text, inline marks and expressions by stable ID and commits display-only changes', async () => {
	using project = await fixture()
	const service = editor(project)
	const opened = await service.open(target)
	expect(compile(commands['editor.open'].output).check(opened)).toBe(true)
	expect(opened.chapter).toMatchObject({
		paragraphs: [
			{ id: 'p0001', text: '灯亮了。' },
			{ id: 'p0002', text: '我们离开了。' },
		],
		scenes: [
			{ sceneId, sourceIds: ['p0001'] },
			{ sceneId: secondSceneId, sourceIds: ['p0002'] },
		],
	})
	const session = { ...target, editorId: opened.editorId }
	const text = await service.editLine({
		...session,
		sceneId,
		expectedRevision: opened.chapter.revision,
		edit: {
			kind: 'text',
			lineId: 'a001',
			previous: originalLine,
			next: editedLine,
		},
	})
	expect((await project.readFile(path)).toString()).toBe(
		originalScene.replace(originalLine, editedLine),
	)
	expect(text.scenes[1].nvs).toBe(secondScene)
	const expression = await service.editLine({
		...session,
		sceneId,
		expectedRevision: text.revision,
		edit: {
			kind: 'expression',
			lineId: 'a001',
			previous: neutral,
			next: happy,
		},
	})
	expect(expression.scenes[0].nvs).toBe(
		originalScene
			.replace(neutral, happy)
			.replace(
				`${originalLine} #a001  `,
				`${editedLine} #a001  \r\n@show ${neutral} center`,
			),
	)
	expect(expression.scenes[1].nvs).toBe(secondScene)
	expect(changes(project)).toHaveLength(2)
	expect(changes(project)[0]).toMatchObject({
		before: expect.stringContaining(originalLine),
		after: expect.stringContaining(editedLine),
	})
	expect(changes(project)[1].after).not.toContain('@show')
})

test.each(['', '@move center right\n'])(
	'changes an inherited expression without touching the earlier scene (move: %j)',
	async (move) => {
		using project = await fixture()
		const scene = `${secondScene.replace('rin:', `${move}rin:`)}rin: 关门。 #a002\n`
		await project.writeFile(secondPath, scene)
		const service = editor(project)
		const { editorId, chapter } = await service.open(target)
		const session = { ...target, editorId }
		const updated = await service.editLine({
			...session,
			sceneId: secondSceneId,
			expectedRevision: chapter.revision,
			edit: {
				kind: 'expression',
				lineId: 'a001',
				previous: neutral,
				next: happy,
			},
		})
		expect(updated.scenes[0].nvs).toBe(originalScene)
		expect(updated.scenes[1].nvs).toBe(
			scene
				.replace('rin:', `@show ${happy} center\nrin:`)
				.replace('#a001\n', `#a001\n@show ${neutral} center\n`),
		)
		expect((await project.readFile(secondPath)).toString()).toBe(
			updated.scenes[1].nvs,
		)
	},
)

test('rejects stale values, invalid edits, and racing writes without logging them', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const input = {
		...target,
		editorId,
		sceneId,
		expectedRevision: chapter.revision,
	}
	const edit = {
		kind: 'text',
		lineId: 'a001',
		previous: originalLine,
		next: editedLine,
	} as const
	// ED-7 rebase: the target line is unchanged, so the stale single-line
	// edit applies against the new revision instead of failing.
	const rebased = await service.editLine({
		...input,
		expectedRevision: 'old',
		edit,
	})
	expect(rebased.scenes[0].nvs).toContain(editedLine)
	const reverted = await service.editLine({
		...input,
		expectedRevision: rebased.revision,
		edit: { ...edit, previous: editedLine, next: originalLine },
	})
	expect(reverted.scenes[0].nvs).toBe(originalScene)
	await expect(
		service.editLine({ ...input, edit: { ...edit, previous: 'rin: 昨天。' } }),
	).rejects.toMatchObject({ code: 'stale_revision' })
	for (const next of [
		'rin: {b}没闭合',
		'rin: 换 ID #b002',
		'@wait',
		'rin: 一\nrin: 二',
	]) {
		await expect(
			service.editLine({ ...input, edit: { ...edit, next } }),
		).rejects.toMatchObject({ code: 'invalid_config' })
	}
	await expect(
		service.editLine({
			...input,
			edit: {
				kind: 'expression',
				lineId: 'a001',
				previous: neutral,
				next: otherCostume,
			},
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
	expect((await project.readFile(path)).toString()).toBe(originalScene)
	expect(changes(project)).toHaveLength(2)

	using otherProject = await Project.open(project.root)
	const other = editor(otherProject)
	const second = await other.open(target)
	const firstWrite = service.editLine({ ...input, edit })
	const otherWrite = other.editLine({
		...input,
		editorId: second.editorId,
		edit: { ...edit, next: 'rin: 吹熄了。' },
	})
	const [winner, loser] = await Promise.allSettled([firstWrite, otherWrite])
	expect(winner.status).toBe('fulfilled')
	expect(loser).toMatchObject({
		status: 'rejected',
		reason: { code: 'stale_revision' },
	})
	expect(changes(project)).toHaveLength(3)
})

test('insert, move and delete keep line ids stable (ED-3)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const session = { ...target, editorId }
	// 插入一句旁白到 a001 之后。
	const inserted = await service.editLine({
		...session,
		sceneId,
		expectedRevision: chapter.revision,
		edit: {
			kind: 'insert',
			afterLineId: 'a001',
			lineId: '',
			text: ': 插入的旁白。',
		},
	})
	const insertedLine = inserted.scenes[0].nvs
		.split(/\r\n?|\n/)
		.find((row) => row.includes('插入的旁白'))
	expect(insertedLine).toBeTruthy()
	const newId = insertedLine?.match(/ #([0-9a-f]{4})\s*$/)?.[1]
	expect(newId).toMatch(/^[0-9a-f]{4}$/)
	// 原有行 id 不变。
	expect(inserted.scenes[0].nvs).toContain(`${originalLine} #a001`)
	// 移动：把 a001 移到场景顶部。
	const moved = await service.editLine({
		...session,
		sceneId,
		expectedRevision: inserted.revision,
		edit: {
			kind: 'move',
			lineId: 'a001',
			afterLineId: newId as string,
			block: ['a001'],
		},
	})
	const rows = moved.scenes[0].nvs.split(/\r\n?|\n/)
	const a001Index = rows.findIndex((row) => row.includes('#a001'))
	const insertIndex = rows.findIndex((row) => row.includes(`#${newId}`))
	expect(a001Index).toBeGreaterThanOrEqual(0)
	expect(a001Index).toBeGreaterThan(insertIndex)
	expect(insertIndex).toBeGreaterThanOrEqual(0)
	const deleted = await service.editLine({
		...session,
		sceneId,
		expectedRevision: moved.revision,
		edit: { kind: 'delete', lineId: 'a001' },
	})
	expect(deleted.scenes[0].nvs).not.toContain('灯亮了')
	expect(deleted.scenes[0].nvs).toContain(`插入的旁白。 #${newId}`)
	expect((await project.readFile(path)).toString()).toBe(deleted.scenes[0].nvs)
	expect(changes(project)).toHaveLength(3)
})

test('@wait line duration edits apply as text edits without crossing line kinds', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId } = await service.open(target)
	const session = { ...target, editorId }
	// 在场景里放一行 @wait——创作者调整等待时长是最自然的编辑动作。
	const withWait = originalScene.replace(
		`${originalLine} #a001`,
		`@wait 0.5 #a002\r\n${originalLine} #a001`,
	)
	await project.writeFile(path, withWait)
	const fresh = await service.snapshot(target)
	const edited = await service.editLine({
		...session,
		sceneId,
		expectedRevision: fresh.revision,
		edit: {
			kind: 'text',
			lineId: 'a002',
			previous: '@wait 0.5 #a002',
			next: '@wait 1.5 #a002',
		},
	})
	expect(edited.scenes[0].nvs).toContain('@wait 1.5 #a002')
	expect((await project.readFile(path)).toString()).toContain('@wait 1.5')
	// 行类型不得跨界：@wait 不能改成台词，台词也不能改成 @wait。
	await expect(
		service.editLine({
			...session,
			sceneId,
			expectedRevision: edited.revision,
			edit: {
				kind: 'text',
				lineId: 'a002',
				previous: '@wait 1.5 #a002',
				next: ': 变成旁白 #a002',
			},
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await expect(
		service.editLine({
			...session,
			sceneId,
			expectedRevision: edited.revision,
			edit: {
				kind: 'text',
				lineId: 'a001',
				previous: originalLine,
				next: '@wait 2 #a001',
			},
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
})

test('no-op moves and unchanged text edits write nothing and emit no change card', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId } = await service.open(target)
	const session = { ...target, editorId }
	const before = changes(project).length
	// 先把第二场景变成两行：a001 在前 a002 在后——此时把 a002 移到
	// a001 之后语义 noop（它已经在那里）。移动只搬非空行，所以「移到
	// 场景顶部」对任何上方有空行的行都不算 noop；真正恒等的位置是
	// 块已经紧贴目标锚。
	const twoLines =
		'scene 门外\nsource p0002-p0002\n\nrin: 走吧。 #a001\nrin: 慢着。 #a002\n'
	await project.writeFile(secondPath, twoLines)
	const fresh = await service.snapshot(target)
	const noopMove = await service.editLine({
		...session,
		sceneId: secondSceneId,
		expectedRevision: fresh.revision,
		edit: {
			kind: 'move',
			lineId: 'a002',
			afterLineId: 'a001',
			block: ['a002'],
		},
	})
	// 什么都不写：revision 不变、文件不变、没有历史行。
	expect(noopMove.revision).toBe(fresh.revision)
	expect((await project.readFile(secondPath)).toString()).toBe(twoLines)
	expect(changes(project)).toHaveLength(before)
	// 文本改回原样同样是 noop。
	const noopText = await service.editLine({
		...session,
		sceneId,
		expectedRevision: fresh.revision,
		edit: {
			kind: 'text',
			lineId: 'a001',
			previous: originalLine,
			next: originalLine,
		},
	})
	expect(noopText.revision).toBe(fresh.revision)
	expect(changes(project)).toHaveLength(before)
})

test('multi-line move chains persist the draft order through the real backend (ED-3)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId } = await service.open(target)
	const session = { ...target, editorId }
	const five = [
		'scene 旧屋',
		'source p0001-p0001',
		'',
		'@show duration 0.3 rin/coat/neutral center',
		': 一 #a001',
		': 二 #a002',
		': 三 #a003',
		': 四 #a004',
		': 五 #a005',
		'',
	].join('\n')
	await project.writeFile(path, five)
	const fresh = await service.snapshot(session)
	const move = (lineId: string, afterLineId: string | null) => ({
		sceneId,
		edit: { kind: 'move' as const, lineId, afterLineId, block: [lineId] },
	})
	// 同锚点的移动按逆序提交，后写的行更靠近锚点。
	const appliedOne = await service.editLines({
		...session,
		expectedRevision: fresh.revision,
		edits: [move('a002', 'a005'), move('a001', 'a005')],
	})
	const orderOne = [
		...appliedOne.scenes[0].nvs.matchAll(/#([0-9a-f]{4})/g),
	].map((match) => match[1])
	expect(orderOne).toEqual(['a003', 'a004', 'a005', 'a001', 'a002'])
	// 批次同时包含同锚点移动和移到场景开头的操作。
	const appliedTwo = await service.editLines({
		...session,
		expectedRevision: appliedOne.revision,
		edits: [move('a005', 'a001'), move('a003', 'a001'), move('a002', null)],
	})
	const orderTwo = [
		...appliedTwo.scenes[0].nvs.matchAll(/#([0-9a-f]{4})/g),
	].map((match) => match[1])
	expect(orderTwo).toEqual(['a002', 'a004', 'a001', 'a003', 'a005'])
	expect((await project.readFile(path)).toString()).toBe(
		appliedTwo.scenes[0].nvs,
	)
})

test('batched multi-line save is atomic and commits one change card (ED-3)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const session = { ...target, editorId }
	const batch = await service.editLines({
		...session,
		expectedRevision: chapter.revision,
		edits: [
			{
				sceneId,
				edit: {
					kind: 'text',
					lineId: 'a001',
					previous: originalLine,
					next: editedLine,
				},
			},
			{
				sceneId,
				edit: {
					kind: 'insert',
					afterLineId: 'a001',
					lineId: '',
					text: ': 批量插入。',
				},
			},
		],
	})
	expect(batch.scenes[0].nvs).toContain(editedLine)
	expect(batch.scenes[0].nvs).toContain('批量插入。')
	expect(changes(project)).toHaveLength(1)
	// 原子性：批次里第二个编辑无效时什么都不写、什么都不记。
	const before = changes(project).length
	await expect(
		service.editLines({
			...session,
			expectedRevision: batch.revision,
			edits: [
				{
					sceneId,
					edit: {
						kind: 'text',
						lineId: 'a001',
						previous: editedLine,
						next: originalLine,
					},
				},
				{ sceneId, edit: { kind: 'delete', lineId: 'ffff' } },
			],
		}),
	).rejects.toMatchObject({ code: 'not_found' })
	expect((await project.readFile(path)).toString()).toBe(batch.scenes[0].nvs)
	expect(changes(project)).toHaveLength(before)
})

test('stale structural edits conflict while unchanged single-line edits rebase (ED-7)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const session = { ...target, editorId }
	// 外部 bump：先做一次合法编辑让 revision 前进。
	const external = await service.editLine({
		...session,
		sceneId: secondSceneId,
		expectedRevision: chapter.revision,
		edit: {
			kind: 'text',
			lineId: 'a001',
			previous: 'rin: 走吧。',
			next: 'rin: 先走吧。',
		},
	})
	// 结构编辑（insert）不重base：stale_revision。
	await expect(
		service.editLine({
			...session,
			sceneId,
			expectedRevision: chapter.revision,
			edit: {
				kind: 'insert',
				afterLineId: 'a001',
				lineId: '',
				text: ': 新句。',
			},
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	// 目标行已变的文本编辑：重base 失败，stale_revision。
	const conflicted = await service.editLine({
		...session,
		sceneId,
		expectedRevision: external.revision,
		edit: {
			kind: 'text',
			lineId: 'a001',
			previous: originalLine,
			next: 'rin: 冲突版本。',
		},
	})
	await expect(
		service.editLine({
			...session,
			sceneId,
			expectedRevision: chapter.revision,
			edit: {
				kind: 'text',
				lineId: 'a001',
				previous: originalLine,
				next: 'rin: 再次冲突。',
			},
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	expect(conflicted.scenes[0].nvs).toContain('冲突版本')
})

test('a text edit and deletion against the latest revision restore the draft as one atomic batch (ED-7)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const session = { ...target, editorId }
	// 另一位编辑者在草稿保存前先插入了新行。
	const external = await service.editLine({
		...session,
		sceneId,
		expectedRevision: chapter.revision,
		edit: {
			kind: 'insert',
			afterLineId: 'a001',
			lineId: '',
			text: ': 外部插入的旁白。',
		},
	})
	const fresh = await service.snapshot(session)
	expect(fresh.revision).toBe(external.revision)
	const inserted = fresh.scenes[0].nvs.match(/外部插入的旁白。 #([0-9a-f]{4})/)
	if (!inserted) throw new Error('Missing inserted line ID')
	// 采用原草稿时，以快照中的稳定行 ID 一次提交文本修改与删除。
	const applied = await service.editLines({
		...session,
		expectedRevision: fresh.revision,
		edits: [
			{
				sceneId,
				edit: {
					kind: 'text',
					lineId: 'a001',
					previous: originalLine,
					next: 'rin: 灯灭了。',
				},
			},
			{ sceneId, edit: { kind: 'delete', lineId: inserted[1] } },
		],
	})
	expect(applied.scenes[0].nvs).not.toContain('外部插入的旁白')
	expect(applied.scenes[0].nvs).toContain('rin: 灯灭了。')
	expect(applied.scenes[0].nvs).not.toContain('rin: 灯亮了。')
})

test('saves versioned chapter and work rules without changing a running task’s captured rules', async () => {
	using project = await fixture()
	const service = editor(project)
	const opened = await service.open(target)
	const runningTask = await captureChapterRules(
		project,
		volumeId,
		workId,
		chapterId,
	)
	expect(runningTask.revision).toBe(opened.settingsRevision)
	const input = {
		workId,
		target: { scope: 'chapter', chapterId } as const,
		expectedRevision: opened.settingsRevision,
		previous: [],
		next: ['灯是蓝色的'],
	}
	const saved = await saveRules(project, volumeId, input)
	expect(saved.revision).not.toBe(input.expectedRevision)
	await expect(saveRules(project, volumeId, input)).rejects.toMatchObject({
		code: 'stale_revision',
	})
	await expect(
		saveRules(project, volumeId, {
			...input,
			expectedRevision: saved.revision,
			previous: [],
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	const queuedTask = await captureChapterRules(
		project,
		volumeId,
		workId,
		chapterId,
	)
	expect(queuedTask).toMatchObject({
		chapterRules: ['灯是蓝色的'],
		workRules: ['灯是红色的'],
	})
	expect(runningTask).toMatchObject({
		chapterRules: [],
		workRules: ['灯是红色的'],
	})
	const edited = await saveRules(project, volumeId, {
		...input,
		expectedRevision: saved.revision,
		previous: saved.rules,
		next: ['灯是白色的'],
	})
	const removed = await saveRules(project, volumeId, {
		...input,
		expectedRevision: edited.revision,
		previous: edited.rules,
		next: [],
	})
	expect(removed.revision).not.toBe(input.expectedRevision)
	await saveRules(project, volumeId, {
		workId,
		target: { scope: 'work' },
		expectedRevision: removed.revision,
		previous: ['灯是红色的'],
		next: ['灯是绿色的'],
	})
	expect((await project.read(workFile)).settings).toMatchObject({
		requirements: '保留主线',
		rules: ['灯是绿色的'],
		chapterRules: {},
	})
	expect(
		await captureChapterRules(project, volumeId, workId, 'ch0002'),
	).toMatchObject({
		chapterRules: [],
		workRules: ['灯是绿色的'],
	})
	expect(changes(project)).toEqual([
		{ before: '', after: '灯是蓝色的' },
		{ before: '灯是蓝色的', after: '灯是白色的' },
		{ before: '灯是白色的', after: '' },
		{ before: '灯是红色的', after: '灯是绿色的' },
	])
})

test('restores the exact project file when its change card cannot be saved', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter, settingsRevision } = await service.open(target)
	const workBefore = await project.readFile(workFile.path)
	project.database.exec(`
CREATE TRIGGER reject_audit BEFORE INSERT ON session_entry WHEN NEW.kind='card'
		BEGIN SELECT RAISE(ABORT, 'audit rejected'); END;
	`)
	await expect(
		service.editLine({
			...target,
			editorId,
			sceneId,
			expectedRevision: chapter.revision,
			edit: {
				kind: 'text',
				lineId: 'a001',
				previous: originalLine,
				next: editedLine,
			},
		}),
	).rejects.toThrow('audit rejected')
	await expect(
		saveRules(project, volumeId, {
			workId,
			target: { scope: 'work' },
			expectedRevision: settingsRevision,
			previous: ['灯是红色的'],
			next: [],
		}),
	).rejects.toThrow('audit rejected')
	expect((await project.readFile(path)).toString()).toBe(originalScene)
	expect(await project.readFile(workFile.path)).toEqual(workBefore)
	expect(changes(project)).toEqual([])
	expect(await service.snapshot(target)).toEqual(chapter)
})

test('in-flight chapter edit does not block unrelated chapter edits, bible proposals, or change-card reads; drain waits for active locks', async () => {
	using project = await fixture()
	const otherChapterId = 'ch0002'
	const otherRef = { volumeId, workId, chapterId: otherChapterId }
	const otherSceneId = '22334455'
	const otherOriginalLine = 'rin: 门开了。'
	const otherEditedLine = 'rin: 门关上了。'
	await project.write(projectFiles.chapter(otherRef), {
		formatVersion,
		chapterId: otherChapterId,
		title: '门',
		sceneIds: [otherSceneId],
		paragraphIds: ['p0003'],
		cg: [],
	})
	await project.writeFile(
		projectFiles.chapterText(otherChapterId),
		'门开了。\n',
	)
	await project.writeFile(
		projectFiles.scene(otherRef, otherSceneId),
		`scene 门\nsource p0003-p0003\n\n  ${otherOriginalLine} #b001  \n`,
	)
	const service = editor(project)
	const ch1 = await service.open(target)
	const ch2 = await service.open({ workId, chapterId: otherChapterId })

	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	let blockedFinished = false
	const blocked = service
		.whileCurrent(
			{ workId, chapterId, expectedRevision: ch1.chapter.revision },
			async () => {
				entered.resolve()
				await release.promise
				blockedFinished = true
				return 'held'
			},
		)
		.finally(() => {
			blockedFinished = true
		})
	await entered.promise

	const ch2Result = await service.editLine({
		workId,
		chapterId: otherChapterId,
		editorId: ch2.editorId,
		sceneId: otherSceneId,
		expectedRevision: ch2.chapter.revision,
		edit: {
			kind: 'text',
			lineId: 'b001',
			previous: otherOriginalLine,
			next: otherEditedLine,
		},
	})
	expect(ch2Result.scenes[0].nvs).toContain(otherEditedLine)
	expect(blockedFinished).toBe(false)

	expect(changes(project)).toHaveLength(1)

	let sameChapterDone = false
	const queuedCh1 = service
		.editLine({
			...target,
			editorId: ch1.editorId,
			sceneId,
			expectedRevision: ch1.chapter.revision,
			edit: {
				kind: 'text',
				lineId: 'a001',
				previous: originalLine,
				next: editedLine,
			},
		})
		.then((snapshot) => {
			sameChapterDone = true
			return snapshot
		})

	let drained = false
	const drain = drainResourceLocks(project).then(() => {
		drained = true
	})
	for (let i = 0; i < 10; i++) await Promise.resolve()
	expect(sameChapterDone).toBe(false)
	expect(drained).toBe(false)

	release.resolve()
	await expect(blocked).resolves.toBe('held')
	await drain
	const ch1Result = await queuedCh1
	expect(sameChapterDone).toBe(true)
	expect(drained).toBe(true)
	expect(ch1Result.scenes[0].nvs).toContain(editedLine)
})

test('runtime work settings reads are non-blocking and shutdown drains in-flight resource locks before closing', async () => {
	using project = await fixture()
	const dataDir = join(directory, 'data')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', workId), project.root)
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createAesGcmCipher(Buffer.alloc(32, 7)),
		keychainAvailable: false,
	})
	const controller = new AbortController()
	await runtime.registry.run(
		'editor.open',
		{ workId, chapterId },
		controller.signal,
	)

	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const inFlight = withResourceLock(
		project,
		`chapter:${chapterId}`,
		async () => {
			entered.resolve()
			await release.promise
		},
	)
	await entered.promise

	await expect(
		runtime.registry.run('work.getSettings', { workId }, controller.signal),
	).resolves.toHaveProperty('settings')

	let shutdownDone = false
	const shuttingDown = runtime.shutdown().then(() => {
		shutdownDone = true
	})
	for (let i = 0; i < 10; i++) await Promise.resolve()
	expect(shutdownDone).toBe(false)

	release.resolve()
	await inFlight
	await shuttingDown
	expect(shutdownDone).toBe(true)
})
