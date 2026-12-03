import { commandError, type RewriteProposal } from '@novelive/creator/contract'
import { Check, Redo2 } from 'lucide-react'
import type { RefObject } from 'react'
import type { ToastFn } from '../../components/Toast'
import { scoped } from '../../i18n'
import { diffSceneEdits } from './line-diff'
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

export type EditorCompare = {
	/** 创作者未保存的草稿。 */
	draft: string
	/** 服务器上同一场景的最新文本。 */
	latest: string
	/** 最新章节快照（采用最新版本时整体接受）。 */
	chapter: EditorChapter
	undoLines: string[]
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
	rewriteCall,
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
	setCompare,
	selfRevisionsRef,
	reloadPending,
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
	redoStack: { sceneId: string; edit: EditorLineEdit }[][]
	expression: { lineId: string; current: string; choices: string[] } | undefined
	instruction: string
	proposal: RewriteProposal | undefined
	selected: string[]
	pendingRefresh: boolean
	rewriteSourceParagraph: { id: string; text: string } | undefined
	rewriteRequest: RefObject<number>
	rewriteCall: RefObject<{ cancel(): void } | null>
	undoEditsRef: RefObject<{ sceneId: string; edit: EditorLineEdit }[][]>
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
			| { sceneId: string; edit: EditorLineEdit }[][]
			| ((
					stack: { sceneId: string; edit: EditorLineEdit }[][],
			  ) => { sceneId: string; edit: EditorLineEdit }[][]),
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
	setCompare(value: EditorCompare | undefined): void
	selfRevisionsRef?: RefObject<Set<string>>
	/** 重取待处理长动作结果（IPC-02）：应用/丢弃/关闭对话框后横幅必须刷新。 */
	reloadPending?(): void
}) {
	function accept(next: EditorChapter) {
		// 记录自己写入的 revision：chapter.changed 广播可能先于响应
		// 到达，监听器据此区分「自己的保存」和「外部修改」。
		if (selfRevisionsRef) {
			const set = selfRevisionsRef.current
			set.add(next.revision)
			if (set.size > 40) {
				const first = set.values().next().value
				if (first !== undefined) set.delete(first)
			}
		}
		setOpening((value) => (value ? { ...value, chapter: next } : value))
		setDraft(next.scenes[sceneIndex]?.nvs ?? '')
		setProposal(undefined)
		// 写入完成即与服务器同步：事件先于响应到达时挂上的
		// pendingRefresh/「章节已更新」提示随之失效——accept 的快照本身
		// 已包含所有已提交改动（包括写入期间落盘的外部修改）。
		setPendingRefresh(false)
		setError(null)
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
		// 多行保存（ED-3）：草稿与已保存场景对齐成一批原子编辑，
		// 一次 editor.editLines 落盘；文本/插入/删除/移动混合。
		const { edits, blocked } = diffSceneEdits(scene.nvs, draft)
		if (blocked)
			throw new LocalizedError(
				t('演出指令行和句子编号不能直接改，请撤销那处修改后再保存'),
			)
		if (!edits.length) return
		let saved: EditorChapter
		try {
			saved = await window.novelive.call('editor.editLines', {
				...target,
				edits: edits.map((edit) => ({ sceneId: scene.sceneId, edit })),
			}).promise
		} catch (failure) {
			// ED-7：stale_revision 不是绝境。单行编辑已在后端自动重base；
			// 仍失败说明目标行本身变了——拉最新快照进对比视图，
			// 创作者选「采用我的版本」或「载入最新版本并保留副本」。
			if (commandError.check(failure) && failure.code === 'stale_revision') {
				const fresh = await window.novelive.call('editor.snapshot', {
					workId: id,
					chapterId: target.chapterId,
					editorId: target.editorId,
				}).promise
				setCompare({
					draft,
					latest: fresh.chapter.scenes[sceneIndex]?.nvs ?? '',
					chapter: fresh.chapter,
					undoLines: fresh.undoLines,
				})
				return
			}
			throw failure
		}
		accept(saved)
		if (saved.revision !== target.expectedRevision) {
			// 撤销记账以「批次」为单位：后端一次 undo 原子回退整个批次，
			// UI 也按组入栈/出栈，永远与服务端栈顶一一对应。
			setUndoLines((lines) => [
				...lines,
				edits
					.map(
						(edit) =>
							`${scene.sceneId}:${
								'lineId' in edit && edit.lineId ? edit.lineId : ''
							}`,
					)
					.join(','),
			])
			undoEditsRef.current.push(
				edits.map((edit) => ({ sceneId: scene.sceneId, edit })),
			)
			setRedoStack([])
			setEditedLineIds((ids) => {
				const nextIds = new Set(ids)
				for (const edit of edits)
					if ('lineId' in edit && edit.lineId) nextIds.add(edit.lineId)
				return nextIds
			})
		}
		// no-op 保存（草稿改回了原样）也在这里收尾：草稿已被 accept 重置，
		// 没有反馈会让人以为按键没生效（ED-13）。
		toast(t('已保存'), Check)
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
			// 后端一次 undo 原子回退栈顶整个批次，并返回更新后的 undoLines
			// 与被回退批次的正向编辑——重做记账完全由服务端数据重建，
			// UI 与服务端永不失同步（ED-3/ED-6）。
			const result = await window.novelive.call('editor.undo', target).promise
			accept(result.chapter)
			setUndoLines(result.undoLines)
			undoEditsRef.current.pop()
			if (result.undone.length)
				setRedoStack((stack) => [
					...stack,
					result.undone.map(({ sceneId, edit }) => ({ sceneId, edit })),
				])
		})
	}

	function redo() {
		if (!target || !redoStack.length || dirty) return
		const group = redoStack[redoStack.length - 1]
		if (!group?.length) return
		void run(async () => {
			// 重做 = 按原批次整体重放（editor.editLines 一次提交，原子）。
			// 插入重放在后端 undo 输出里已被规范化成「带原 id 的重插」
			// （`lineId` + `#id` 文本后缀走重插合同），行 id 跨撤销/重做
			// 保持稳定；删除/移动重放与正向编辑语义一致。
			const saved = await window.novelive.call('editor.editLines', {
				...target,
				edits: group.map(({ sceneId, edit }) => ({ sceneId, edit })),
			}).promise
			accept(saved)
			if (saved.revision !== target.expectedRevision) {
				setRedoStack((stack) => stack.slice(0, -1))
				undoEditsRef.current.push(group)
				setUndoLines((lines) => [
					...lines,
					group
						.map(
							({ sceneId, edit }) =>
								`${sceneId}:${'lineId' in edit && edit.lineId ? edit.lineId : ''}`,
						)
						.join(','),
				])
				setEditedLineIds((ids) => {
					const nextIds = new Set(ids)
					for (const { edit } of group)
						if ('lineId' in edit && edit.lineId) nextIds.add(edit.lineId)
					return nextIds
				})
				toast(t('已重做'), Redo2)
			}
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
				undoEditsRef.current.push([{ sceneId: scene.sceneId, edit }])
				setRedoStack([])
				setEditedLineIds((ids) => new Set(ids).add(expression.lineId))
			}
		})
	}

	function generateRewrite() {
		if (!target || !scene) return
		void run(async () => {
			const request = ++rewriteRequest.current
			const call = window.novelive.call('editor.rewriteScene', {
				workId: id,
				chapterId: target.chapterId,
				sceneId: scene.sceneId,
				expectedRevision: target.expectedRevision,
				instruction,
				sourceIds: rewriteSourceParagraph
					? [rewriteSourceParagraph.id]
					: scene.sourceIds,
			})
			// 停止/关闭经这个句柄把取消螺纹进后端写入运行（ED-5/IPC-01）。
			rewriteCall.current = call
			try {
				const value = await call.promise
				if (request !== rewriteRequest.current) return
				setProposal(value)
				setSelected(value.hunks.map((hunk) => hunk.id))
			} catch (failure) {
				// 取消是创作者的决定，不是失败：run() 不把它当错误上屏。
				if (commandError.check(failure) && failure.code === 'cancelled') return
				throw failure
			} finally {
				if (rewriteCall.current === call) rewriteCall.current = null
			}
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
			// 应用消耗了对应的后端待处理行：横幅立即消失，不能等下次进出章节。
			reloadPending?.()
		})
	}

	// Closing the modal mid-run is an explicit cancel (ED-5): the AbortSignal
	// reaches the writer kernel, the journal records the run as cancelled and
	// no pending result is created. A finished proposal on screen survives in
	// the pending store — closing never discards paid output.
	const closeRewrite = () => {
		rewriteCall.current?.cancel()
		rewriteCall.current = null
		rewriteRequest.current += 1
		setRewriteOpen(false)
		// 屏上有结果时关闭不是丢弃：提案已落在待处理库，横幅现在就该出现——
		// 「结果被保留」必须当场可见（IPC-02），而不是等下次进出章节。
		if (proposal) reloadPending?.()
		setProposal(undefined)
		setRewriteSourceParagraph(undefined)
	}

	/**
	 * ED-7 对比视图的处理：「采用我的版本」用最新 revision 重放同一批
	 * 编辑（目标行若仍冲突会再次 stale，回到对比视图——不会困住）；
	 * 「载入最新版本」接受服务器文本，草稿复制到剪贴板保留。
	 */
	function resolveCompare(compare: EditorCompare, choice: 'mine' | 'latest') {
		setCompare(undefined)
		if (choice === 'latest') {
			void navigator.clipboard?.writeText(compare.draft).catch(() => {})
			accept(compare.chapter)
			setUndoLines(compare.undoLines)
			toast(t('已载入最新版本，你的草稿已复制到剪贴板'), Check)
			return
		}
		// 采用我的版本：编辑目标行已经冲突，直接整段替换不可行——
		// 诚实的做法是把草稿重新写回 draft 并以最新 revision 重放 diff；
		// 仍然冲突的行由后端再次拒绝，用户回到对比视图，永不丢稿。
		if (!target || !scene) return
		void run(async () => {
			const latestScene = compare.chapter.scenes[sceneIndex]
			if (!latestScene) return
			// excludeMoves：外部写入者对行顺序的调整在对比视图里不可见
			// （相同行两两配对），静默回退别人的排序不公平——重排类移动
			// 不发出，创作者自己刚做的移动（在最新版本视角里也是乱序的
			// 除外）照常落盘。
			const { edits, blocked } = diffSceneEdits(
				latestScene.nvs,
				compare.draft,
				{ excludeMoves: true },
			)
			if (blocked) {
				setError({
					text: t(
						'你的修改和最新版本冲突太复杂，无法自动合并；草稿已保留，请手动对照。',
					),
				})
				setDraft(compare.draft)
				return
			}
			if (!edits.length) {
				// 草稿与最新版本实质相同（差异只剩被排除的重排/空行）：
				// 直接接受最新版本，不写任何东西。
				accept(compare.chapter)
				setUndoLines(compare.undoLines)
				toast(t('已保存'), Check)
				return
			}
			const applied = await window.novelive.call('editor.editLines', {
				workId: id,
				chapterId: target.chapterId,
				editorId: target.editorId,
				expectedRevision: compare.chapter.revision,
				edits: edits.map((edit) => ({ sceneId: latestScene.sceneId, edit })),
			}).promise
			accept(applied)
			// 这次落盘本身也进了后端 undo 栈——必须拉取最新 undoLines，
			// 否则这次「采用我的版本」在 UI 里不可撤销（直到下次刷新）。
			const fresh = await window.novelive.call('editor.snapshot', {
				workId: id,
				chapterId: target.chapterId,
				editorId: target.editorId,
			}).promise
			setUndoLines(fresh.undoLines)
			toast(t('已保存'), Check)
		})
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
		resolveCompare,
	}
}
