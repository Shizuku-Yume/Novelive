import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React 全家桶：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { Upload } = await import('lucide-react')
const { DropZone } = await import('../../packages/ui/src/pages/import/wizard')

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
	while (mountedViews.length) await mountedViews.pop()?.unmount()
	document.body.innerHTML = ''
	vi.restoreAllMocks()
	delete (window as unknown as { novelive?: unknown }).novelive
})

/** mini-dom 没有 DragEvent/dataTransfer：合成一个带 dataTransfer 的普通事件。 */
function dropEvent(type: string, files: { name: string }[]) {
	const event = new Event(type, { bubbles: true, cancelable: true })
	Object.defineProperty(event, 'dataTransfer', {
		value: {
			files,
			dropEffect: 'none',
		},
	})
	return event
}

function installFilePaths(map: Record<string, string>) {
	;(window as unknown as { novelive: unknown }).novelive = {
		filePathForFile: (file: File) => map[file.name] ?? '',
	}
}

function dropZone(host: HTMLElement): HTMLElement {
	const zone = host.querySelector('button[aria-label="选择原文"]')
	if (!zone) throw new Error('DropZone button not rendered')
	return zone as HTMLElement
}

describe('DropZone drag-and-drop (IMP-5)', () => {
	it('resolves dropped files through filePathForFile and forwards valid paths', async () => {
		installFilePaths({ '风.txt': '/books/风.txt' })
		const onDropFiles = vi.fn()
		const view = await mount(
			createElement(DropZone, {
				icon: Upload,
				title: '选择原文文件',
				caption: 'caption',
				'aria-label': '选择原文',
				onPick: () => {},
				onDropFiles,
			}),
		)
		const zone = dropZone(view.host)
		const file = new File(['x'], '风.txt')
		const event = dropEvent('drop', [file])
		await act(async () => {
			zone.dispatchEvent(event)
		})
		expect(onDropFiles).toHaveBeenCalledTimes(1)
		expect(onDropFiles).toHaveBeenCalledWith(['/books/风.txt'])
		// DropZone 自己拦下了默认行为，事件继续冒泡时由窗口守卫兜底。
		expect(event.defaultPrevented).toBe(true)
	})

	it('filters out files filePathForFile cannot resolve instead of inventing paths', async () => {
		// preload 的 webUtils.getPathForFile 对非拖放来源返回 ''：这些条目
		// 必须被丢掉，而不是拼出 undefined/空字符串路径送进导入。
		installFilePaths({ '风.txt': '/books/风.txt' })
		const onDropFiles = vi.fn()
		const view = await mount(
			createElement(DropZone, {
				icon: Upload,
				title: '选择原文文件',
				caption: 'caption',
				'aria-label': '选择原文',
				onPick: () => {},
				onDropFiles,
			}),
		)
		await act(async () => {
			dropZone(view.host).dispatchEvent(
				dropEvent('drop', [
					new File(['x'], '风.txt'),
					new File(['y'], '幽灵.txt'),
				]),
			)
		})
		expect(onDropFiles).toHaveBeenCalledWith(['/books/风.txt'])
	})

	it('reports an empty drop (no files) through the same callback so the caller can give feedback', async () => {
		installFilePaths({})
		const onDropFiles = vi.fn()
		const view = await mount(
			createElement(DropZone, {
				icon: Upload,
				title: '选择原文文件',
				caption: 'caption',
				'aria-label': '选择原文',
				onPick: () => {},
				onDropFiles,
			}),
		)
		await act(async () => {
			dropZone(view.host).dispatchEvent(dropEvent('drop', []))
		})
		expect(onDropFiles).toHaveBeenCalledTimes(1)
		expect(onDropFiles).toHaveBeenCalledWith([])
	})

	it('ignores drops entirely while disabled', async () => {
		installFilePaths({ '风.txt': '/books/风.txt' })
		const onDropFiles = vi.fn()
		const view = await mount(
			createElement(DropZone, {
				icon: Upload,
				title: '选择原文文件',
				caption: 'caption',
				'aria-label': '选择原文',
				disabled: true,
				onPick: () => {},
				onDropFiles,
			}),
		)
		const event = dropEvent('drop', [new File(['x'], '风.txt')])
		await act(async () => {
			dropZone(view.host).dispatchEvent(event)
		})
		expect(onDropFiles).not.toHaveBeenCalled()
		// 禁用时不拦截：事件未被 DropZone 消费， defaultPrevented 保持 false，
		// 交给窗口守卫阻止导航。
		expect(event.defaultPrevented).toBe(false)
	})

	it('highlights while dragging and clears the highlight after the drop', async () => {
		installFilePaths({})
		const view = await mount(
			createElement(DropZone, {
				icon: Upload,
				title: '选择原文文件',
				caption: 'caption',
				'aria-label': '选择原文',
				onPick: () => {},
				onDropFiles: () => {},
			}),
		)
		const zone = dropZone(view.host)
		const className = () => zone.getAttribute('class') ?? ''
		const resting = className()
		await act(async () => {
			zone.dispatchEvent(
				new Event('dragenter', { bubbles: true, cancelable: true }),
			)
		})
		expect(className()).not.toBe(resting)
		await act(async () => {
			zone.dispatchEvent(dropEvent('drop', []))
		})
		expect(className()).toBe(resting)
	})

	it('tracks nested enter/leave pairs so the highlight survives child transitions', async () => {
		installFilePaths({})
		const view = await mount(
			createElement(DropZone, {
				icon: Upload,
				title: '选择原文文件',
				caption: 'caption',
				'aria-label': '选择原文',
				onPick: () => {},
				onDropFiles: () => {},
			}),
		)
		const zone = dropZone(view.host)
		const resting = zone.getAttribute('class') ?? ''
		const enter = () =>
			zone.dispatchEvent(
				new Event('dragenter', { bubbles: true, cancelable: true }),
			)
		const leave = () =>
			zone.dispatchEvent(
				new Event('dragleave', { bubbles: true, cancelable: true }),
			)
		// 进入外层后又进入子元素（成对的 enter），此时离开子元素不能灭掉高亮。
		await act(async () => {
			enter()
			enter()
			leave()
		})
		expect(zone.getAttribute('class') ?? '').not.toBe(resting)
		await act(async () => {
			leave()
		})
		expect(zone.getAttribute('class') ?? '').toBe(resting)
	})
})

describe('window drop guard composition (IMP-5)', () => {
	function installGuard() {
		// 与 AppShell 同一份守卫逻辑：窗口任何位置的 dragover/drop 都拦下，
		// 阻止 Electron 把松开的文件当导航处理。
		const prevent = (event: Event) => {
			event.preventDefault()
		}
		window.addEventListener('dragover', prevent)
		window.addEventListener('drop', prevent)
		return () => {
			window.removeEventListener('dragover', prevent)
			window.removeEventListener('drop', prevent)
		}
	}

	it('prevents the default for drops landing outside any DropZone', async () => {
		const uninstall = installGuard()
		try {
			const outside = document.createElement('div')
			document.body.appendChild(outside)
			const event = dropEvent('drop', [new File(['x'], '风.txt')])
			await act(async () => {
				outside.dispatchEvent(event)
			})
			// 文件落在窗口任意位置都不会导航：守卫在冒泡终点 preventDefault。
			expect(event.defaultPrevented).toBe(true)
			outside.remove()
		} finally {
			uninstall()
		}
	})

	it('does not break the DropZone: its handler still receives the drop and resolves paths', async () => {
		installFilePaths({ '风.txt': '/books/风.txt' })
		const uninstall = installGuard()
		try {
			const onDropFiles = vi.fn()
			const view = await mount(
				createElement(DropZone, {
					icon: Upload,
					title: '选择原文文件',
					caption: 'caption',
					'aria-label': '选择原文',
					onPick: () => {},
					onDropFiles,
				}),
			)
			const event = dropEvent('drop', [new File(['x'], '风.txt')])
			await act(async () => {
				dropZone(view.host).dispatchEvent(event)
			})
			// 守卫只是兜底 preventDefault（幂等），不会抢在 DropZone 之前
			// 吞掉事件：冒泡顺序里目标先处理，窗口后兜底。
			expect(onDropFiles).toHaveBeenCalledWith(['/books/风.txt'])
			expect(event.defaultPrevented).toBe(true)
		} finally {
			uninstall()
		}
	})

	it('does not interfere with dragover/drop inside text inputs', async () => {
		const uninstall = installGuard()
		try {
			const input = document.createElement('input')
			document.body.appendChild(input)
			const received: string[] = []
			input.addEventListener('drop', () => received.push('input-drop'))
			const event = dropEvent('drop', [new File(['x'], '风.txt')])
			await act(async () => {
				input.dispatchEvent(event)
			})
			// 输入框自己的监听照常触发；守卫只在窗口阶段 preventDefault，
			// 不 stopPropagation，也不拦捕获——文本拖拽进输入框不受影响。
			expect(received).toEqual(['input-drop'])
			input.remove()
		} finally {
			uninstall()
		}
	})

	it('cleans up its listeners when uninstalled', async () => {
		const uninstall = installGuard()
		uninstall()
		const outside = document.createElement('div')
		document.body.appendChild(outside)
		const event = dropEvent('drop', [new File(['x'], '风.txt')])
		await act(async () => {
			outside.dispatchEvent(event)
		})
		expect(event.defaultPrevented).toBe(false)
		outside.remove()
	})
})
