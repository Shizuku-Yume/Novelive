import { ClipboardPaste, Copy, Scissors, TextSelect } from 'lucide-react'
import {
	type CSSProperties,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Button, useToast } from './kit'
import styles from './TextMenu.module.css'

type Command = 'cut' | 'copy' | 'paste' | 'selectAll'

function menuAt(event: MouseEvent) {
	const target = event.target
	if (!(target instanceof HTMLElement)) return
	const field =
		target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
			? target
			: null
	if (field?.matches(':disabled')) return
	if (
		field instanceof HTMLInputElement &&
		!['text', 'search', 'tel', 'url', 'email', 'password', 'number'].includes(
			field.type,
		)
	)
		return

	const editor =
		field ??
		(target.isContentEditable
			? target.closest<HTMLElement>('[contenteditable]')
			: null)
	const selection = document.getSelection()
	const canCopy =
		field?.type !== 'password' && document.queryCommandEnabled('copy')
	let block: Node | undefined
	if (!editor) {
		if (!canCopy || !selection?.rangeCount || selection.isCollapsed) return
		const range = selection.getRangeAt(0)
		// 键盘菜单由 Chromium 按选区定位；鼠标则必须命中选中的字，不能在空白处唤起旧选区。
		if (
			event.button !== -1 &&
			!Array.from(range.getClientRects()).some(
				(rect) =>
					event.clientX >= rect.left &&
					event.clientX <= rect.right &&
					event.clientY >= rect.top &&
					event.clientY <= rect.bottom,
			)
		)
			return
		const node = range.commonAncestorContainer
		block = node instanceof Element ? node : (node.parentElement ?? undefined)
	}
	const writable =
		!field?.readOnly && !editor?.closest('[aria-readonly="true"]')
	const commands: Command[] = editor
		? ['cut', 'copy', 'paste', 'selectAll']
		: ['copy', 'selectAll']
	const enabled = {
		cut: writable && canCopy && document.queryCommandEnabled('cut'),
		copy: canCopy,
		paste: writable && !!navigator.clipboard,
		selectAll: !editor || !!(field ? field.value : editor.textContent),
	}
	return {
		x: event.clientX,
		y: event.clientY,
		editor,
		block,
		commands,
		enabled,
	}
}

export function TextMenu() {
	const { t } = useTranslation()
	const toast = useToast()
	const [menu, setMenu] = useState<ReturnType<typeof menuAt>>()
	const [active, setActive] = useState<Command>()
	const surface = useRef<HTMLDivElement>(null)

	async function run(command: Command) {
		if (!menu) return
		setMenu(undefined)
		if (command === 'selectAll' && menu.block) {
			document.getSelection()?.selectAllChildren(menu.block)
			return
		}

		// 不直接改 value 或 DOM：通过 Chromium 编辑命令保留原生撤销栈和 React 的 input 通知。
		let ok: boolean
		if (command === 'paste') {
			// 仅在用户选择粘贴时读取纯文本，不在右键时探查剪贴板内容。
			let text: string
			try {
				text = await navigator.clipboard.readText()
			} catch (error) {
				if (
					!(error instanceof DOMException && error.name === 'NotAllowedError')
				)
					throw error
				return toast(t('无法读取剪贴板，请检查剪贴板权限。', { ns: 'kit' }))
			}
			if (document.activeElement !== menu.editor) return
			if (!text) return toast(t('剪贴板中没有文字。', { ns: 'kit' }))
			ok = document.execCommand('insertText', false, text)
		} else ok = document.execCommand(command)
		if (!ok) toast(t('无法完成文字操作。', { ns: 'kit' }))
	}

	const keydown = useEffectEvent((event: KeyboardEvent) => {
		if (!menu) return
		const commands = menu.commands.filter((cmd) => menu.enabled[cmd])
		const index = active ? commands.indexOf(active) : -1
		switch (event.key) {
			case 'Escape':
				setMenu(undefined)
				break
			case 'ArrowDown':
				setActive(commands[index + 1] ?? commands[0])
				break
			case 'ArrowUp':
				setActive(index > 0 ? commands[index - 1] : commands.at(-1))
				break
			case 'Home':
				setActive(commands[0])
				break
			case 'End':
				setActive(commands.at(-1))
				break
			case 'Enter':
			case ' ':
				if (active) void run(active)
				break
			default:
				setMenu(undefined)
				return
		}
		event.preventDefault()
		event.stopImmediatePropagation()
	})

	useEffect(() => {
		const close = () => setMenu(undefined)
		const open = (event: MouseEvent) => {
			if (event.defaultPrevented) return
			const next = menuAt(event)
			if (!next) return
			event.preventDefault()
			setActive(
				event.button === -1
					? next.commands.find((cmd) => next.enabled[cmd])
					: undefined,
			)
			setMenu(next)
		}
		const outside = (event: PointerEvent) => {
			if (!surface.current?.contains(event.target as Node)) close()
		}
		// 冒泡阶段让播放器等专用菜单先处理；键盘则先于底层对话框消费 Esc。
		window.addEventListener('contextmenu', open)
		window.addEventListener('keydown', keydown, true)
		window.addEventListener('pointerdown', outside, true)
		window.addEventListener('scroll', close, true)
		window.addEventListener('focusin', close)
		window.addEventListener('blur', close)
		window.addEventListener('resize', close)
		return () => {
			window.removeEventListener('contextmenu', open)
			window.removeEventListener('keydown', keydown, true)
			window.removeEventListener('pointerdown', outside, true)
			window.removeEventListener('scroll', close, true)
			window.removeEventListener('focusin', close)
			window.removeEventListener('blur', close)
			window.removeEventListener('resize', close)
		}
	}, [])

	if (!menu) return null
	const actions = {
		cut: [Scissors, t('剪切', { ns: 'kit' })],
		copy: [Copy, t('复制', { ns: 'kit' })],
		paste: [ClipboardPaste, t('粘贴', { ns: 'kit' })],
		selectAll: [TextSelect, t('全选', { ns: 'kit' })],
	} as const
	return (
		<div
			ref={surface}
			role="menu"
			aria-label={t('文字操作', { ns: 'kit' })}
			className={styles.menu}
			style={
				{
					'--text-menu-x': `${menu.x}px`,
					'--text-menu-y': `${menu.y}px`,
				} as CSSProperties
			}
			onPointerDown={(event) => event.stopPropagation()}
			onMouseDown={(event) => event.preventDefault()}
		>
			{menu.commands.map((command) => {
				const [icon, label] = actions[command]
				return (
					<Button
						key={command}
						icon={icon}
						role="menuitem"
						variant="ghost"
						size="sm"
						tabIndex={-1}
						className={styles.item}
						data-active={active === command}
						disabled={!menu.enabled[command]}
						onPointerMove={() =>
							setActive(menu.enabled[command] ? command : undefined)
						}
						onClick={() => void run(command)}
					>
						{label}
					</Button>
				)
			})}
		</div>
	)
}
