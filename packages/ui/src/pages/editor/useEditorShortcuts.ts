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
}: EditorShortcutsParams) {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const modalOpen = rewriteOpen || historyOpen || rulesOpen || sourceAskOpen
			if (
				preview > 0 &&
				e.key === 'Escape' &&
				!modalOpen &&
				!document.querySelector('[role="dialog"]')
			) {
				e.preventDefault()
				stopPreview()
				return
			}
			const target = e.target as HTMLElement
			if (
				target.tagName === 'INPUT' ||
				target.tagName === 'TEXTAREA' ||
				target.tagName === 'SELECT' ||
				target.isContentEditable
			)
				return
			const mod = e.metaKey || e.ctrlKey
			if (mod && e.key.toLowerCase() === 'z') {
				e.preventDefault()
				if (e.shiftKey) redo()
				else undo()
				return
			}
			if (mod && e.key.toLowerCase() === 'y' && !e.shiftKey) {
				e.preventDefault()
				redo()
				return
			}
			if (
				!advancedMode &&
				!modalOpen &&
				!busy &&
				sentences.length > 0 &&
				!document.querySelector('[role="menu"], [role="dialog"]')
			) {
				if (e.key === 'ArrowUp') {
					e.preventDefault()
					const idx = sentences.findIndex((s) => s.lineNumber === line)
					if (idx > 0) {
						const prev = sentences[idx - 1]
						if (prev) selectSentenceLine(prev.lineNumber)
					}
				} else if (e.key === 'ArrowDown') {
					e.preventDefault()
					const idx = sentences.findIndex((s) => s.lineNumber === line)
					if (idx >= 0 && idx < sentences.length - 1) {
						const next = sentences[idx + 1]
						if (next) selectSentenceLine(next.lineNumber)
					}
				}
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	})
}
