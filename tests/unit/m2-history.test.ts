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
import {
	applyBibleProposal,
	bibleRevision,
} from '../../packages/creator/src/bible/editing'
import { ChatStore } from '../../packages/creator/src/chat/store'
import { createAesGcmCipher } from '../../packages/creator/src/config'
import { commands } from '../../packages/creator/src/contract'
import {
	drainResourceLocks,
	listHistory,
	ProjectEditor,
	withResourceLock,
} from '../../packages/creator/src/editor/history'
import {
	pendingMarks,
	replaceMarkSuggestions,
} from '../../packages/creator/src/editor/marks'
import {
	captureChapterRules,
	saveRules,
} from '../../packages/creator/src/editor/rules'
import { Project } from '../../packages/creator/src/project'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { readBible } from '../../packages/creator/src/synthesis/patch'
import { diffSceneEdits } from '../../packages/ui/src/pages/editor/line-diff'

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
	directory = await mkdtemp(join(tmpdir(), 'novelive-m2-history-'))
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

test('edits text, inline marks and expressions by stable ID and audits their inverses', async () => {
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
	const undoneExpression = await service.undo({
		...session,
		expectedRevision: expression.revision,
	})
	expect(undoneExpression.chapter.scenes).toEqual(text.scenes)
	expect(undoneExpression.chapter.revision).not.toBe(text.revision)
	const undoneText = await service.undo({
		...session,
		expectedRevision: undoneExpression.chapter.revision,
	})
	expect(undoneText.chapter.scenes).toEqual(opened.chapter.scenes)
	expect((await project.readFile(path)).toString()).toBe(originalScene)
	expect(undoneText.chapter.revision).not.toBe(opened.chapter.revision)
	const history = listHistory(project, target)
	expect(compile(commands['editor.history'].output).check(history)).toBe(true)
	expect(
		history.entries.map(({ origin, kind, previous, next, lineId }) => ({
			origin,
			kind,
			previous,
			next,
			lineId,
		})),
	).toEqual([
		{
			origin: 'undo',
			kind: 'text',
			previous: `${editedLine} #a001`,
			next: `${originalLine} #a001`,
			lineId: 'a001',
		},
		{
			origin: 'undo',
			kind: 'expression',
			previous: happy,
			next: neutral,
			lineId: 'a001',
		},
		{
			origin: 'creator',
			kind: 'expression',
			previous: neutral,
			next: happy,
			lineId: 'a001',
		},
		{
			origin: 'creator',
			kind: 'text',
			previous: `${originalLine} #a001`,
			next: `${editedLine} #a001`,
			lineId: 'a001',
		},
	])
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
		const undone = await service.undo({
			...session,
			expectedRevision: updated.revision,
		})
		expect(undone.chapter.scenes[1].nvs).toBe(scene)
		expect((await project.readFile(secondPath)).toString()).toBe(scene)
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
	const reverted = await service.undo({
		...input,
		expectedRevision: rebased.revision,
	})
	expect(reverted.chapter.scenes[0].nvs).toBe(originalScene)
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
	expect(listHistory(project, target).entries).toHaveLength(2)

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
	expect(listHistory(project, target).entries).toHaveLength(3)
})

test('insert/delete/move round trip with undo/redo keeps line ids stable (ED-3)', async () => {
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
	expect(inserted.scenes[0].nvs).toContain(
		`${editedLine.includes('letter') ? 'rin: 灯亮了。' : 'rin: 灯亮了。'} #a001`,
	)
	// 撤销插入 = 删除该行。
	const undoneInsert = await service.undo({
		...session,
		expectedRevision: inserted.revision,
	})
	expect(undoneInsert.chapter.scenes[0].nvs).toBe(originalScene)
	// 重做插入：同一 id 恢复。
	const redone = await service.editLine({
		...session,
		sceneId,
		expectedRevision: undoneInsert.chapter.revision,
		edit: {
			kind: 'insert',
			afterLineId: 'a001',
			lineId: newId as string,
			text: `: 插入的旁白。 #${newId}`,
		},
	})
	expect(redone.scenes[0].nvs).toContain(`插入的旁白。 #${newId}`)
	// 删除原句 a001。
	const deleted = await service.editLine({
		...session,
		sceneId,
		expectedRevision: redone.revision,
		edit: { kind: 'delete', lineId: 'a001' },
	})
	expect(deleted.scenes[0].nvs).not.toContain('灯亮了')
	expect((await project.readFile(path)).toString()).toBe(deleted.scenes[0].nvs)
	// 撤销删除：原文逐字节恢复（id 稳定）。
	const restored = await service.undo({
		...session,
		expectedRevision: deleted.revision,
	})
	expect(restored.chapter.scenes[0].nvs).toBe(redone.scenes[0].nvs)
	// 移动：把 a001 移到场景顶部。
	const moved = await service.editLine({
		...session,
		sceneId,
		expectedRevision: restored.chapter.revision,
		edit: { kind: 'move', lineId: 'a001', afterLineId: null, block: ['a001'] },
	})
	const rows = moved.scenes[0].nvs.split(/\r\n?|\n/)
	const a001Index = rows.findIndex((row) => row.includes('#a001'))
	const insertIndex = rows.findIndex((row) => row.includes(`#${newId}`))
	expect(a001Index).toBeGreaterThanOrEqual(0)
	expect(a001Index).toBeLessThan(insertIndex)
	// 撤销移动：完全还原。
	const unmoved = await service.undo({
		...session,
		expectedRevision: moved.revision,
	})
	expect(unmoved.chapter.scenes[0].nvs).toBe(restored.chapter.scenes[0].nvs)
	// 历史条目齐全且带撤销所需的载荷。
	const kinds = listHistory(project, target).entries.map((entry) => entry.kind)
	expect(kinds).toContain('insert')
	expect(kinds).toContain('delete')
	expect(kinds).toContain('move')
})

test('undo returns the forward batch and redo re-applies it with stable line ids (ED-3/ED-6)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const session = { ...target, editorId }
	// —— 批次撤销/重做往返：text + insert 一个批次 ——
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
	const insertedRow = batch.scenes[0].nvs
		.split(/\r\n?|\n/)
		.find((row) => row.includes('批量插入'))
	const newId = insertedRow?.match(/ #([0-9a-f]{4})\s*$/)?.[1]
	expect(newId).toMatch(/^[0-9a-f]{4}$/)
	// undo 返回正向批次（应用序）+ 更新后的 undoLines；insert 已被规范化
	// 成「带原 id 的重插」，重做不再需要碰运气分配新 id。
	const undone = await service.undo({
		...session,
		expectedRevision: batch.revision,
	})
	expect(undone.chapter.scenes[0].nvs).toBe(originalScene)
	expect(undone.undoLines).toEqual([])
	expect(undone.undone).toHaveLength(2)
	expect(undone.undone[0]).toMatchObject({
		sceneId,
		edit: { kind: 'text', lineId: 'a001', next: `${editedLine} #a001` },
	})
	expect(undone.undone[1]).toMatchObject({
		sceneId,
		edit: { kind: 'insert', lineId: newId, afterLineId: 'a001' },
	})
	// insert 重放文本必须带 `#id` 后缀——重插合同凭它还原原 id。
	const reinsert = undone.undone[1]?.edit
	expect(reinsert?.kind).toBe('insert')
	if (reinsert?.kind === 'insert') expect(reinsert.text).toContain(`#${newId}`)
	// 重做 = 原样重放 undone 批次，逐字节回到批次后的状态。
	const redone = await service.editLines({
		...session,
		expectedRevision: undone.chapter.revision,
		edits: undone.undone,
	})
	expect(redone.scenes[0].nvs).toBe(batch.scenes[0].nvs)
	expect(redone.scenes[0].nvs).toContain(`#${newId}`)
	// —— 单独 insert 的撤销/重做往返 ——
	const inserted = await service.editLines({
		...session,
		expectedRevision: redone.revision,
		edits: [
			{
				sceneId,
				edit: {
					kind: 'insert',
					afterLineId: newId as string,
					lineId: '',
					text: ': 第二条插入。',
				},
			},
		],
	})
	const secondRow = inserted.scenes[0].nvs
		.split(/\r\n?|\n/)
		.find((row) => row.includes('第二条插入'))
	const secondId = secondRow?.match(/ #([0-9a-f]{4})\s*$/)?.[1]
	const undoneInsert = await service.undo({
		...session,
		expectedRevision: inserted.revision,
	})
	expect(undoneInsert.chapter.scenes[0].nvs).toBe(redone.scenes[0].nvs)
	expect(undoneInsert.undone).toHaveLength(1)
	// 重做这个 insert：行 id 复原为 secondId（重插合同），位置也在原锚后。
	const redoneInsert = await service.editLines({
		...session,
		expectedRevision: undoneInsert.chapter.revision,
		edits: undoneInsert.undone,
	})
	expect(redoneInsert.scenes[0].nvs).toBe(inserted.scenes[0].nvs)
	expect(redoneInsert.scenes[0].nvs).toContain(`#${secondId}`)
	// —— delete 的撤销/重做往返 ——
	const deleted = await service.editLines({
		...session,
		expectedRevision: redoneInsert.revision,
		edits: [{ sceneId, edit: { kind: 'delete', lineId: 'a001' } }],
	})
	expect(deleted.scenes[0].nvs).not.toContain('#a001')
	const undoneDelete = await service.undo({
		...session,
		expectedRevision: deleted.revision,
	})
	expect(undoneDelete.chapter.scenes[0].nvs).toBe(redoneInsert.scenes[0].nvs)
	expect(undoneDelete.undone).toHaveLength(1)
	expect(undoneDelete.undone[0]?.edit).toMatchObject({
		kind: 'delete',
		lineId: 'a001',
	})
	// 重做 delete：再次删除同一行，状态回到 deleted。
	const redoneDelete = await service.editLines({
		...session,
		expectedRevision: undoneDelete.chapter.revision,
		edits: undoneDelete.undone,
	})
	expect(redoneDelete.scenes[0].nvs).toBe(deleted.scenes[0].nvs)
	// —— move 的撤销/重做往返 ——
	const sceneBeforeMove = redoneDelete.scenes[0].nvs
	const moved = await service.editLines({
		...session,
		expectedRevision: redoneDelete.revision,
		edits: [
			{
				sceneId,
				edit: {
					kind: 'move',
					lineId: newId as string,
					afterLineId: null,
					block: [newId as string],
				},
			},
		],
	})
	expect(moved.scenes[0].nvs).not.toBe(sceneBeforeMove)
	const undoneMove = await service.undo({
		...session,
		expectedRevision: moved.revision,
	})
	expect(undoneMove.chapter.scenes[0].nvs).toBe(sceneBeforeMove)
	const redoneMove = await service.editLines({
		...session,
		expectedRevision: undoneMove.chapter.revision,
		edits: undoneMove.undone,
	})
	expect(redoneMove.scenes[0].nvs).toBe(moved.scenes[0].nvs)
})

test('cross-session undo reconstruction drops the insert inverse once the inserted line was edited (ED-6)', async () => {
	let project = await fixture()
	const root = project.root
	try {
		const service = editor(project)
		const opened = await service.open(target)
		const session = { ...target, editorId: opened.editorId }
		// 插入一行，然后再编辑这行——插入不再可撤销（撤销会吞掉后续编辑）。
		const inserted = await service.editLine({
			...session,
			sceneId,
			expectedRevision: opened.chapter.revision,
			edit: {
				kind: 'insert',
				afterLineId: 'a001',
				lineId: '',
				text: ': 插入的旁白。',
			},
		})
		const insertedRow = inserted.scenes[0].nvs
			.split(/\r\n?|\n/)
			.find((row) => row.includes('插入的旁白'))
		const newId = insertedRow?.match(/ #([0-9a-f]{4})\s*$/)?.[1] as string
		expect(newId).toMatch(/^[0-9a-f]{4}$/)
		const editedAfter = await service.editLine({
			...session,
			sceneId,
			expectedRevision: inserted.revision,
			edit: {
				kind: 'text',
				lineId: newId,
				previous: ': 插入的旁白。',
				next: ': 改过的插入旁白。',
			},
		})
		project.close()
		// 重开：跨会话重建 undo 栈。栈顶应是「编辑插入行」这一条 text——
		// 它撤销后露出的 insert 条目不能再删行（文本已变），重建到此为止。
		project = await Project.open(root)
		const reopened = editor(project)
		const fresh = await reopened.open(target)
		expect(fresh.undoLines).toHaveLength(1)
		const undone = await reopened.undo({
			...target,
			editorId: fresh.editorId,
			expectedRevision: fresh.chapter.revision,
		})
		expect(undone.chapter.scenes[0].nvs).toContain(': 插入的旁白。')
		// 撤销 text 后栈空：insert 那条因文本已被改动而不可逆，
		// 不会出现在重建的 undo 栈里。
		expect(undone.undoLines).toEqual([])
		void editedAfter
	} finally {
		project.close()
	}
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
	const fresh = await service.snapshot({ ...target, editorId })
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

test('no-op moves and unchanged text edits write nothing and record no history', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId } = await service.open(target)
	const session = { ...target, editorId }
	const before = listHistory(project, target).entries.length
	// 先把第二场景变成两行：a001 在前 a002 在后——此时把 a002 移到
	// a001 之后语义 noop（它已经在那里）。移动只搬非空行，所以「移到
	// 场景顶部」对任何上方有空行的行都不算 noop；真正恒等的位置是
	// 块已经紧贴目标锚。
	const twoLines =
		'scene 门外\nsource p0002-p0002\n\nrin: 走吧。 #a001\nrin: 慢着。 #a002\n'
	await project.writeFile(secondPath, twoLines)
	const fresh = await service.snapshot({ ...target, editorId })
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
	expect(listHistory(project, target).entries).toHaveLength(before)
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
	expect(listHistory(project, target).entries).toHaveLength(before)
})

test('multi-line move chains persist the draft order through the real backend (ED-3)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const session = { ...target, editorId }
	// 搭一个五句场景：a001..a005 顺序排开，走 diffSceneEdits → editLines
	// 的完整链路验证多行移动链的最终顺序。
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
	const swapped = await service
		.editLines({
			...session,
			expectedRevision: chapter.revision,
			edits: [
				{
					sceneId,
					edit: {
						kind: 'insert',
						afterLineId: 'a001',
						lineId: '',
						text: ': 二',
					},
				},
			],
		})
		.catch(() => null)
	void swapped
	// 直接整段替换 scene 文件内容，走一遍真实文件读写。
	await project.writeFile(path, five)
	const fresh = await service.snapshot({ ...target, editorId })
	// 复习者复现 1：草稿顺序 a003 a004 a005 a001 a002（a001+a002 移到底部）。
	const draftOne = five
		.replace(': 一 #a001\n: 二 #a002\n', '')
		.replace(': 五 #a005', ': 五 #a005\n: 一 #a001\n: 二 #a002')
	const { edits: editsOne, blocked: blockedOne } = diffSceneEdits(
		five,
		draftOne,
	)
	expect(blockedOne).toBe(false)
	const appliedOne = await service.editLines({
		...session,
		expectedRevision: fresh.revision,
		edits: editsOne.map((edit) => ({ sceneId, edit })),
	})
	const orderOne = [
		...appliedOne.scenes[0].nvs.matchAll(/#([0-9a-f]{4})/g),
	].map((match) => match[1])
	expect(orderOne).toEqual(['a003', 'a004', 'a005', 'a001', 'a002'])
	// 复习者复现 2：a001→a004、a003→a004，最终 a002 a004 a001 a003 a005。
	const base = appliedOne.scenes[0].nvs
	const draftTwo = [
		'scene 旧屋',
		'source p0001-p0001',
		'',
		'@show duration 0.3 rin/coat/neutral center',
		': 二 #a002',
		': 四 #a004',
		': 一 #a001',
		': 三 #a003',
		': 五 #a005',
		'',
	].join('\n')
	const { edits: editsTwo, blocked: blockedTwo } = diffSceneEdits(
		base,
		draftTwo,
	)
	expect(blockedTwo).toBe(false)
	const appliedTwo = await service.editLines({
		...session,
		expectedRevision: appliedOne.revision,
		edits: editsTwo.map((edit) => ({ sceneId, edit })),
	})
	const orderTwo = [
		...appliedTwo.scenes[0].nvs.matchAll(/#([0-9a-f]{4})/g),
	].map((match) => match[1])
	expect(orderTwo).toEqual(['a002', 'a004', 'a001', 'a003', 'a005'])
	// 撤销两次移动链：两次 undo 逐组回退。
	const undoTwo = await service.undo({
		...session,
		expectedRevision: appliedTwo.revision,
	})
	expect(undoTwo.chapter.scenes[0].nvs).toBe(appliedOne.scenes[0].nvs)
})

test('batched multi-line save is atomic and undoes as one group (ED-3)', async () => {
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
	// 一次 undo 同时回退两个编辑。
	const undone = await service.undo({
		...session,
		expectedRevision: batch.revision,
	})
	expect(undone.chapter.scenes[0].nvs).toBe(originalScene)
	// 原子性：批次里第二个编辑无效时什么都不写、什么都不记。
	const before = listHistory(project, target).entries.length
	await expect(
		service.editLines({
			...session,
			expectedRevision: undone.chapter.revision,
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
				{ sceneId, edit: { kind: 'delete', lineId: 'ffff' } },
			],
		}),
	).rejects.toMatchObject({ code: 'not_found' })
	expect((await project.readFile(path)).toString()).toBe(originalScene)
	expect(listHistory(project, target).entries).toHaveLength(before)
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

test('compare-view mine resolution: re-diff against latest revision merges user draft (ED-7)', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter } = await service.open(target)
	const session = { ...target, editorId }
	// 用户草稿：基于打开时的版本把「灯亮了」改成「灯灭了」。
	const userDraftScene = originalScene.replace('rin: 灯亮了。', 'rin: 灯灭了。')
	// 外部改动先于保存落盘：另一行被 Agent 改了（同场景其他文本行不动）。
	// 这里用第二个场景的编辑 bump revision，再改同场景一行模拟真正的冲突源。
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
	// 用户按旧 revision 保存自己的文本修改：结构差异 insert 已经在
	// 服务器上，单行 text 目标行未变——自动重base成功的情况已覆盖；
	// 这里直接演练对比视图「采用我的版本」的完整流程：
	// 1. 拉最新快照；2. 客户端 diff(最新nvs, 我的草稿)；3. 以最新 revision 重放。
	const fresh = await service.snapshot({ ...target, editorId })
	const latestNvs = fresh.scenes[0].nvs
	const { edits, blocked } = diffSceneEdits(latestNvs, userDraftScene)
	expect(blocked).toBe(false)
	// 「采用我的版本」采纳的就是草稿原样：文本修改一个 text 编辑，
	// 外部插入的行在草稿里不存在，因此 diff 出一个 delete——
	// 右列显示什么，落盘就是什么，没有隐藏合并语义。
	// previous 必须匹配最新服务器文本（而不是用户打开时的旧文本）。
	expect(edits).toHaveLength(2)
	expect(edits[0]).toMatchObject({ kind: 'text', lineId: 'a001' })
	expect(edits[1]).toMatchObject({ kind: 'delete' })
	const applied = await service.editLines({
		...session,
		expectedRevision: fresh.revision,
		edits: edits.map((edit) => ({ sceneId, edit })),
	})
	// 落盘结果就是草稿：文本修改生效，外部插入的行不复存在——
	// 且这一切通过正规编辑完成，历史里可以撤销。
	expect(applied.scenes[0].nvs).not.toContain('外部插入的旁白')
	expect(applied.scenes[0].nvs).toContain('rin: 灯灭了。')
	expect(applied.scenes[0].nvs).not.toContain('rin: 灯亮了。')
	void external
})

test('reopen reconstructs cross-session undo from persisted history (ED-6)', async () => {
	let project = await fixture()
	const root = project.root
	const service = editor(project)
	const opened = await service.open(target)
	const second = await service.open(target)
	const session = { ...target, editorId: opened.editorId }
	const edit = {
		kind: 'text',
		lineId: 'a001',
		previous: originalLine,
		next: editedLine,
	} as const
	try {
		const changed = await service.editLine({
			...session,
			sceneId,
			expectedRevision: opened.chapter.revision,
			edit,
		})
		expect(
			(
				await service.undo({
					...target,
					editorId: second.editorId,
					expectedRevision: changed.revision,
				})
			).chapter,
		).toEqual(changed)
		expect(await service.close(session)).toEqual({ closed: true })
		await expect(
			service.undo({ ...session, expectedRevision: changed.revision }),
		).rejects.toMatchObject({ code: 'not_found' })
		const history = listHistory(project, target)
		project.close()
		project = await Project.open(root)
		const reopened = editor(project)
		const fresh = await reopened.open(target)
		expect(fresh.chapter).toEqual(changed)
		// 跨会话撤销（ED-6）：重开后 undo 栈从历史条目重建，
		// 撤销真实生效——文本回到编辑前，历史追加一条 undo 行。
		const undone = await reopened.undo({
			...target,
			editorId: fresh.editorId,
			expectedRevision: fresh.chapter.revision,
		})
		expect(undone.chapter.scenes[0].nvs).toContain(originalLine)
		expect(undone.chapter.scenes[0].nvs).not.toContain(editedLine)
		const after = listHistory(project, target)
		expect(after.entries.length).toBe(history.entries.length + 1)
		expect(after.entries[0]).toMatchObject({ origin: 'undo', kind: 'text' })
	} finally {
		project.close()
	}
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
	expect(listHistory(project, target).entries).toHaveLength(3)
	expect(listHistory(project, { workId }).entries[0]).toMatchObject({
		kind: 'rules',
		previous: '["灯是红色的"]',
		next: '["灯是绿色的"]',
	})
})

test('restores the exact project file when its audit record cannot be saved', async () => {
	using project = await fixture()
	const service = editor(project)
	const { editorId, chapter, settingsRevision } = await service.open(target)
	const workBefore = await project.readFile(workFile.path)
	project.database.exec(`
		CREATE TRIGGER reject_audit BEFORE INSERT ON history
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
	expect(listHistory(project, { workId }).entries).toEqual([])
	expect(
		(
			await service.undo({
				...target,
				editorId,
				expectedRevision: chapter.revision,
			})
		).chapter,
	).toEqual(chapter)
})

test('in-flight chapter edit does not block unrelated chapter edits, bible proposals, or history reads; drain waits for active locks', async () => {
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
	const payload = {
		kind: 'bible' as const,
		volumeId,
		expectedRevision: bibleRevision(await readBible(project)),
		changes: [
			{
				kind: 'character' as const,
				op: 'update' as const,
				entry: {
					id: 'rin',
					name: '凛',
					description: '穿着外套。',
					aliases: [],
					status: 'candidate' as const,
				},
			},
		],
	}
	project.database
		.prepare(
			'INSERT INTO proposal(proposal_id, work_id, kind, prompt, payload, created_at) VALUES (?, ?, ?, ?, ?, 0)',
		)
		.run(
			'bible-edit',
			workId,
			payload.kind,
			'Edit bible',
			JSON.stringify({ chapterIds: [], payload }),
		)
	const { proposal } = new ChatStore(project.database, workId).proposal(
		'bible-edit',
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

	await expect(applyBibleProposal(project, proposal)).resolves.toEqual({
		status: 'applied',
	})
	expect(blockedFinished).toBe(false)
	expect(listHistory(project, { workId }).entries).toHaveLength(1)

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

test('runtime editor.history is non-blocking and shutdown drains in-flight resource locks before closing', async () => {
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
		runtime.registry.run('editor.history', { workId }, controller.signal),
	).resolves.toEqual({ entries: [] })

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
