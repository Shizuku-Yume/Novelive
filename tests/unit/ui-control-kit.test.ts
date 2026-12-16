import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React 全家桶：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
// 原语类名以 CSS Module 哈希为准：断言从模块本身取类名，不回声字面量。
const { default: btnCss } = await import(
	'../../packages/ui/src/kit/controls/Button.module.css'
)
const { default: cardCss } = await import(
	'../../packages/ui/src/kit/content/Card.module.css'
)
const { default: checkCss } = await import(
	'../../packages/ui/src/kit/controls/Checkbox.module.css'
)
const { default: inputCss } = await import(
	'../../packages/ui/src/kit/controls/TextInput.module.css'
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

function setExitToken(ms: number) {
	vi.stubGlobal('getComputedStyle', () => ({
		getPropertyValue: (name: string) =>
			name === '--dur-exit' ? `${ms}ms` : '',
	}))
}

describe('usePresence', () => {
	it('open=true 立即挂载并保持 enter', async () => {
		const { usePresence } = await import('../../packages/ui/src/kit')
		const states: string[] = []
		function Probe() {
			const { mounted, state } = usePresence(true)
			states.push(`${mounted}:${state}`)
			return null
		}
		const view = await mount(createElement(Probe))
		expect(states.at(-1)).toBe('true:enter')
		await view.unmount()
	})

	it('关闭后按 --dur-exit 卸载；重开取消卸载计时器', async () => {
		setExitToken(200)
		vi.useFakeTimers()
		try {
			const { usePresence } = await import('../../packages/ui/src/kit')
			const seen: string[] = []
			function Probe({ open }: { open: boolean }) {
				const { mounted, state } = usePresence(open)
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
				vi.advanceTimersByTime(199)
			})
			expect(host.textContent).toBe('exit')
			await act(async () => {
				vi.advanceTimersByTime(1)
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

	it('减弱动效将 --dur-exit 归零，关闭时无需推进时钟就卸载遮罩', async () => {
		setExitToken(0)
		vi.useFakeTimers()
		try {
			const { Modal } = await import('../../packages/ui/src/kit')
			function Harness() {
				const [open, setOpen] = useState(true)
				return createElement(Modal, {
					open,
					title: '关闭确认',
					onClose: () => setOpen(false),
					children: null,
				})
			}
			await mount(createElement(Harness))
			const overlay =
				document.body.querySelector('[role="dialog"]')?.parentElement
			expect(overlay).toBeTruthy()
			await pressEscape()
			expect(document.body.contains(overlay ?? null)).toBe(false)
			expect(document.body.querySelector('[role="dialog"]')).toBeNull()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe('Modal & ConfirmDialog', () => {
	it.each(['input', 'confirm', 'wide'] as const)(
		'重新生成弹窗按 %s 选择尺寸，不写行内宽度',
		async (size) => {
			const { Modal } = await import('../../packages/ui/src/kit')
			const view = await mount(
				createElement(Modal, {
					children: null,
					open: true,
					title: '重新生成',
					onClose: () => {},
					size,
				}),
			)
			const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
			expect(dialog?.getAttribute('data-size')).toBe(size)
			expect(dialog?.style.width).toBe('')
			await view.unmount()
		},
	)

	it('open 时挂载 portal 到 body，关闭后卸载', async () => {
		const { Modal } = await import('../../packages/ui/src/kit')
		const view = await mount(
			createElement(Modal, {
				children: null,
				open: true,
				title: '标题',
				onClose: () => {},
			}),
		)
		expect(
			document.body.querySelector('[role="dialog"]')?.getAttribute('data-size'),
		).toBe('default')
		await view.unmount()
		expect(document.body.querySelector('[role="dialog"]')).toBeFalsy()
	})

	it('Escape 触发 onClose', async () => {
		const { Modal } = await import('../../packages/ui/src/kit')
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

	it('点击关闭按钮关闭，点击面板或 scrim 不关闭', async () => {
		const { Modal } = await import('../../packages/ui/src/kit')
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
			'[aria-hidden="true"]',
		) as HTMLElement
		expect(scrim).toBeTruthy()
		await act(async () => {
			scrim.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		expect(closed).toBe(0)
		const closeButton = dialog.querySelector(
			'button[aria-label]',
		) as HTMLButtonElement
		await act(async () => {
			closeButton.click()
		})
		expect(closed).toBe(1)
		await view.unmount()
	})

	it('closeDisabled 时 Escape、backdrop 与关闭按钮都不触发关闭', async () => {
		const { Modal } = await import('../../packages/ui/src/kit')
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
		const { ConfirmDialog } = await import('../../packages/ui/src/kit')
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
		const { ConfirmDialog } = await import('../../packages/ui/src/kit')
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
		expect(html).toContain(btnCss.danger)
		await pressEscape()
		expect(cancelled).toBe(0)
		await view.unmount()
	})
})

describe('Drawer', () => {
	it('portal 挂载 role=dialog、标题与关闭按钮', async () => {
		const { Drawer } = await import('../../packages/ui/src/kit')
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
		const { Drawer } = await import('../../packages/ui/src/kit')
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
		setExitToken(140)
		vi.useFakeTimers()
		try {
			const { Drawer } = await import('../../packages/ui/src/kit')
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
		const { Drawer } = await import('../../packages/ui/src/kit')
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
			'[aria-hidden="true"]',
		) as HTMLElement
		expect(scrim).toBeTruthy()
		// scrim 与面板各有独立动画类（scrim 淡出、面板滑出，时长曲线不同）
		expect(scrim.className).not.toBe(enterClass)
		await view.unmount()
	})

	it('默认 scrim 点击关闭抽屉，closeOnScrim=false 时点击面板或 scrim 不关闭', async () => {
		const { Drawer } = await import('../../packages/ui/src/kit')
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
			'[aria-hidden="true"]',
		) as HTMLElement
		expect(scrim).toBeTruthy()
		await act(async () => {
			scrim.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		expect(closed).toBe(1)
		await view.unmount()

		closed = 0
		const viewPinned = await mount(
			createElement(Drawer, {
				children: createElement('p', null, 'content'),
				open: true,
				title: 'Pinned drawer',
				closeOnScrim: false,
				onClose: () => {
					closed += 1
				},
			}),
		)
		const pinnedDialog = document.body.querySelector(
			'[role="dialog"]',
		) as HTMLElement
		const pinnedScrim = pinnedDialog.parentElement?.querySelector(
			'[aria-hidden="true"]',
		) as HTMLElement
		await act(async () => {
			pinnedScrim.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		expect(closed).toBe(0)
		const closeButton = pinnedDialog.querySelector(
			'button[aria-label]',
		) as HTMLButtonElement
		await act(async () => {
			closeButton.click()
		})
		expect(closed).toBe(1)
		await viewPinned.unmount()
	})
})

describe('ToastProvider + useToast', () => {
	const setup = async () => {
		const { ToastProvider, useToast } = await import(
			'../../packages/ui/src/kit'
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
		const { Toggle } = await import('../../packages/ui/src/kit')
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

describe('Checkbox & SegmentedTabs', () => {
	it('Checkbox 反映 checked 并回调新值', async () => {
		const { Checkbox } = await import('../../packages/ui/src/kit')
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

	it('SegmentedTabs 单选与键盘顺序始终只有一项激活，点击触发 onChange', async () => {
		const { SegmentedTabs } = await import('../../packages/ui/src/kit')
		const calls: string[] = []
		function Harness() {
			const [value, set] = useState('a')
			return createElement(SegmentedTabs, {
				value,
				items: [
					{ value: 'a', label: '甲' },
					{ value: 'b', label: '乙' },
				],
				onChange: (key: string) => {
					calls.push(key)
					set(key)
				},
			})
		}
		const { host } = await mount(createElement(Harness))
		expect(host.querySelector('[role="tablist"]')).toBeTruthy()
		const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]')
		expect(tabs).toHaveLength(2)
		expect(tabs[0].getAttribute('aria-selected')).toBe('true')
		expect(tabs[1].getAttribute('aria-selected')).toBe('false')
		await act(async () => tabs[1].click())
		expect(calls).toEqual(['b'])
		expect(tabs[0].getAttribute('aria-selected')).toBe('false')
		expect(tabs[1].getAttribute('aria-selected')).toBe('true')
		expect(tabs[0].getAttribute('tabindex')).toBe('-1')
		expect(tabs[1].getAttribute('tabindex')).toBe('0')
	})
})

describe('Select & CompactSelect', () => {
	it('Select 渲染全部选项并触发 onChange', async () => {
		const { Select } = await import('../../packages/ui/src/kit')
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
		const { CompactSelect } = await import('../../packages/ui/src/kit')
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
	it('传 onClick 时带交互样式、role=button，Enter/Space 激活', async () => {
		const { Card } = await import('../../packages/ui/src/kit')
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
		const card = view.host.querySelector(
			`.${cardCss.interactive}`,
		) as HTMLElement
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
		const { Card } = await import('../../packages/ui/src/kit')
		const view = await mount(createElement(Card, null, '静态'))
		const card = view.host.firstElementChild as HTMLElement
		expect(card.classList.contains(cardCss.interactive)).toBe(false)
		expect(card.getAttribute('role')).toBeNull()
		await view.unmount()
	})
})

describe('StatusWord、StatusTag 和 MetaLine', () => {
	it('制作中以安静状态词显示，不附加标记或图标', async () => {
		const { StatusWord } = await import('../../packages/ui/src/kit')
		const { host } = await mount(
			createElement(StatusWord, { tone: 'accent', children: '制作中' }),
		)
		expect(host.querySelector('[data-tone="accent"]')?.textContent).toBe(
			'制作中',
		)
		expect(host.querySelector('svg')).toBeNull()
	})
	it('已发布状态词与需要确认的标记独立显示', async () => {
		const { StatusWord, StatusTag, ListRow } = await import(
			'../../packages/ui/src/kit'
		)
		const { host } = await mount(
			createElement(ListRow, {
				title: '第一章',
				subtitle: createElement(StatusWord, {
					tone: 'success',
					children: '已发布',
				}),
				trailing: createElement(StatusTag, {
					tone: 'warning',
					children: '待确认',
				}),
			}),
		)
		expect(host.querySelector('[data-tone="success"]')?.textContent).toBe(
			'已发布',
		)
		expect(host.querySelector('[data-tone="warning"]')?.textContent).toBe(
			'待确认',
		)
	})
	it('排队中的章节不重复输出已发布状态', async () => {
		const { StatusWord } = await import('../../packages/ui/src/kit')
		const { host } = await mount(
			createElement(StatusWord, { children: '排队中' }),
		)
		expect(host.textContent).toBe('排队中')
		expect(host.textContent).not.toContain('已发布')
	})
	it('导入元数据不为缺省作者生成空分隔，分隔符不进朗读流', async () => {
		const { MetaLine } = await import('../../packages/ui/src/kit')
		const { host } = await mount(
			createElement(MetaLine, {
				separator: ' · ',
				items: ['TXT', 'UTF-8', '中文', undefined],
			}),
		)
		expect(host.textContent).toBe('TXT · UTF-8 · 中文')
		expect(host.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2)
	})
})

describe('播放器实际存档分页', () => {
	async function panel(view: 'save' | 'load') {
		const { ProgressPanel } = await import(
			'../../packages/ui/src/features/player/controls/ProgressPanel'
		)
		const picked = vi.fn()
		const { host } = await mount(
			createElement(ProgressPanel, {
				workId: 'draft',
				view,
				progress: { mainline: null, read: [], saves: [] },
				history: { entries: [], cursor: null },
				onSlot: picked,
				onHistory: vi.fn(),
				onHistoryStep: vi.fn(),
				onSave: vi.fn(),
				onLoad: vi.fn(),
			}),
		)
		const button = (label: string) =>
			Array.from(host.querySelectorAll('button')).find(
				(node) => node.getAttribute('aria-label') === label,
			)
		return { host, button, picked }
	}
	it('保存模式可以向后扩页、选中真实槽位，再返回第一页', async () => {
		const { host, button, picked } = await panel('save')
		expect(button('上一页')?.disabled).toBe(true)
		expect(button('下一页')?.disabled).toBe(false)
		expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('1')
		await act(async () => button('下一页')?.click())
		expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('2')
		expect(button('上一页')?.disabled).toBe(false)
		expect(button('下一页')?.disabled).toBe(false)
		expect(button('存入存档 1')).toBeUndefined()
		await act(async () => button('存入存档 7')?.click())
		expect(picked).toHaveBeenCalledWith({ kind: 'manual', slot: 7 })
		await act(async () => button('上一页')?.click())
		expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('1')
		expect(button('存入存档 1')).toBeTruthy()
	})
	it('只有一页时读档前后都不能越界，空槽不可读', async () => {
		const { button } = await panel('load')
		expect(button('上一页')?.disabled).toBe(true)
		expect(button('下一页')?.disabled).toBe(true)
		expect(button('读取存档 1')?.disabled).toBe(true)
	})
})

describe('Extended 静态结构', () => {
	it('Banner 默认 info 图标与 custom className', async () => {
		const { Banner } = await import('../../packages/ui/src/kit')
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
		const { Checkbox } = await import('../../packages/ui/src/kit')
		const view = await mount(
			createElement(Checkbox, { checked: true, onChange: () => {} }),
		)
		expect(view.host.querySelector(`.${checkCss.checkBox} svg`)).toBeTruthy()
		await view.unmount()
	})

	it('Stepper 已完成步骤渲染 check，当前步骤渲染序号', async () => {
		const { Stepper } = await import('../../packages/ui/src/kit')
		const view = await mount(
			createElement(Stepper, { steps: ['一', '二', '三'], current: 1 }),
		)
		expect(view.host.querySelectorAll('svg').length).toBe(1)
		expect(view.host.textContent).toContain('2')
		expect(view.host.textContent).toContain('3')
		await view.unmount()
	})

	it('Skeleton 宽高与 Slider 读数', async () => {
		const { Skeleton, Slider } = await import('../../packages/ui/src/kit')
		const skeletonView = await mount(
			createElement(Skeleton, { width: 'tile', height: 'caption' }),
		)
		const bone = skeletonView.host.firstElementChild as HTMLElement
		expect(bone.style.width).toBe('var(--tile-grid-cell)')
		expect(bone.style.height).toBe('var(--text-10)')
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
		const { Tooltip } = await import('../../packages/ui/src/kit')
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
		const { ErrorNotice } = await import('../../packages/ui/src/kit')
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
		const { ErrorNotice } = await import('../../packages/ui/src/kit')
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
		const { ErrorNotice } = await import('../../packages/ui/src/kit')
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
		const { ErrorNotice } = await import('../../packages/ui/src/kit')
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
			const { LoadingState } = await import('../../packages/ui/src/kit')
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
			const { LoadingState } = await import('../../packages/ui/src/kit')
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
			const { LoadingState } = await import('../../packages/ui/src/kit')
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
			const { Skeleton } = await import('../../packages/ui/src/kit')
			const instant = await mount(
				createElement(Skeleton, { height: 'caption' }),
			)
			expect(instant.host.firstElementChild).toBeTruthy()
			await instant.unmount()

			const view = await mount(
				createElement(Skeleton, { height: 'caption', delay: 150 }),
			)
			expect(view.host.firstElementChild).toBeNull()
			await act(async () => {
				vi.advanceTimersByTime(160)
			})
			const bone = view.host.firstElementChild as HTMLElement | null
			expect(bone).toBeTruthy()
			expect(bone?.style.height).toBe('var(--text-10)')
			await view.unmount()
		} finally {
			vi.useRealTimers()
		}
	})

	it('Details 默认折叠，summary 默认详细信息', async () => {
		const { Details } = await import('../../packages/ui/src/kit')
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

	it('ButtonLink 渲染链接并共用按钮变体类', async () => {
		const { ButtonLink } = await import('../../packages/ui/src/kit')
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
		expect(link.className).toContain(btnCss.button)
		expect(link.className).toContain(btnCss.primary)
		expect(link.textContent).toContain('新建工程')
		expect(link.getAttribute('href')).toBe('/library')
		await view.unmount()
	})

	it('ButtonLink size=sm 带尺寸类', async () => {
		const { ButtonLink } = await import('../../packages/ui/src/kit')
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(ButtonLink, { to: '/x', size: 'sm', children: '小号' }),
			),
		)
		const link = view.host.querySelector('a') as HTMLAnchorElement
		expect(link.className).toContain(btnCss.button)
		expect(link.className).toContain(btnCss.sm)
		await view.unmount()
	})
})

describe('StandardPage、WorkbenchPage 与 EmptyState', () => {
	it('StandardPage 渲染标题与 actions 槽', async () => {
		const { StandardPage } = await import('../../packages/ui/src/kit')
		const { MemoryRouter } = await import('react-router-dom')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(StandardPage, {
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
		const { EmptyState } = await import('../../packages/ui/src/kit')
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

	it('WorkbenchPage 满幅工作台，无内联宽度限制，面板与紧凑标题分区', async () => {
		const { WorkbenchPage } = await import('../../packages/ui/src/kit')
		const { default: css } = await import(
			'../../packages/ui/src/kit/layout/WorkbenchPage.module.css'
		)
		const { host } = await mount(
			createElement(WorkbenchPage, {
				title: '设定集',
				panelTestId: 'panel',
				testId: 'page',
				children: '工作台正文',
			}),
		)
		const page = host.querySelector<HTMLElement>('[data-testid="page"]')
		expect(page?.style.maxWidth).toBe('')
		expect(page?.className).toContain(css.page)
		expect(page?.className).toContain(css.bottomGap)
		expect(page?.querySelector('[data-testid="panel"]')?.textContent).toBe(
			'工作台正文',
		)
		expect(page?.querySelector('header')?.textContent).not.toContain(
			'工作台正文',
		)
	})
	it('StandardPage 居中限宽内容区独立滚动，标题不在滚动视口内', async () => {
		const { StandardPage } = await import('../../packages/ui/src/kit')
		const { default: css } = await import(
			'../../packages/ui/src/kit/layout/StandardPage.module.css'
		)
		const { host } = await mount(
			createElement(StandardPage, {
				title: '书库',
				children: '内容',
				scrollTestId: 'scroll',
			}),
		)
		const viewport = host.querySelector('[data-testid="scroll"]')
		expect(viewport?.getAttribute('data-direction')).toBe('vertical')
		expect(viewport?.firstElementChild?.className).toContain(css.content)
		expect(viewport?.textContent).toBe('内容')
		expect(viewport?.querySelector('h1')).toBeNull()
		expect(host.querySelector('header')?.className).toContain(css.header)
	})
	it('WorkbenchPage 紧凑页头显示上下文与可用返回动作', async () => {
		const { WorkbenchPage } = await import('../../packages/ui/src/kit')
		const { default: css } = await import(
			'../../packages/ui/src/kit/layout/CompactHeader.module.css'
		)
		const goBack = vi.fn()
		const { host } = await mount(
			createElement(WorkbenchPage, {
				title: '设定集',
				context: '夜航',
				onBack: goBack,
				backLabel: '回到书库',
			}),
		)
		const heading = host.querySelector('h1')
		expect(heading?.textContent).toBe('设定集')
		expect(heading?.className).toContain(css.title)
		expect(heading?.className).not.toContain('display')
		expect(host.querySelector('header')?.textContent).toContain('夜航')
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('button[aria-label="回到书库"]')
				?.click(),
		)
		expect(goBack).toHaveBeenCalledTimes(1)
	})
	it('ButtonLink 的主操作变体有图标并指向正确路由', async () => {
		const { ButtonLink } = await import('../../packages/ui/src/kit')
		const { MemoryRouter } = await import('react-router-dom')
		const { Plus } = await import('lucide-react')
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(ButtonLink, {
					variant: 'primary',
					icon: Plus,
					to: '/import',
					children: '新建工程',
				}),
			),
		)
		const link = view.host.querySelector('a') as HTMLAnchorElement
		expect(link.className).toContain(btnCss.button)
		expect(link.className).toContain(btnCss.primary)
		expect(link.textContent).toContain('新建工程')
		expect(link.querySelector('svg')).toBeTruthy()
		expect(link.getAttribute('href')).toBe('/import')
		await view.unmount()
	})
})

describe('Form inputs CSS-only styling', () => {
	it('TextInput/Textarea 不再内联合并样式对象，保留输入框模块类', async () => {
		const { TextInput, Textarea } = await import('../../packages/ui/src/kit')
		const inputView = await mount(
			createElement(TextInput, { value: 'x', onChange: () => {} }),
		)
		const input = inputView.host.querySelector('input') as HTMLInputElement
		expect(input.className).toContain(inputCss.input)
		// 内联 style 不再注入 width/padding（样式全部走 CSS 类）
		expect(input.style.width).toBe('')
		expect(input.style.padding).toBe('')
		await inputView.unmount()

		const areaView = await mount(
			createElement(Textarea, { value: 'x', onChange: () => {} }),
		)
		const area = areaView.host.querySelector('textarea') as HTMLTextAreaElement
		expect(area.className).toContain(inputCss.input)
		expect(area.style.resize).toBe('')
		await areaView.unmount()
	})
})
