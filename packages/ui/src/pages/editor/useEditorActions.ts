import type { RewriteProposal } from '@novelive/creator/contract'
import { Redo2 } from 'lucide-react'
import type { RefObject } from 'react'
import type { ToastFn } from '../../components/Toast'
import { scoped } from '../../i18n'
import { LocalizedError, toPageError } from './page-error'
import type { EditorChapter, EditorLineEdit, EditorOpening } from './types'

const t = scoped('editor')

type Scene = EditorChapter['scenes'][number]

export type EditorEditTarget = {
	workId: string
	chapterId: string
	editorId: string
	expectedRevision: string
}

export function useEditorActions({
	id,
	opening,
	chapter,
	chapterId,
	scene,
	sceneIndex,
	draft,
	dirty,
	busy,
	undoLines,
	redoStack,
	expression,
	instruction,
	proposal,
	selected,
	pendingRefresh,
	rewriteSourceParagraph,
	rewriteRequest,
	undoEditsRef,
	toast,
	setOpening,
	setDraft,
	setProposal,
	setBusy,
	setError,
	setUndoLines,
	setRedoStack,
	setEditedLineIds,
	setPendingRefresh,
	setRefresh,
	setSelected,
	setRewriteOpen,
	setRewriteSourceParagraph,
}: {
	id: string
	opening: EditorOpening | undefined
	chapter: EditorChapter | undefined
	chapterId: string | undefined
	scene: Scene | undefined
	sceneIndex: number
	draft: string
	dirty: boolean
	busy: boolean
	undoLines: string[]
	redoStack: { sceneId: string; edit: EditorLineEdit }[]
	expression: { lineId: string; current: string; choices: string[] } | undefined
	instruction: string
	proposal: RewriteProposal | undefined
	selected: string[]
	pendingRefresh: boolean
	rewriteSourceParagraph: { id: string; text: string } | undefined
	rewriteRequest: RefObject<number>
	undoEditsRef: RefObject<{ sceneId: string; edit: EditorLineEdit }[]>
	toast: ToastFn
	setOpening(
		value:
			| EditorOpening
			| undefined
			| ((value: EditorOpening | undefined) => EditorOpening | undefined),
	): void
	setDraft(value: string): void
	setProposal(value: RewriteProposal | undefined): void
	setBusy(value: boolean): void
	setError(error: { text: string; detail?: string } | null): void
	setUndoLines(update: string[] | ((lines: string[]) => string[])): void
	setRedoStack(
		update:
			| { sceneId: string; edit: EditorLineEdit }[]
			| ((
					stack: { sceneId: string; edit: EditorLineEdit }[],
			  ) => { sceneId: string; edit: EditorLineEdit }[]),
	): void
	setEditedLineIds(
		update: (ids: ReadonlySet<string>) => ReadonlySet<string>,
	): void
	setPendingRefresh(value: boolean): void
	setRefresh(update: (value: number) => number): void
	setSelected(value: string[]): void
	setRewriteOpen(value: boolean): void
	setRewriteSourceParagraph(
		value: { id: string; text: string } | undefined,
	): void
}) {
	function accept(next: EditorChapter) {
		setOpening((value) => (value ? { ...value, chapter: next } : value))
		setDraft(next.scenes[sceneIndex]?.nvs ?? '')
		setProposal(undefined)
	}

	async function run(action: () => Promise<void>) {
		if (busy) return
		setBusy(true)
		setError(null)
		try {
			await action()
		} catch (cause) {
			setError(toPageError(cause))
		} finally {
			setBusy(false)
		}
	}

	const target: EditorEditTarget | undefined =
		opening && chapter && chapterId
			? {
					workId: id,
					chapterId,
					editorId: opening.editorId,
					expectedRevision: chapter.revision,
				}
			: undefined

	async function save() {
		if (!target || !scene) return
		const previous = scene.nvs.split(/\r\n?|\n/)
		const next = draft.split(/\r\n?|\n/)
		const changed = next.flatMap((value, index) =>
			value !== previous[index] ? [index] : [],
		)
		const index = changed[0]
		if (
			previous.length !== next.length ||
			changed.length !== 1 ||
			index === undefined
		)
			throw new LocalizedError(t('每次保存请只修改一句，不能增加或删除行'))
		const lineId = previous[index]?.match(/ #([0-9a-f]{4})\s*$/)?.[1]
		if (
			!lineId ||
			!next[index]?.trim() ||
			next[index]?.match(/ #([0-9a-f]{4})\s*$/)?.[1] !== lineId
		)
			throw new LocalizedError(t('这一行无法保存，请只修改句子内容'))
		const edit: EditorLineEdit = {
			kind: 'text',
			lineId,
			previous: previous[index] as string,
			next: next[index] as string,
		}
		const saved = await window.novelive.call('editor.editLine', {
			...target,
			sceneId: scene.sceneId,
			edit,
		}).promise
		accept(saved)
		if (saved.revision !== target.expectedRevision) {
			setUndoLines((lines) => [...lines, `${scene.sceneId}:${lineId}`])
			undoEditsRef.current.push({ sceneId: scene.sceneId, edit })
			setRedoStack([])
			setEditedLineIds((ids) => new Set(ids).add(lineId))
		}
	}

	function discard() {
		if (pendingRefresh) {
			setPendingRefresh(false)
			setRefresh((value) => value + 1)
		} else if (scene) setDraft(scene.nvs)
	}

	function undo() {
		if (dirty && scene) {
			discard()
			return
		}
		if (!target || !undoLines.length) return
		void run(async () => {
			accept(await window.novelive.call('editor.undo', target).promise)
			setUndoLines((lines) => lines.slice(0, -1))
			// Move the last undo edit to the redo stack
			const popped = undoEditsRef.current.pop()
			if (popped) setRedoStack((stack) => [...stack, popped])
		})
	}

	function redo() {
		if (!target || !redoStack.length || dirty) return
		const entry = redoStack[redoStack.length - 1]
		if (!entry) return
		void run(async () => {
			const saved = await window.novelive.call('editor.editLine', {
				...target,
				sceneId: entry.sceneId,
				edit: entry.edit,
			}).promise
			accept(saved)
			setRedoStack((stack) => stack.slice(0, -1))
			undoEditsRef.current.push(entry)
			const lineId =
				entry.edit.kind === 'text' || entry.edit.kind === 'expression'
					? entry.edit.lineId
					: undefined
			if (lineId) {
				setUndoLines((lines) => [...lines, `${entry.sceneId}:${lineId}`])
				setEditedLineIds((ids) => new Set(ids).add(lineId))
			}
			toast(t('已重做'), Redo2)
		})
	}

	function changeExpression(next: string) {
		if (!target || !scene || !expression || next === expression.current) return
		const edit: EditorLineEdit = {
			kind: 'expression',
			lineId: expression.lineId,
			previous: expression.current,
			next,
		}
		void run(async () => {
			const saved = await window.novelive.call('editor.editLine', {
				...target,
				sceneId: scene.sceneId,
				edit,
			}).promise
			accept(saved)
			if (saved.revision !== target.expectedRevision) {
				setUndoLines((lines) => [
					...lines,
					`${scene.sceneId}:${expression.lineId}`,
				])
				undoEditsRef.current.push({ sceneId: scene.sceneId, edit })
				setRedoStack([])
				setEditedLineIds((ids) => new Set(ids).add(expression.lineId))
			}
		})
	}

	function generateRewrite() {
		if (!target || !scene) return
		void run(async () => {
			const request = ++rewriteRequest.current
			const value = await window.novelive.call('editor.rewriteScene', {
				workId: id,
				chapterId: target.chapterId,
				sceneId: scene.sceneId,
				expectedRevision: target.expectedRevision,
				instruction,
				sourceIds: rewriteSourceParagraph
					? [rewriteSourceParagraph.id]
					: scene.sourceIds,
			}).promise
			if (request !== rewriteRequest.current) return
			setProposal(value)
			setSelected(value.hunks.map((hunk) => hunk.id))
		})
	}

	function applyRewrite() {
		if (!proposal || !target) return
		void run(async () => {
			const applied = await window.novelive.call('editor.applyRewrite', {
				workId: id,
				chapterId: target.chapterId,
				sceneId: proposal.sceneId,
				expectedRevision: proposal.expectedRevision,
				proposalId: proposal.proposalId,
				hunkIds: selected,
			}).promise
			const fresh = await window.novelive.call('editor.snapshot', {
				workId: id,
				chapterId: target.chapterId,
				editorId: opening?.editorId,
			}).promise
			setUndoLines(fresh.undoLines)
			accept(applied)
			setRewriteOpen(false)
			setRedoStack([])
		})
	}

	const closeRewrite = () => {
		rewriteRequest.current += 1
		setRewriteOpen(false)
		setProposal(undefined)
		setRewriteSourceParagraph(undefined)
	}

	return {
		accept,
		run,
		target,
		save,
		discard,
		undo,
		redo,
		changeExpression,
		generateRewrite,
		applyRewrite,
		closeRewrite,
	}
}
