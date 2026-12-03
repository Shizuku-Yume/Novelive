import { useEffect } from 'react'
import type { SentenceLine } from './sentence-lines'

export interface EditorShortcutsParams {
	preview: number
	rewriteOpen: boolean
	historyOpen: boolean
	rulesOpen: boolean
	sourceAskOpen: boolean
	advancedMode: boolean
	busy: boolean
	sentences: SentenceLine[]
	line: number
	stopPreview(): void
	undo(): void
	redo(): void
	selectSentenceLine(lineNumber: number): void
	save(): void
}

// --- Keyboard shortcuts ---
export function useEditorShortcuts({
	preview,
	rewriteOpen,
	historyOpen,
	rulesOpen,
	sourceAskOpen,
	advancedMode,
	busy,
	sentences,
	line,
	stopPreview,
	undo,
	redo,
	selectSentenceLine,
	save,
}: EditorShortcutsParams) {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement
			const action = editorShortcut({
				key: e.key,
				mod: e.metaKey || e.ctrlKey,
				shift: e.shiftKey,
				inTextInput:
					target.tagName === 'INPUT' ||
					target.tagName === 'TEXTAREA' ||
					target.tagName === 'SELECT' ||
					target.isContentEditable,
				overlayOpen: !!document.querySelector('[role="menu"], [role="dialog"]'),
				previewing: preview > 0,
				modalOpen: rewriteOpen || historyOpen || rulesOpen || sourceAskOpen,
				advancedMode,
				busy,
				sentences,
				line,
			})
			if (!action) return
			e.preventDefault()
			if (action.type === 'stopPreview') stopPreview()
			else if (action.type === 'save') save()
			else if (action.type === 'undo') undo()
			else if (action.type === 'redo') redo()
			else selectSentenceLine(action.lineNumber)
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	})
}

export type EditorShortcutAction =
	| { type: 'stopPreview' }
	| { type: 'save' }
	| { type: 'undo' }
	| { type: 'redo' }
	| { type: 'selectLine'; lineNumber: number }

/**
 * 键盘快捷键的纯决策（ED-12）：什么键在什么上下文中触发什么动作。
 * Ctrl/⌘+S 在文本框里也要保存——写完句子手不离键盘；其余编辑键在
 * 文本输入中不拦截（输入优先）。
 */
export function editorShortcut(event: {
	key: string
	mod: boolean
	shift: boolean
	inTextInput: boolean
	overlayOpen: boolean
	previewing: boolean
	modalOpen: boolean
	advancedMode: boolean
	busy: boolean
	sentences: SentenceLine[]
	line: number
}): EditorShortcutAction | undefined {
	if (
		event.previewing &&
		event.key === 'Escape' &&
		!event.modalOpen &&
		!event.overlayOpen
	)
		return { type: 'stopPreview' }
	if (event.mod && event.key.toLowerCase() === 's') {
		if (!event.modalOpen && !event.busy) return { type: 'save' }
		return undefined
	}
	if (event.inTextInput) return undefined
	if (event.mod && event.key.toLowerCase() === 'z') {
		if (event.busy) return undefined
		return event.shift ? { type: 'redo' } : { type: 'undo' }
	}
	if (event.mod && event.key.toLowerCase() === 'y' && !event.shift) {
		if (event.busy) return undefined
		return { type: 'redo' }
	}
	if (
		event.advancedMode ||
		event.modalOpen ||
		event.busy ||
		event.overlayOpen ||
		!event.sentences.length
	)
		return undefined
	const index = event.sentences.findIndex((s) => s.lineNumber === event.line)
	if (event.key === 'ArrowUp' && index > 0) {
		const prev = event.sentences[index - 1]
		return prev
			? { type: 'selectLine', lineNumber: prev.lineNumber }
			: undefined
	}
	if (
		event.key === 'ArrowDown' &&
		index >= 0 &&
		index < event.sentences.length - 1
	) {
		const next = event.sentences[index + 1]
		return next
			? { type: 'selectLine', lineNumber: next.lineNumber }
			: undefined
	}
	return undefined
}
