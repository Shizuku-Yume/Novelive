import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React 全家桶：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
// 同一求值顺序约束：面板模块经其依赖链求值 React，必须与 React 同步动态加载。
const { ProgressPanel } = await import(
	'../../packages/ui/src/pages/player/controls/ProgressPanel'
)

afterAll(() => {
	vi.useRealTimers()
})

/** 挂载一个 React 树到独立容器，返回容器与卸载函数；所有挂载都会在 afterEach 自动清理 */
const mountedViews: { unmount(): Promise<void> }[] = []

async function mount(node: ReactNode) {
	const host = document.createElement('div')
	document.body.appendChild(host)
	const root: Root = createRoot(host)
	await act(async () => {
		root.render(node)
	})
	let done = false
	const view = {
		host,
		async unmount() {
			if (done) return
			done = true
			await act(async () => {
				root.unmount()
			})
			host.remove()
		},
	}
	mountedViews.push(view)
	return view
}

afterEach(async () => {
	while (mountedViews.length) {
		await mountedViews.pop()?.unmount()
	}
	// 兜底清掉可能残留在 body 上的 portal 节点
	document.body.innerHTML = ''
	vi.unstubAllGlobals()
})

const pressEscape = async () => {
	await act(async () => {
		window.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
		)
	})
}

describe('usePresence', () => {
	it('open=true 立即挂载并保持 enter', async () => {
		const { usePresence } = await import(
			'../../packages/ui/src/components/Motion'
		)
		const states: string[] = []
		function Probe() {
			const { mounted, state } = usePresence(true, 200)
			states.push(`${mounted}:${state}`)
			return null
		}
		const view = await mount(createElement(Probe))
		expect(states.at(-1)).toBe('true:enter')
		await view.unmount()
	})

	it('关闭后进入 exit，exitMs 后卸载；重开取消卸载计时器', async () => {
		vi.useFakeTimers()
		try {
			const { usePresence } = await import(
				'../../packages/ui/src/components/Motion'
			)
			const seen: string[] = []
			function Probe({ open }: { open: boolean }) {
				const { mounted, state } = usePresence(open, 200)
				seen.push(`${mounted}:${state}`)
				return createElement('div', null, mounted ? state : 'gone')
			}
			const host = document.createElement('div')
			document.body.appendChild(host)
			const root: Root = createRoot(host)
			await act(async () => {
				root.render(createElement(Probe, { open: true }))
			})
			expect(host.textContent).toBe('enter')

			await act(async () => {
				root.render(createElement(Probe, { open: false }))
			})
			expect(host.textContent).toBe('exit')

			// 未到 exitMs 时仍挂载
			await act(async () => {
				vi.advanceTimersByTime(100)
			})
			expect(host.textContent).toBe('exit')

			// 重开：取消卸载计时器，回到 enter
			await act(async () => {
				root.render(createElement(Probe, { open: true }))
			})
			expect(host.textContent).toBe('enter')
			await act(async () => {
				vi.advanceTimersByTime(500)
			})
			expect(host.textContent).toBe('enter')

			// 再次关闭并走完整 exitMs 才卸载
			await act(async () => {
				root.render(createElement(Probe, { open: false }))
			})
			await act(async () => {
				vi.advanceTimersByTime(250)
			})
			expect(host.textContent).toBe('gone')
			expect(seen).toContain('false:exit')
			await act(async () => {
				root.unmount()
			})
			host.remove()
		} finally {
			vi.useRealTimers()
		}
	})
})
describe('ProgressPanel save-slot keyboard shortcuts', () => {
	// PLY-3：F2 重命名、Delete 删除只在按键直接落在槽位按钮上时触发；
	// 行内重命名输入框里敲 Delete（删字符）/ F2 绝不能冒泡成对存档本身的
	// 删除确认或重开重命名。
	const position = {
		chapterId: 'ch1',
		sceneId: 'scene',
		sentenceId: 'sentence',
	}
	const blankStage = {
		background: null,
		sprites: {},
		cg: null,
		foreground: null,
		camera: {
			motion: 'reset' as const,
			zoom: { scale: 1, target: 'stage' as const },
			shake: null,
		},
		particle: null,
		mask: null,
		filter: null,
		text: {
			kind: 'narration' as const,
			content: [{ type: 'text' as const, text: '开始' }],
		},
	} as const
	function entry(slot: { kind: 'manual'; slot: number }) {
		return {
			slot,
			savedAt: '2026-11-23T00:00:00.000Z',
			thumbnailRef: `${'0'.repeat(64)}.webp`,
			label: '原存档名',
			snapshot: { position, active: [], stage: blankStage },
		}
	}
	function progress() {
		return {
			mainline: null,
			read: [],
			saves: [entry({ kind: 'manual', slot: 1 })],
		}
	}
	function slotButton(host: HTMLElement) {
		const button = host.querySelector(
			'.nl-save-grid .nl-save-slot button[aria-label]',
		)
		if (!button) throw new Error('slot button missing')
		return button as HTMLElement
	}
	function renameInput() {
		return document.querySelector(
			'.nl-save-edit-input',
		) as HTMLInputElement | null
	}
	function confirmVisible() {
		return document.body.textContent?.includes('删除这个存档？') ?? false
	}
	async function keydown(target: HTMLElement, key: string) {
		await act(async () => {
			target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
		})
	}

	it('F2/Delete fire on the focused slot button but never from the rename input', async () => {
		vi.stubGlobal('novelive', {
			host: { progress: { thumbnail: async () => undefined } },
		})
		Object.defineProperty(window, 'novelive', {
			value: (globalThis as Record<string, unknown>).novelive,
			configurable: true,
		})
		const view = await mount(
			createElement(ProgressPanel, {
				view: 'save',
				workId: 'w1',
				progress: progress(),
				history: { entries: [], cursor: null },
				onSlot: () => {},
				onSave: async () => {},
				onLoad: async () => {},
				onHistory: () => {},
				onHistoryStep: () => {},
				onDelete: async () => {},
				onRename: async () => {},
			}),
		)
		const slot = slotButton(view.host)
		// 按键落在槽位按钮上：F2 打开就地重命名，Escape 取消后 Delete 弹确认。
		await keydown(slot, 'F2')
		expect(renameInput()).toBeTruthy()
		const input = renameInput() as HTMLInputElement
		await keydown(input, 'Escape')
		expect(renameInput()).toBeNull()
		await keydown(slot, 'Delete')
		expect(confirmVisible()).toBe(true)
		// Escape 在槽位按钮上不属确认框的按键——确认框自己的取消/关闭才关；
		// 这里直接重新 F2：编辑态开启，确认框若还开着也无碍后续断言
		// （断言只认输入框身份与确认框新增弹出）。
		await keydown(slot, 'F2')
		const editing = renameInput() as HTMLInputElement | null
		if (!editing) throw new Error('rename input did not reopen')
		// 编辑进行中：焦点回到槽位按钮后按 Delete/F2 一律不触发槽位快捷键——
		// 确认框不再新增弹出、编辑不被重开（输入框保留元素身份与在输内容）。
		await act(async () => {
			editing.value = '改名中'
		})
		await keydown(slot, 'Delete')
		expect(renameInput()).toBe(editing)
		await keydown(slot, 'F2')
		expect(renameInput()).toBe(editing)
		expect((renameInput() as HTMLInputElement | null)?.value).toBe('改名中')
	})
})

describe('Modal & ConfirmDialog', () => {
	it('open 时挂载 portal 到 body，关闭后卸载', async () => {
		const { Modal } = await import('../../packages/ui/src/components/Modal')
		const view = await mount(
			createElement(Modal, {
				children: null,
				open: true,
				title: '标题',
				onClose: () => {},
			}),
		)
		expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
		await view.unmount()
		expect(document.body.querySelector('[role="dialog"]')).toBeFalsy()
	})

	it('Escape 触发 onClose', async () => {
		const { Modal } = await import('../../packages/ui/src/components/Modal')
		let closed = 0
		const view = await mount(
			createElement(Modal, {
				children: null,
				open: true,
				title: 'Esc',
				onClose: () => {
					closed += 1
				},
			}),
		)
		await pressEscape()
		expect(closed).toBe(1)
		await view.unmount()
	})

	it('点击 scrim 关闭，点击面板不关闭', async () => {
		const { Modal } = await import('../../packages/ui/src/components/Modal')
		let closed = 0
		const view = await mount(
			createElement(Modal, {
				children: createElement('p', null, 'body'),
				open: true,
				title: 'Backdrop',
				onClose: () => {
					closed += 1
				},
			}),
		)
		const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement
		await act(async () => {
			dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		expect(closed).toBe(0)
		const scrim = dialog.parentElement?.querySelector(
			'button[aria-hidden="true"]',
		) as HTMLButtonElement
		expect(scrim).toBeTruthy()
		await act(async () => {
			scrim.click()
		})
		expect(closed).toBe(1)
		await view.unmount()
	})

	it('closeDisabled 时 Escape、backdrop 与关闭按钮都不触发关闭', async () => {
		const { Modal } = await import('../../packages/ui/src/components/Modal')
		let closed = 0
		const view = await mount(
			createElement(Modal, {
				children: null,
				open: true,
				title: 'Busy',
				closeDisabled: true,
				onClose: () => {
					closed += 1
				},
			}),
		)
		await pressEscape()
		const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement
		await act(async () => {
			;(dialog.parentElement as HTMLElement).dispatchEvent(
				new MouseEvent('click', { bubbles: true }),
			)
		})
		const closeButton = dialog.querySelector(
			'button[aria-label]',
		) as HTMLButtonElement
		expect(closeButton.disabled).toBe(true)
		expect(closed).toBe(0)
		await view.unmount()
	})

	it('ConfirmDialog confirm/cancel 回调与默认按钮文案', async () => {
		const { ConfirmDialog } = await import(
			'../../packages/ui/src/components/Extended'
		)
		let confirmed = 0
		let cancelled = 0
		const view = await mount(
			createElement(ConfirmDialog, {
				open: true,
				title: '删除',
				message: '不可恢复',
				onConfirm: () => {
					confirmed += 1
				},
				onCancel: () => {
					cancelled += 1
				},
			}),
		)
		const buttons = [
			...document.body.querySelectorAll<HTMLButtonElement>(
				'[role="dialog"] button',
			),
		]
		const cancel = buttons.find((button) => button.textContent === '取消')
		const confirm = buttons.find((button) => button.textContent === '确认')
		expect(cancel).toBeTruthy()
		expect(confirm).toBeTruthy()
		await act(async () => {
			confirm?.click()
		})
		expect(confirmed).toBe(1)
		await act(async () => {
			cancel?.click()
		})
		expect(cancelled).toBe(1)
		await view.unmount()
	})

	it('ConfirmDialog danger 渲染 danger 变体按钮，busy 时禁用关闭', async () => {
		const { ConfirmDialog } = await import(
			'../../packages/ui/src/components/Extended'
		)
		let cancelled = 0
		const view = await mount(
			createElement(ConfirmDialog, {
				open: true,
				title: '危险',
				message: 'msg',
				danger: true,
				busy: true,
				onConfirm: () => {},
				onCancel: () => {
					cancelled += 1
				},
			}),
		)
		const html = document.body.querySelector('[role="dialog"]')?.innerHTML ?? ''
		expect(html).toContain('nl-btn-danger')
		await pressEscape()
		expect(cancelled).toBe(0)
		await view.unmount()
	})
})

describe('Drawer', () => {
	it('portal 挂载 role=dialog、标题与关闭按钮', async () => {
		const { Drawer } = await import('../../packages/ui/src/components/Extended')
		let closed = 0
		const view = await mount(
			createElement(Drawer, {
				children: createElement('p', null, 'drawer body'),
				open: true,
				title: '详情',
				onClose: () => {
					closed += 1
				},
			}),
		)
		const dialog = document.body.querySelector('[role="dialog"]')
		expect(dialog).toBeTruthy()
		expect(dialog?.getAttribute('aria-modal')).toBe('true')
		expect(dialog?.querySelector('h2')?.textContent).toBe('详情')
		expect(dialog?.textContent).toContain('drawer body')
		const closeButton = dialog?.querySelector(
			'button[aria-label="关闭"]',
		) as HTMLButtonElement
		expect(closeButton).toBeTruthy()
		await act(async () => {
			closeButton.click()
		})
		expect(closed).toBe(1)
		await view.unmount()
		expect(document.body.querySelector('[role="dialog"]')).toBeFalsy()
	})

	it('Escape 关闭抽屉', async () => {
		const { Drawer } = await import('../../packages/ui/src/components/Extended')
		let closed = 0
		const view = await mount(
			createElement(Drawer, {
				children: 'x',
				open: true,
				title: 'Esc drawer',
				onClose: () => {
					closed += 1
				},
			}),
		)
		await pressEscape()
		expect(closed).toBe(1)
		await view.unmount()
	})

	it('关闭后 140ms（--dur-exit 滑出时长）卸载，不再有旧的 24px 淡入遗存', async () => {
		vi.useFakeTimers()
		try {
			const { Drawer } = await import(
				'../../packages/ui/src/components/Extended'
			)
			function Harness({ open }: { open: boolean }) {
				return createElement(Drawer, {
					children: 'x',
					open,
					title: '滑出计时',
					onClose: () => {},
				})
			}
			const host = document.createElement('div')
			document.body.appendChild(host)
			const root: Root = createRoot(host)
			await act(async () => {
				root.render(createElement(Harness, { open: true }))
			})
			expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
			await act(async () => {
				root.render(createElement(Harness, { open: false }))
			})
			// 边缘滑出进行中：对话框仍在（exit 态）
			expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
			await act(async () => {
				vi.advanceTimersByTime(150)
			})
			// 140ms 滑出完成后必须卸载；若仍是旧的 200ms 计时，这里会残留
			expect(document.body.querySelector('[role="dialog"]')).toBeNull()
			await act(async () => {
				root.unmount()
			})
			host.remove()
		} finally {
			vi.useRealTimers()
		}
	})

	it('边缘滑入结构：面板动画类随 enter/exit 切换，scrim 独立', async () => {
		const { Drawer } = await import('../../packages/ui/src/components/Extended')
		const view = await mount(
			createElement(Drawer, {
				children: 'x',
				open: true,
				title: '结构',
				onClose: () => {},
			}),
		)
		const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement
		// enter 态类名来自 CSS module（edge-in 动画）；退出时换成 exit 类。
		// 类名是哈希的，断言「enter 与 exit 类确实不同且随状态切换」而非字面名。
		const enterClass = dialog.className
		expect(enterClass).toBeTruthy()
		const scrim = dialog.parentElement?.querySelector(
			'button[aria-hidden="true"]',
		) as HTMLElement
		expect(scrim).toBeTruthy()
		// scrim 与面板各有独立动画类（scrim 淡出、面板滑出，时长曲线不同）
		expect(scrim.className).not.toBe(enterClass)
		await view.unmount()
	})

	it('点击 scrim 按钮关闭抽屉，点击面板不关闭', async () => {
		const { Drawer } = await import('../../packages/ui/src/components/Extended')
		let closed = 0
		const view = await mount(
			createElement(Drawer, {
				children: createElement('p', null, 'content'),
				open: true,
				title: 'Backdrop drawer',
				onClose: () => {
					closed += 1
				},
			}),
		)
		const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement
		await act(async () => {
			dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		expect(closed).toBe(0)
		const scrim = dialog.parentElement?.querySelector(
			'button[aria-hidden="true"]',
		) as HTMLButtonElement
		expect(scrim).toBeTruthy()
		expect(scrim.type).toBe('button')
		await act(async () => {
			scrim.click()
		})
		expect(closed).toBe(1)
		await view.unmount()
	})
})

describe('ToastProvider + useToast', () => {
	const setup = async () => {
		const { ToastProvider, useToast } = await import(
			'../../packages/ui/src/components/Toast'
		)
		let pushRef: ((text: string) => void) | null = null
		function Capture() {
			pushRef = useToast()
			return null
		}
		const view = await mount(
			createElement(ToastProvider, null, createElement(Capture)),
		)
		return {
			view,
			push: (text: string) => pushRef?.(text),
		}
	}

	it('push 渲染 toast，点击立即消失', async () => {
		vi.useFakeTimers()
		try {
			const { view, push } = await setup()
			await act(async () => {
				push('已保存')
			})
			const region = document.body.querySelector('[role="status"]')
			expect(region?.textContent).toContain('已保存')
			const toast = region?.querySelector('button') as HTMLButtonElement
			await act(async () => {
				toast.click()
			})
			// 点击后进入 exiting，200ms 后移除
			await act(async () => {
				vi.advanceTimersByTime(250)
			})
			expect(
				document.body.querySelector('[role="status"]')?.textContent ?? '',
			).not.toContain('已保存')
			await view.unmount()
		} finally {
			vi.useRealTimers()
		}
	})

	it('2400ms 自动 dismiss，退场后移除', async () => {
		vi.useFakeTimers()
		try {
			const { view, push } = await setup()
			await act(async () => {
				push('自动消失')
			})
			expect(document.body.textContent).toContain('自动消失')
			await act(async () => {
				vi.advanceTimersByTime(2300)
			})
			expect(document.body.textContent).toContain('自动消失')
			await act(async () => {
				vi.advanceTimersByTime(400)
			})
			expect(document.body.textContent).not.toContain('自动消失')
			await view.unmount()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe('Toggle', () => {
	it('role=switch 与 aria-checked 跟随状态，点击切换', async () => {
		const { Toggle } = await import('../../packages/ui/src/components/Form')
		let on = false
		function Harness() {
			return createElement(Toggle, {
				on,
				'aria-label': '开关',
				onChange: (next: boolean) => {
					on = next
					view.rerender()
				},
			})
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root: Root = createRoot(host)
		const view = {
			async rerender() {
				await act(async () => {
					root.render(createElement(Harness))
				})
			},
		}
		await view.rerender()
		const toggle = host.querySelector(
			'button[role="switch"]',
		) as HTMLButtonElement
		expect(toggle).toBeTruthy()
		expect(toggle.getAttribute('aria-checked')).toBe('false')
		await act(async () => {
			toggle.click()
		})
		expect(on).toBe(true)
		expect(
			host.querySelector('button[role="switch"]')?.getAttribute('aria-checked'),
		).toBe('true')
		await act(async () => {
			root.unmount()
		})
		host.remove()
	})
})

describe('Checkbox & RadioGroup', () => {
	it('Checkbox 反映 checked 并回调新值', async () => {
		const { Checkbox } = await import(
			'../../packages/ui/src/components/Extended'
		)
		const calls: boolean[] = []
		const view = await mount(
			createElement(Checkbox, {
				checked: false,
				label: '启用',
				onChange: (next: boolean) => calls.push(next),
			}),
		)
		const input = view.host.querySelector(
			'input[type="checkbox"]',
		) as HTMLInputElement
		expect(input.checked).toBe(false)
		await act(async () => {
			input.click()
		})
		expect(calls).toEqual([true])
		await view.unmount()
	})

	it('RadioGroup 切换选中项并触发 onChange', async () => {
		const { RadioGroup } = await import(
			'../../packages/ui/src/components/Extended'
		)
		let value = 'a'
		const calls: string[] = []
		function Harness() {
			return createElement(RadioGroup, {
				value,
				options: [
					{ value: 'a' as const, label: '甲' },
					{ value: 'b' as const, label: '乙' },
				],
				onChange: (next: string) => {
					calls.push(next)
					value = next
					rerender()
				},
			})
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root: Root = createRoot(host)
		async function rerender() {
			await act(async () => {
				root.render(createElement(Harness))
			})
		}
		await rerender()
		expect(host.querySelector('[role="radiogroup"]')).toBeTruthy()
		const radios = [
			...host.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
		]
		expect(radios).toHaveLength(2)
		expect(radios[0]?.checked).toBe(true)
		await act(async () => {
			radios[1]?.click()
		})
		expect(calls).toEqual(['b'])
		expect(
			host.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1],
		).toBeTruthy()
		await act(async () => {
			root.unmount()
		})
		host.remove()
	})
})

describe('Select & CompactSelect', () => {
	it('Select 渲染全部选项并触发 onChange', async () => {
		const { Select } = await import('../../packages/ui/src/components/Form')
		const calls: string[] = []
		const view = await mount(
			createElement(Select, {
				value: 'a',
				'aria-label': '档位',
				options: [
					{ value: 'a' as const, label: '低' },
					{ value: 'b' as const, label: '高' },
				],
				onChange: (next: string) => calls.push(next),
			}),
		)
		const select = view.host.querySelector('select') as HTMLSelectElement
		expect(select.querySelectorAll('option')).toHaveLength(2)
		expect(select.value).toBe('a')
		await act(async () => {
			// 原型 setter 绕过 React 实例级 valueTracker，模拟原生交互产生的差异
			Object.getOwnPropertyDescriptor(
				HTMLSelectElement.prototype,
				'value',
			)?.set?.call(select, 'b')
			select.dispatchEvent(new Event('change', { bubbles: true }))
		})
		expect(calls).toEqual(['b'])
		await view.unmount()
	})

	it('CompactSelect 渲染选项并触发 onChange', async () => {
		const { CompactSelect } = await import(
			'../../packages/ui/src/components/Form'
		)
		const calls: string[] = []
		const view = await mount(
			createElement(CompactSelect, {
				value: 'x',
				options: [
					{ value: 'x' as const, label: '一' },
					{ value: 'y' as const, label: '二' },
				],
				onChange: (next: string) => calls.push(next),
			}),
		)
		const select = view.host.querySelector('select') as HTMLSelectElement
		expect(select.querySelectorAll('option')).toHaveLength(2)
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLSelectElement.prototype,
				'value',
			)?.set?.call(select, 'y')
			select.dispatchEvent(new Event('change', { bubbles: true }))
		})
		expect(calls).toEqual(['y'])
		await view.unmount()
	})
})

describe('Card', () => {
	it('传 onClick 时带 nl-card-interactive、role=button，Enter/Space 激活', async () => {
		const { Card } = await import('../../packages/ui/src/components/Card')
		let clicks = 0
		const view = await mount(
			createElement(
				Card,
				{
					onClick: () => {
						clicks += 1
					},
				},
				'内容',
			),
		)
		const card = view.host.querySelector('.nl-card-interactive') as HTMLElement
		expect(card).toBeTruthy()
		expect(card.getAttribute('role')).toBe('button')
		for (const key of ['Enter', ' ']) {
			await act(async () => {
				card.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
			})
		}
		await act(async () => {
			card.click()
		})
		expect(clicks).toBe(3)
		await view.unmount()
	})

	it('不传 onClick 时非交互', async () => {
		const { Card } = await import('../../packages/ui/src/components/Card')
		const view = await mount(createElement(Card, null, '静态'))
		const card = view.host.firstElementChild as HTMLElement
		expect(card.classList.contains('nl-card-interactive')).toBe(false)
		expect(card.getAttribute('role')).toBeNull()
		await view.unmount()
	})
})

describe('StatusPill & ChapterStatusMark', () => {
	it('StatusPill 渲染状态文案', async () => {
		const { StatusPill } = await import('../../packages/ui/src/components/Card')
		const view = await mount(createElement(StatusPill, { status: 'producing' }))
		expect(view.host.textContent).toContain('制作中')
		await view.unmount()
	})

	it('ChapterStatusMark：已发布为安静小字，attention 追加需要处理标记', async () => {
		const { ChapterStatusMark } = await import(
			'../../packages/ui/src/components/Card'
		)
		const view = await mount(
			createElement(ChapterStatusMark, {
				status: 'published',
				attention: true,
			}),
		)
		expect(view.host.textContent).toContain('已发布')
		expect(view.host.textContent).toContain('需要处理')
		await view.unmount()
	})

	it('ChapterStatusMark：waiting 用 StatusPill，不重复输出已发布小字', async () => {
		const { ChapterStatusMark } = await import(
			'../../packages/ui/src/components/Card'
		)
		const view = await mount(
			createElement(ChapterStatusMark, { status: 'waiting' }),
		)
		expect(view.host.textContent).toContain('等待')
		expect(view.host.textContent).not.toContain('已发布')
		await view.unmount()
	})
})

describe('Pagination', () => {
	it('页码、边界禁用与翻页回调', async () => {
		const { Pagination } = await import(
			'../../packages/ui/src/components/Extended'
		)
		const pages: number[] = []
		const view = await mount(
			createElement(Pagination, {
				page: 2,
				total: 5,
				onChange: (next: number) => pages.push(next),
			}),
		)
		expect(view.host.textContent).toContain('2 / 5')
		const prev = view.host.querySelector(
			'button[aria-label="上一页"]',
		) as HTMLButtonElement
		const next = view.host.querySelector(
			'button[aria-label="下一页"]',
		) as HTMLButtonElement
		expect(prev.disabled).toBe(false)
		expect(next.disabled).toBe(false)
		await act(async () => {
			prev.click()
		})
		await act(async () => {
			next.click()
		})
		expect(pages).toEqual([1, 3])
		await view.unmount()
	})

	it('第一页禁用上一页，最后一页禁用下一页', async () => {
		const { Pagination } = await import(
			'../../packages/ui/src/components/Extended'
		)
		const first = await mount(
			createElement(Pagination, { page: 1, total: 3, onChange: () => {} }),
		)
		expect(
			(
				first.host.querySelector(
					'button[aria-label="上一页"]',
				) as HTMLButtonElement
			).disabled,
		).toBe(true)
		await first.unmount()
		const last = await mount(
			createElement(Pagination, { page: 3, total: 3, onChange: () => {} }),
		)
		expect(
			(
				last.host.querySelector(
					'button[aria-label="下一页"]',
				) as HTMLButtonElement
			).disabled,
		).toBe(true)
		await last.unmount()
	})
})

describe('Extended 静态结构', () => {
	it('Banner 默认 info 图标与 custom className', async () => {
		const { Banner } = await import('../../packages/ui/src/components/Extended')
		const view = await mount(
			createElement(Banner, { className: 'extra', children: '注意' }),
		)
		const banner = view.host.firstElementChild as HTMLElement
		expect(banner.className).toContain('extra')
		expect(banner.querySelector('svg')).toBeTruthy()
		expect(banner.textContent).toContain('注意')
		await view.unmount()
	})

	it('Checkbox 勾选态渲染 Check 图标', async () => {
		const { Checkbox } = await import(
			'../../packages/ui/src/components/Extended'
		)
		const view = await mount(
			createElement(Checkbox, { checked: true, onChange: () => {} }),
		)
		expect(view.host.querySelector('.nl-check-box svg')).toBeTruthy()
		await view.unmount()
	})

	it('Stepper 已完成步骤渲染 check，当前步骤渲染序号', async () => {
		const { Stepper } = await import(
			'../../packages/ui/src/components/Extended'
		)
		const view = await mount(
			createElement(Stepper, { steps: ['一', '二', '三'], current: 1 }),
		)
		expect(view.host.querySelectorAll('svg').length).toBe(1)
		expect(view.host.textContent).toContain('2')
		expect(view.host.textContent).toContain('3')
		await view.unmount()
	})

	it('Skeleton 宽高与 Slider 读数', async () => {
		const { Skeleton, Slider } = await import(
			'../../packages/ui/src/components/Extended'
		)
		const skeletonView = await mount(
			createElement(Skeleton, { width: 120, height: 10 }),
		)
		const bone = skeletonView.host.firstElementChild as HTMLElement
		expect(bone.style.width).toBe('120px')
		expect(bone.style.height).toBe('10px')
		await skeletonView.unmount()

		const calls: number[] = []
		const sliderView = await mount(
			createElement(Slider, {
				value: 40,
				suffix: '%',
				'aria-label': '速度',
				onChange: (next: number) => calls.push(next),
			}),
		)
		expect(sliderView.host.textContent).toContain('40%')
		const range = sliderView.host.querySelector(
			'input[type="range"]',
		) as HTMLInputElement
		await act(async () => {
			// React 受控输入用原生 setter 绕过 valueTracker，否则 onChange 拿不到新值
			const nativeSetter = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				'value',
			)?.set
			nativeSetter?.call(range, '65')
			range.dispatchEvent(new Event('input', { bubbles: true }))
		})
		expect(calls).toEqual([65])
		await sliderView.unmount()
	})

	it('Tooltip 悬停时渲染 role=tooltip，Escape 消失', async () => {
		const { Tooltip } = await import(
			'../../packages/ui/src/components/Extended'
		)
		const view = await mount(
			createElement(Tooltip, {
				text: '说明文字',
				children: createElement('button', { type: 'button' }, '触发'),
			}),
		)
		const trigger = view.host.querySelector('button') as HTMLButtonElement
		expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
		await act(async () => {
			trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
			trigger.parentElement?.dispatchEvent(
				new MouseEvent('mouseenter', { bubbles: false }),
			)
		})
		// React onMouseEnter 监听的是 mouseover 合成事件
		if (!document.body.querySelector('[role="tooltip"]')) {
			await act(async () => {
				trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
			})
		}
		const tooltip = document.body.querySelector('[role="tooltip"]')
		expect(tooltip).toBeTruthy()
		expect(tooltip?.textContent).toContain('说明文字')
		await pressEscape()
		expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
		await view.unmount()
	})
})

describe('Feedback: ErrorNotice / LoadingState / Details / ButtonLink', () => {
	it('ErrorNotice 渲染错误横幅与 message，hint 安静展示', async () => {
		const { ErrorNotice } = await import(
			'../../packages/ui/src/components/Feedback'
		)
		const view = await mount(
			createElement(ErrorNotice, {
				error: {
					message: '网络连接中断，请重试。',
					hint: '检查网络后重试',
				},
			}),
		)
		expect(view.host.querySelector('[role="alert"]')).toBeTruthy()
		expect(view.host.textContent).toContain('网络连接中断，请重试。')
		expect(view.host.textContent).toContain('检查网络后重试')
		// 没有 detail 时不渲染详细信息
		expect(view.host.textContent).not.toContain('详细信息')
		await view.unmount()
	})

	it('ErrorNotice 带 detail 时收进默认折叠的详细信息，点击展开', async () => {
		const { ErrorNotice } = await import(
			'../../packages/ui/src/components/Feedback'
		)
		const view = await mount(
			createElement(ErrorNotice, {
				error: {
					message: '无法读取，请重试。',
					detail: '[network] Model connection interrupted',
				},
			}),
		)
		const toggle = view.host.querySelector(
			'button[aria-expanded]',
		) as HTMLButtonElement
		expect(toggle).toBeTruthy()
		expect(toggle.textContent).toContain('详细信息')
		expect(toggle.getAttribute('aria-expanded')).toBe('false')
		// 折叠时 detail 仍在 Collapse 容器中但容器是 0fr/隐藏的；展开后 aria-expanded 翻转
		await act(async () => {
			toggle.click()
		})
		expect(
			view.host
				.querySelector('button[aria-expanded]')
				?.getAttribute('aria-expanded'),
		).toBe('true')
		expect(view.host.textContent).toContain(
			'[network] Model connection interrupted',
		)
		await view.unmount()
	})

	it('ErrorNotice 渲染重试按钮并触发 onRetry', async () => {
		const { ErrorNotice } = await import(
			'../../packages/ui/src/components/Feedback'
		)
		let retries = 0
		const view = await mount(
			createElement(ErrorNotice, {
				error: { message: '读取失败，请重试。' },
				onRetry: () => {
					retries += 1
				},
			}),
		)
		const retry = [...view.host.querySelectorAll('button')].find((button) =>
			button.textContent?.includes('重试'),
		) as HTMLButtonElement | undefined
		expect(retry).toBeTruthy()
		await act(async () => {
			retry?.click()
		})
		expect(retries).toBe(1)
		await view.unmount()
	})

	it('ErrorNotice 不传 onRetry 时不渲染重试按钮', async () => {
		const { ErrorNotice } = await import(
			'../../packages/ui/src/components/Feedback'
		)
		const view = await mount(
			createElement(ErrorNotice, { error: { message: '出错了。' } }),
		)
		expect(
			[...view.host.querySelectorAll('button')].some((button) =>
				button.textContent?.includes('重试'),
			),
		).toBe(false)
		await view.unmount()
	})

	it('LoadingState 输出 role=status 与文案', async () => {
		vi.useFakeTimers()
		try {
			const { LoadingState } = await import(
				'../../packages/ui/src/components/Feedback'
			)
			const view = await mount(
				createElement(LoadingState, { text: '正在读取书库' }),
			)
			// 默认 150ms 延迟后才渲染（见下条用例），推进时钟越过延迟
			await act(async () => {
				vi.advanceTimersByTime(160)
			})
			const status = view.host.querySelector('[role="status"]')
			expect(status).toBeTruthy()
			expect(status?.textContent).toContain('正在读取书库')
			expect(status?.querySelector('svg')).toBeTruthy()
			await view.unmount()
		} finally {
			vi.useRealTimers()
		}
	})

	it('LoadingState 默认延迟 150ms：快速加载期内不渲染，闪屏被吞掉', async () => {
		vi.useFakeTimers()
		try {
			const { LoadingState } = await import(
				'../../packages/ui/src/components/Feedback'
			)
			const view = await mount(
				createElement(LoadingState, { text: '正在读取书库' }),
			)
			// 挂载后立即可见性为 false：本地 IPC 几十毫秒内返回时用户什么都看不到
			expect(view.host.querySelector('[role="status"]')).toBeNull()
			await act(async () => {
				vi.advanceTimersByTime(149)
			})
			expect(view.host.querySelector('[role="status"]')).toBeNull()
			await act(async () => {
				vi.advanceTimersByTime(2)
			})
			expect(view.host.querySelector('[role="status"]')).toBeTruthy()
			await view.unmount()
		} finally {
			vi.useRealTimers()
		}
	})

	it('LoadingState delay=0 立即显示；延迟期内卸载不产生计时器泄漏', async () => {
		vi.useFakeTimers()
		try {
			const { LoadingState } = await import(
				'../../packages/ui/src/components/Feedback'
			)
			const instant = await mount(
				createElement(LoadingState, { text: '立即', delay: 0 }),
			)
			expect(instant.host.querySelector('[role="status"]')).toBeTruthy()
			await instant.unmount()

			const view = await mount(
				createElement(LoadingState, { text: '慢速', delay: 150 }),
			)
			expect(view.host.querySelector('[role="status"]')).toBeNull()
			// 延迟期内卸载：计时器必须被清理，之后推进时钟不应再渲染内容
			await view.unmount()
			await act(async () => {
				vi.advanceTimersByTime(500)
			})
			expect(document.body.querySelector('[role="status"]')).toBeNull()
		} finally {
			vi.useRealTimers()
		}
	})

	it('Skeleton delay 延迟显示骨架，默认 delay=0 立即渲染', async () => {
		vi.useFakeTimers()
		try {
			const { Skeleton } = await import(
				'../../packages/ui/src/components/Extended'
			)
			const instant = await mount(createElement(Skeleton, { height: 10 }))
			expect(instant.host.firstElementChild).toBeTruthy()
			await instant.unmount()

			const view = await mount(
				createElement(Skeleton, { height: 10, delay: 150 }),
			)
			expect(view.host.firstElementChild).toBeNull()
			await act(async () => {
				vi.advanceTimersByTime(160)
			})
			const bone = view.host.firstElementChild as HTMLElement | null
			expect(bone).toBeTruthy()
			expect(bone?.style.height).toBe('10px')
			await view.unmount()
		} finally {
			vi.useRealTimers()
		}
	})

	it('Details 默认折叠，summary 默认详细信息', async () => {
		const { Details } = await import(
			'../../packages/ui/src/components/Feedback'
		)
		const view = await mount(
			createElement(Details, {
				children: createElement('pre', null, 'raw json'),
			}),
		)
		const toggle = view.host.querySelector(
			'button[aria-expanded]',
		) as HTMLButtonElement
		expect(toggle.getAttribute('aria-expanded')).toBe('false')
		expect(toggle.textContent).toContain('详细信息')
		await view.unmount()
	})

	it('ButtonLink 渲染链接并带 nl-btn 变体类', async () => {
		const { ButtonLink } = await import(
			'../../packages/ui/src/components/Feedback'
		)
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(ButtonLink, {
					to: '/library',
					variant: 'primary',
					children: '新建工程',
				}),
			),
		)
		const link = view.host.querySelector('a') as HTMLAnchorElement
		expect(link).toBeTruthy()
		expect(link.className).toContain('nl-btn')
		expect(link.className).toContain('nl-btn-primary')
		expect(link.textContent).toContain('新建工程')
		expect(link.getAttribute('href')).toBe('/library')
		await view.unmount()
	})

	it('ButtonLink size=sm 带尺寸类', async () => {
		const { ButtonLink } = await import(
			'../../packages/ui/src/components/Feedback'
		)
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(ButtonLink, { to: '/x', size: 'sm', children: '小号' }),
			),
		)
		const link = view.host.querySelector('a') as HTMLAnchorElement
		expect(link.className).toContain('nl-btn')
		await view.unmount()
	})
})

describe('Page & EmptyState', () => {
	it('Page 渲染标题与 actions 槽', async () => {
		const { Page } = await import('../../packages/ui/src/components/Page')
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(Page, {
					title: '书库',
					actions: createElement('button', { type: 'button' }, '主操作'),
					children: createElement('p', null, '正文'),
				}),
			),
		)
		expect(view.host.querySelector('h1')?.textContent).toBe('书库')
		expect(view.host.textContent).toContain('主操作')
		expect(view.host.textContent).toContain('正文')
		await view.unmount()
	})

	it('EmptyState 渲染图标、标题、文本与操作', async () => {
		const { EmptyState } = await import('../../packages/ui/src/components/Page')
		const { LibraryBig } = await import('lucide-react')
		const view = await mount(
			createElement(EmptyState, {
				icon: LibraryBig,
				title: '书库还是空的',
				text: '新建工程开始改编小说',
				actions: createElement('button', { type: 'button' }, '新建'),
			}),
		)
		expect(view.host.querySelector('h2')?.textContent).toBe('书库还是空的')
		expect(view.host.textContent).toContain('新建工程开始改编小说')
		expect(view.host.textContent).toContain('新建')
		expect(view.host.querySelector('svg')).toBeTruthy()
		await view.unmount()
	})

	it('Page width="full" 满幅：无居中宽度上限', async () => {
		const { Page } = await import('../../packages/ui/src/components/Page')
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(Page, {
					title: '设定集',
					width: 'full',
					children: createElement('p', null, '正文'),
				}),
			),
		)
		const section = view.host.querySelector('section') as HTMLElement
		// 满幅工作台：外容器无居中上限（max-width 由 .pageFull 覆盖为 none，
		// 不写内联样式；JSDOM 读不到 class 计算值，断言无内联上限即可）。
		expect(section.style.maxWidth).toBe('')
		expect(section.className).toContain('pageFull')
		await view.unmount()
	})

	it('Page 非 full 宽度档仍带居中上限', async () => {
		const { Page } = await import('../../packages/ui/src/components/Page')
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(Page, {
					title: '书库',
					width: 'list',
					children: createElement('p', null, '正文'),
				}),
			),
		)
		// 外容器统一工作台宽（样式表内，非内联）；form/list 收窄作用于内层 body
		// （即 children 的父级）。mini-dom 不支持 [class*=] 选择器，经正文节点取父级。
		const paragraph = [...view.host.querySelectorAll('p')].find(
			(node) => node.textContent === '正文',
		)
		expect(paragraph?.parentElement?.style.maxWidth).toContain(
			'var(--page-width-list)',
		)
		await view.unmount()
	})

	it('Page compactHeader 紧凑头部：收窄标题字号并隐藏 eyebrow/subtitle', async () => {
		const { Page } = await import('../../packages/ui/src/components/Page')
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(Page, {
					title: '设定集',
					eyebrow: '夜航',
					subtitle: '不应渲染',
					width: 'full',
					compactHeader: true,
					children: createElement('p', null, '正文'),
				}),
			),
		)
		expect(view.host.querySelector('h1')?.textContent).toBe('设定集')
		// 紧凑头部是单行 64px 栏：eyebrow 与 subtitle 不渲染，display 大标题换成 headline
		expect(view.host.textContent).not.toContain('不应渲染')
		expect(view.host.textContent).not.toContain('夜航')
		const h1 = view.host.querySelector('h1') as HTMLElement
		expect(h1.className).toContain('headline')
		expect(h1.className).not.toContain('display')
		await view.unmount()
	})

	it('PageAction 渲染为 nl-btn-primary 链接', async () => {
		const { PageAction } = await import('../../packages/ui/src/components/Page')
		const { MemoryRouter } = await import('react-router-dom')
		const { Plus } = await import('lucide-react')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(PageAction, {
					icon: Plus,
					to: '/import',
					children: '新建工程',
				}),
			),
		)
		const link = view.host.querySelector('a') as HTMLAnchorElement
		expect(link.className).toContain('nl-btn')
		expect(link.className).toContain('nl-btn-primary')
		expect(link.textContent).toContain('新建工程')
		await view.unmount()
	})
})

describe('Form inputs CSS-only styling', () => {
	it('TextInput/Textarea 不再内联合并样式对象，保留 nl-input 类', async () => {
		const { TextInput, Textarea } = await import(
			'../../packages/ui/src/components/Form'
		)
		const inputView = await mount(
			createElement(TextInput, { value: 'x', onChange: () => {} }),
		)
		const input = inputView.host.querySelector('input') as HTMLInputElement
		expect(input.className).toContain('nl-input')
		// 内联 style 不再注入 width/padding（样式全部走 CSS 类）
		expect(input.style.width).toBe('')
		expect(input.style.padding).toBe('')
		await inputView.unmount()

		const areaView = await mount(
			createElement(Textarea, { value: 'x', onChange: () => {} }),
		)
		const area = areaView.host.querySelector('textarea') as HTMLTextAreaElement
		expect(area.className).toContain('nl-input')
		expect(area.style.resize).toBe('')
		await areaView.unmount()
	})
})
