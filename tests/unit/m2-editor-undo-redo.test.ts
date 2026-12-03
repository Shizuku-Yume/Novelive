import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { afterEach, expect, test, vi } from 'vitest'
import { ProjectEditor } from '../../packages/creator/src/editor/history'
import { Project } from '../../packages/creator/src/project'
import type { EditorLineEdit } from '../../packages/ui/src/pages/editor/types'
import { useEditorActions } from '../../packages/ui/src/pages/editor/useEditorActions'

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const volumeId = 'v0001'
const chapterId = 'ch0001'
const sceneId = 'aabbccdd'
const target = { workId, chapterId }
const ref = { ...target, volumeId }
const originalScene = [
	'scene 旧屋',
	'source p0001-p0001',
	'',
	'rin: 灯亮了。 #a001',
	'rin: 走吧。 #a002',
	'',
].join('\n')

let directory: string

async function fixture() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-m2-ui-undo-'))
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '灯火',
		volumeIds: [volumeId],
	})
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
	await project.write(projectFiles.chapter(ref), {
		formatVersion,
		chapterId,
		title: '灯',
		sceneIds: [sceneId],
		paragraphIds: ['p0001'],
		cg: [],
	})
	await project.writeFile(projectFiles.chapterText(chapterId), '灯亮了。\n')
	await project.writeFile(projectFiles.scene(ref, sceneId), originalScene)
	await project.write(projectFiles.character({ level: 'series' }, 'rin'), {
		formatVersion,
		entries: [{ id: 'rin', name: '凛', status: 'confirmed', aliases: [] }],
	})
	return project
}

afterEach(() => rm(directory, { recursive: true, force: true }))

type Chapter = Awaited<ReturnType<ProjectEditor['open']>>['chapter']

/**
 * React 渲染循环仿真：useEditorActions 不用任何 React hook，只是一
 * 个闭包工厂——每次「渲染」用最新状态重调它，set 函数按 useState 的
 * 合同（值或函数更新）写回共享 state。window.novelive 直连真实后端
 * ProjectEditor，批次/撤销/重做走与产品完全相同的代码路径。
 */
function createHarness(editorId: string) {
	const state = {
		editorId,
		chapter: undefined as Chapter | undefined,
		draft: '',
		undoLines: [] as string[],
		redoStack: [] as { sceneId: string; edit: EditorLineEdit }[][],
		undoEdits: [] as { sceneId: string; edit: EditorLineEdit }[][],
		busy: false,
		errors: [] as { text: string; detail?: string }[],
		toasts: [] as string[],
		editedLineIds: new Set<string>() as ReadonlySet<string>,
	}
	const apply = <T>(current: T, update: T | ((value: T) => T)): T =>
		typeof update === 'function' ? (update as (value: T) => T)(current) : update
	const scene = () => state.chapter?.scenes[0]
	const render = () => {
		const opening = state.chapter
			? { editorId: state.editorId, chapter: state.chapter }
			: undefined
		return useEditorActions({
			id: workId,
			opening: opening as never,
			chapter: state.chapter as never,
			chapterId,
			scene: scene() as never,
			sceneIndex: 0,
			draft: state.draft,
			dirty:
				!!state.chapter &&
				state.draft.replace(/\r\n?/g, '\n') !==
					(scene()?.nvs ?? '').replace(/\r\n?/g, '\n'),
			busy: state.busy,
			undoLines: state.undoLines,
			redoStack: state.redoStack,
			expression: undefined,
			instruction: '',
			proposal: undefined,
			selected: [],
			pendingRefresh: false,
			rewriteSourceParagraph: undefined,
			rewriteRequest: { current: 0 },
			rewriteCall: { current: null },
			undoEditsRef: { current: state.undoEdits },
			toast: (message: string) => {
				state.toasts.push(message)
			},
			setOpening: (update) => {
				const value = apply(opening, update as never) as
					| { chapter: Chapter }
					| undefined
				state.chapter = value?.chapter
			},
			setDraft: (value) => {
				state.draft = value
			},
			setProposal: () => {},
			setBusy: (value) => {
				state.busy = value
			},
			setError: (error) => {
				if (error) state.errors.push(error)
			},
			setUndoLines: (update) => {
				state.undoLines = apply(state.undoLines, update)
			},
			setRedoStack: (update) => {
				state.redoStack = apply(state.redoStack, update as never) as never
			},
			setEditedLineIds: (update) => {
				state.editedLineIds = update(state.editedLineIds)
			},
			setPendingRefresh: () => {},
			setRefresh: () => {},
			setSelected: () => {},
			setRewriteOpen: () => {},
			setRewriteSourceParagraph: () => {},
			setCompare: () => {},
			selfRevisionsRef: { current: new Set<string>() },
		})
	}
	const settle = async () => {
		await vi.waitFor(
			() => {
				if (state.busy) throw new Error('busy')
			},
			{ timeout: 5000, interval: 5 },
		)
	}
	return { state, render, settle }
}

function wireBackend(service: ProjectEditor) {
	const root = globalThis as { window?: unknown }
	const previous = root.window
	root.window = {
		novelive: {
			call(command: string, input: Record<string, unknown>) {
				const invoke = async () => {
					if (command === 'editor.editLines')
						return service.editLines(input as never)
					if (command === 'editor.editLine')
						return service.editLine(input as never)
					if (command === 'editor.undo') return service.undo(input as never)
					if (command === 'editor.snapshot')
						return service.snapshotDetails(input as never)
					throw new Error(`unhandled ${command}`)
				}
				return { promise: invoke(), cancel() {} }
			},
		},
	}
	return () => {
		if (previous === undefined) delete root.window
		else root.window = previous
	}
}

test('UI batch save → undo → redo round trip through the real backend keeps bytes and line ids stable', async () => {
	using project = await fixture()
	const service = new ProjectEditor(project, volumeId, workId)
	const unwire = wireBackend(service)
	try {
		const opened = await service.open(target)
		const harness = createHarness(opened.editorId)
		const { state, render, settle } = harness
		state.chapter = opened.chapter
		state.draft = opened.chapter.scenes[0]?.nvs ?? ''
		state.undoLines = [...opened.undoLines]

		// —— 批次保存：text + insert 一批两个编辑 ——
		state.draft = originalScene.replace(
			'rin: 灯亮了。 #a001',
			'rin: 灯灭了。 #a001\n: 插入的旁白。',
		)
		await render().save()
		expect(state.errors).toEqual([])
		const afterSave = state.chapter?.scenes[0]?.nvs ?? ''
		expect(afterSave).toContain('灯灭了')
		expect(afterSave).toContain('插入的旁白')
		expect(state.undoLines).toHaveLength(1)
		expect(state.undoLines[0]).toContain(',')
		expect(state.redoStack).toHaveLength(0)
		expect(state.undoEdits).toHaveLength(1)
		expect(state.undoEdits[0]).toHaveLength(2)
		const insertedId = afterSave.match(/插入的旁白。 #([0-9a-f]{4})/)?.[1]
		expect(insertedId).toMatch(/^[0-9a-f]{4}$/)
		expect(state.draft).toBe(afterSave) // dirty 已清
		expect(state.toasts).toContain('已保存')

		// —— 撤销：整批两个编辑一次回退 ——
		render().undo()
		await settle()
		expect(state.errors).toEqual([])
		expect(state.chapter?.scenes[0]?.nvs).toBe(originalScene)
		expect(state.undoLines).toHaveLength(0)
		// redo 栈顶是完整正向批次（两个编辑一组）；insert 已规范化成
		// 带原 id 的重插——不是重新分配 id 的白板插入。
		expect(state.redoStack).toHaveLength(1)
		expect(state.redoStack[0]).toHaveLength(2)
		const redoInsert = state.redoStack[0]?.[1]?.edit
		expect(redoInsert?.kind).toBe('insert')
		if (redoInsert?.kind === 'insert') {
			expect(redoInsert.lineId).toBe(insertedId)
			expect(redoInsert.text).toContain(`#${insertedId}`)
		}

		// —— 重做：整批重放，逐字节回到保存后状态，行 id 稳定 ——
		render().redo()
		await settle()
		expect(state.errors).toEqual([])
		expect(state.chapter?.scenes[0]?.nvs).toBe(afterSave)
		expect(state.redoStack).toHaveLength(0)
		expect(state.undoLines).toHaveLength(1)
		expect(state.chapter?.scenes[0]?.nvs).toContain(`#${insertedId}`)
		expect(state.toasts).toContain('已重做')

		// —— 再次撤销+重做：往返可重复 ——
		render().undo()
		await settle()
		expect(state.chapter?.scenes[0]?.nvs).toBe(originalScene)
		render().redo()
		await settle()
		expect(state.chapter?.scenes[0]?.nvs).toBe(afterSave)
	} finally {
		unwire()
	}
})

test('UI insert → undo → redo reinserts at the original position with the original id', async () => {
	using project = await fixture()
	const service = new ProjectEditor(project, volumeId, workId)
	const unwire = wireBackend(service)
	try {
		const opened = await service.open(target)
		const harness = createHarness(opened.editorId)
		const { state, render, settle } = harness
		state.chapter = opened.chapter
		state.draft = originalScene
		state.undoLines = []

		state.draft = originalScene.replace(
			'rin: 走吧。 #a002',
			'rin: 走吧。 #a002\n: 末尾补一句。',
		)
		await render().save()
		expect(state.errors).toEqual([])
		const savedNvs = state.chapter?.scenes[0]?.nvs ?? ''
		const newId = savedNvs.match(/末尾补一句。 #([0-9a-f]{4})/)?.[1]
		expect(newId).toMatch(/^[0-9a-f]{4}$/)

		render().undo()
		await settle()
		expect(state.chapter?.scenes[0]?.nvs).toBe(originalScene)

		render().redo()
		await settle()
		const redone = state.chapter?.scenes[0]?.nvs ?? ''
		expect(redone).toBe(savedNvs)
		expect(redone).toContain(`#${newId}`)
	} finally {
		unwire()
	}
})
