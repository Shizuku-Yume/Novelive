import { describe, expect, it } from 'vitest'
import type { SentenceLine } from '../../packages/ui/src/pages/editor/sentence-lines'
import { editorShortcut } from '../../packages/ui/src/pages/editor/useEditorShortcuts'

const sentence = (lineNumber: number): SentenceLine => ({
	lineNumber,
	lineId: `a00${lineNumber}`,
	kind: 'narration',
	speaker: undefined,
	displayAs: undefined,
	text: `第${lineNumber}句`,
	click: true,
	indent: '',
	prefix: ': ',
	tail: '',
	raw: `: 第${lineNumber}句`,
})

const event = (
	overrides: Partial<Parameters<typeof editorShortcut>[0]>,
): Parameters<typeof editorShortcut>[0] => ({
	key: 's',
	mod: true,
	shift: false,
	inTextInput: false,
	overlayOpen: false,
	previewing: false,
	modalOpen: false,
	advancedMode: false,
	busy: false,
	sentences: [sentence(1), sentence(2), sentence(3)],
	line: 2,
	...overrides,
})

describe('editorShortcut (editor.)', () => {
	it('Ctrl+S saves even inside a textarea (ED-12/13)', () => {
		expect(editorShortcut(event({ inTextInput: true }))).toEqual({
			type: 'save',
		})
		expect(editorShortcut(event({ key: 'S' }))).toEqual({ type: 'save' })
		expect(editorShortcut(event({ inTextInput: false }))).toEqual({
			type: 'save',
		})
	})

	it('Ctrl+S does not save while a modal is open or busy', () => {
		expect(editorShortcut(event({ modalOpen: true }))).toBeUndefined()
		expect(editorShortcut(event({ busy: true }))).toBeUndefined()
	})

	it('plain s without modifier never saves', () => {
		expect(editorShortcut(event({ mod: false }))).toBeUndefined()
	})

	it('Ctrl+Z undoes outside text inputs, never inside', () => {
		expect(editorShortcut(event({ key: 'z' }))).toEqual({ type: 'undo' })
		expect(editorShortcut(event({ key: 'z', shift: true }))).toEqual({
			type: 'redo',
		})
		expect(
			editorShortcut(event({ key: 'z', inTextInput: true })),
		).toBeUndefined()
		expect(editorShortcut(event({ key: 'y' }))).toEqual({ type: 'redo' })
	})

	it('Ctrl+Z/Y do not undo or redo while busy or production-locked (ED-2)', () => {
		// 制作中锁定与写入在途都经 busy 传入快捷键：键盘是最后一条写路径，
		// 撤销/重做在制作期间必须沉默，否则绕过只读守卫。
		expect(editorShortcut(event({ key: 'z', busy: true }))).toBeUndefined()
		expect(
			editorShortcut(event({ key: 'z', shift: true, busy: true })),
		).toBeUndefined()
		expect(editorShortcut(event({ key: 'y', busy: true }))).toBeUndefined()
	})

	it('arrow keys move the active sentence in list mode only', () => {
		expect(editorShortcut(event({ key: 'ArrowUp', mod: false }))).toEqual({
			type: 'selectLine',
			lineNumber: 1,
		})
		expect(editorShortcut(event({ key: 'ArrowDown', mod: false }))).toEqual({
			type: 'selectLine',
			lineNumber: 3,
		})
		// 高级模式（自由文本编辑）里方向键属于光标。
		expect(
			editorShortcut(event({ key: 'ArrowUp', mod: false, advancedMode: true })),
		).toBeUndefined()
		// 第一行再向上没有目标。
		expect(
			editorShortcut(event({ key: 'ArrowUp', mod: false, line: 1 })),
		).toBeUndefined()
	})

	it('Escape stops the preview only without overlays', () => {
		expect(
			editorShortcut(event({ key: 'Escape', mod: false, previewing: true })),
		).toEqual({ type: 'stopPreview' })
		expect(
			editorShortcut(
				event({ key: 'Escape', mod: false, previewing: true, modalOpen: true }),
			),
		).toBeUndefined()
		expect(
			editorShortcut(event({ key: 'Escape', mod: false, previewing: false })),
		).toBeUndefined()
	})
})
