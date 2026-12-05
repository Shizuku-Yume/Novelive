import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { SentenceLine } from '../../packages/ui/src/pages/editor/sentence-lines'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement, useMemo, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter } = await import('react-router-dom')
const { SentenceRow, SentenceList } = await import(
	'../../packages/ui/src/pages/editor/SentenceList'
)
const { parseSentenceLines } = await import(
	'../../packages/ui/src/pages/editor/sentence-lines'
)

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
	document.body.innerHTML = ''
})

// 夹具：多行一次解析，行号与真实编辑器一致（React key 与 activeLine
// 都依赖正确行号；逐条单独解析会让所有行号都是 1，key 冲突）。
function scriptLines(
	entries: readonly [text: string, lineId: string][],
): SentenceLine[] {
	const nvs = entries.map(([text, lineId]) => `: ${text} #${lineId}`).join('\n')
	return parseSentenceLines(nvs)
}

function sentence(text: string, lineId: string): SentenceLine {
	const parsed = scriptLines([[text, lineId]])[0]
	if (!parsed) throw new Error('fixture sentence failed to parse')
	return parsed
}

function listProps(sentences: SentenceLine[], overrides = {}) {
	return {
		sentences,
		savedNvs: sentences.map((line) => line.raw).join('\n'),
		activeLine: 1,
		dirty: false,
		pendingRefresh: false,
		busy: false,
		speakerNames: {},
		customMarks: {},
		expression: undefined,
		assetInfo: {},
		onSelectLine: () => {},
		onUpdateLine: () => {},
		onChangeExpression: () => {},
		onSave: () => {},
		onDiscard: () => {},
		onUndo: () => {},
		...overrides,
	}
}

// 行 props 夹具：引用型 props 用模块级共享对象——线上它们来自
// state/memo（opening.speakerNames、settings.customMarks、useMemo 的
// assetInfo），每轮渲染重建空对象会让 memo 必然失效，夹具必须复刻真实形态。
const sharedSpeakerNames = {}
const sharedCustomMarks = {}
const sharedAssetInfo = {}

function rowProps(line: SentenceLine, overrides = {}) {
	return {
		sentence: line,
		savedRaw: line.raw,
		active: false,
		playing: false,
		dirty: false,
		pendingRefresh: false,
		busy: false,
		editedLineIds: undefined,
		speakerNames: sharedSpeakerNames,
		customMarks: sharedCustomMarks,
		expression: undefined,
		assetInfo: sharedAssetInfo,
		cardRef: undefined,
		onSelectLine: () => {},
		onUpdateLine: () => {},
		onInsertLine: undefined,
		onDeleteLine: undefined,
		onMoveLine: undefined,
		onChangeExpression: () => {},
		onSave: () => {},
		onDiscard: () => {},
		onUndo: () => {},
		onAskAgent: undefined,
		...overrides,
	}
}

describe('SentenceRow memo isolation', () => {
	it('memo comparator skips unchanged rows and passes real changes', async () => {
		// React 19 的 Profiler 在 memo bailout 时也会触发 onRender
		// （Profiler fiber 自身随父级重渲染即计入提交），渲染计数只能
		// 直接校验 memo 比较器——逐字段证明：未改动行判等跳过，
		// sentence/savedRaw/active 等任一实质变化都判不等放行。
		type MemoCompare = (
			prev: Record<string, unknown>,
			next: Record<string, unknown>,
		) => boolean
		const compare = (SentenceRow as unknown as { compare: MemoCompare | null })
			.compare
		if (!compare) throw new Error('SentenceRow is not a memo component')

		const lines = scriptLines([
			['第一句', 'aa01'],
			['第二句', 'aa02'],
		])
		const row = lines[1] as SentenceLine
		const base = rowProps(row) as Record<string, unknown>
		// 同一组 props（模拟父组件重渲染但未触及该行）：判等。
		expect(compare(base, { ...base })).toBe(true)
		// 句子对象被替换（该行被编辑）：判不等。
		expect(
			compare(base, {
				...base,
				sentence: { ...row, text: '改', raw: ': 改 #aa02' },
			}),
		).toBe(false)
		// 保存文本漂移（savedRaw 变化）：判不等。
		expect(compare(base, { ...base, savedRaw: '' })).toBe(false)
		// 选中态翻转：判不等。
		expect(compare(base, { ...base, active: true })).toBe(false)
		// 忙碌/播放/脏标记翻转：判不等。
		expect(compare(base, { ...base, busy: true })).toBe(false)
		expect(compare(base, { ...base, dirty: true })).toBe(false)
		expect(compare(base, { ...base, playing: true })).toBe(false)
		// 回调引用变化（线上 useCallback 不应发生）：判不等——
		// 这也是「回调必须稳定」的反向哨兵。
		expect(compare(base, { ...base, onSelectLine: () => {} })).toBe(false)
	})

	it('structural sharing in the editor keeps untouched sentence identity', async () => {
		// useEditorPage 的行对象复用是 memo 生效的前提：逐行验证
		// 「草稿重解析后未改动的行保持对象身份」这一契约的核心逻辑。
		// 这里直接对照线上实现做同构验证（按行号+raw 匹配复用）。
		const before = scriptLines([
			['第一句', 'aa01'],
			['第二句', 'aa02'],
			['第三句', 'aa03'],
		])
		// 模拟编辑第一句后的重解析结果（行号不变、首行 raw 变化）。
		const reparsed = scriptLines([
			['第一句追', 'aa01'],
			['第二句', 'aa02'],
			['第三句', 'aa03'],
		])
		const byLine = new Map<number, SentenceLine[]>()
		for (const item of before) {
			const bucket = byLine.get(item.lineNumber)
			if (bucket) bucket.push(item)
			else byLine.set(item.lineNumber, [item])
		}
		const merged = reparsed.map((line) => {
			const bucket = byLine.get(line.lineNumber)
			if (!bucket) return line
			const at = bucket.findIndex((item) => item.raw === line.raw)
			if (at < 0) return line
			const [found] = bucket.splice(at, 1)
			return found as SentenceLine
		})
		// 未改动的二、三行复用对象身份；被编辑的首行是新对象。
		expect(merged[1]).toBe(before[1])
		expect(merged[2]).toBe(before[2])
		expect(merged[0]).not.toBe(before[0])
		expect(merged[0]?.text).toBe('第一句追')
		// 且合并结果不改动 before 数组本体（memo 消费者仍可能持有它）。
		expect(before[0]?.text).toBe('第一句')
	})

	it('untouched rows keep stable props through a parent re-render', async () => {
		// 集成验证：模拟线上「父组件因一句输入重渲染」的场景，
		// 未改动行拿到的全部 props 必须逐项引用相等——否则
		// 比较器再正确也拦不住重渲染。
		const lines = scriptLines([
			['第一句', 'aa01'],
			['第二句', 'aa02'],
			['第三句', 'aa03'],
		])
		const sharedCallbacks = {
			onSelectLine: () => {},
			onUpdateLine: () => {},
			onChangeExpression: () => {},
			onSave: () => {},
			onDiscard: () => {},
			onUndo: () => {},
		}
		const prevPropsByRow = new Map<number, ReturnType<typeof rowProps>>()
		const diffs: string[] = []

		function Harness() {
			const [rows, setRows] = useState(lines)
			const shared = useMemo(() => ({ current: rows }), [])
			const merged = useMemo(() => {
				const byLine = new Map<number, SentenceLine[]>()
				for (const item of shared.current) {
					const bucket = byLine.get(item.lineNumber)
					if (bucket) bucket.push(item)
					else byLine.set(item.lineNumber, [item])
				}
				const next = rows.map((line) => {
					const bucket = byLine.get(line.lineNumber)
					if (!bucket) return line
					const at = bucket.findIndex((item) => item.raw === line.raw)
					if (at < 0) return line
					const [found] = bucket.splice(at, 1)
					return found as SentenceLine
				})
				shared.current = next
				return next
			}, [rows, shared])
			harnessApi.typeInFirst = () =>
				setRows((current) =>
					current.map((line, index) =>
						index === 0
							? { ...line, text: `${line.text}追`, raw: `${line.raw}追` }
							: line,
					),
				)
			return createElement(
				MemoryRouter,
				null,
				merged.map((line) => {
					const fullProps = rowProps(line, {
						...sharedCallbacks,
						active: line.lineNumber === 1,
					})
					const prev = prevPropsByRow.get(line.lineNumber)
					if (prev) {
						for (const key of Object.keys(fullProps)) {
							const column = key as keyof typeof fullProps
							if (prev[column] !== fullProps[column])
								diffs.push(`row${line.lineNumber}.${key}`)
						}
					}
					prevPropsByRow.set(line.lineNumber, { ...fullProps })
					return createElement(SentenceRow, {
						...fullProps,
						key: line.lineId ?? line.lineNumber,
					})
				}),
			)
		}
		const harnessApi: { typeInFirst?: () => void } = {}

		const view = await mount(createElement(Harness))
		diffs.length = 0
		await act(async () => {
			harnessApi.typeInFirst?.()
		})
		// 第一行文本更新生效。
		expect(view.host.textContent).toContain('第一句追')
		// 二、三行没有任何一个 prop 变化——配合比较器测试，
		// memo 必然命中 bailout，行不会重渲染。
		expect(diffs.filter((entry) => !entry.startsWith('row1.'))).toEqual([])
		await view.unmount()
	})

	it('rows re-render when their own sentence object changes', async () => {
		// 反向哨兵：memo 若错误地永远判等，这个测试会抓住——
		// sentence 替换后行内容必须真的更新。
		const lines = scriptLines([
			['甲', 'cc01'],
			['乙', 'cc02'],
		])
		function Harness() {
			const [tick, setTick] = useState(0)
			harnessApi.bump = () => setTick((value) => value + 1)
			const rows = lines.map((line, index) =>
				index === 0 && tick > 0
					? { ...line, text: `${line.text}改`, raw: `${line.raw}改` }
					: line,
			)
			return createElement(
				MemoryRouter,
				null,
				rows.map((line) =>
					createElement(SentenceRow, {
						...rowProps(line),
						key: line.lineId ?? line.lineNumber,
					}),
				),
			)
		}
		const harnessApi: { bump?: () => void } = {}
		const view = await mount(createElement(Harness))
		expect(view.host.textContent).toContain('甲')
		expect(view.host.textContent).not.toContain('甲改')
		await act(async () => {
			harnessApi.bump?.()
		})
		expect(view.host.textContent).toContain('甲改')
		await view.unmount()
	})

	it('keeps every row in the DOM for long scenes and marks the list windowed above 80 sentences', async () => {
		const longLines = scriptLines(
			Array.from(
				{ length: 100 },
				(_, index) =>
					[`长句${index + 1}`, `lg${String(index).padStart(2, '0')}`] as [
						string,
						string,
					],
			),
		)
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(SentenceList, listProps(longLines, { activeLine: 50 })),
			),
		)
		// 全量 DOM 保留：Playwright 选择器、滚动定位与键盘导航不受裁剪。
		expect(view.host.querySelectorAll('.editor-sentence-trigger').length).toBe(
			100,
		)
		const list = view.host.querySelector('.editor-sentence-list')
		expect(list?.getAttribute('data-windowed')).toBe('true')
		// 活跃行照常展开编辑区。
		expect(
			view.host.querySelector('.editor-sentence-card[data-active]'),
		).toBeTruthy()
		expect(view.host.querySelector('textarea')).toBeTruthy()
		await view.unmount()

		const shortLines = scriptLines(
			Array.from(
				{ length: 10 },
				(_, index) =>
					[`短句${index + 1}`, `sh${String(index).padStart(2, '0')}`] as [
						string,
						string,
					],
			),
		)
		const short = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(SentenceList, listProps(shortLines)),
			),
		)
		expect(
			short.host
				.querySelector('.editor-sentence-list')
				?.getAttribute('data-windowed'),
		).toBeNull()
		await short.unmount()
	})
})

describe('Editor image decoding', () => {
	it('stage background and portrait images carry decoding="async"', async () => {
		// novelive 桥的最小替身：resourceUrl 只做透传，不触 IPC。
		;(window as unknown as { novelive: unknown }).novelive = {
			resourceUrl: (path: string) => `novelive://cache/${path}`,
		}
		const { EditorStage } = await import(
			'../../packages/ui/src/pages/editor/EditorStage'
		)
		const lines = [sentence('台词条', 'st01')]
		const view = await mount(
			createElement(
				MemoryRouter,
				null,
				createElement(EditorStage, {
					stageRef: { current: null },
					stageBoxRef: { current: null },
					snapshot: {
						sceneTitle: '',
						background: { id: 'bg/school', path: 'bg-cache.png' },
						cast: [
							{
								slot: 'center',
								assetId: 'rin/default',
								path: 'rin-cache.png',
								charId: 'rin',
							},
						],
						paragraphFirstLine: {},
					},
					sentences: lines,
					activeSentence: lines[0],
					speakerNames: {},
					assetInfo: {},
					customMarks: {},
					playing: false,
					paused: false,
					regenerating: null,
					onSelectLine: () => {},
					onTogglePause: () => {},
					onStopPlay: () => {},
				}),
			),
		)
		const bg = view.host.querySelector('.editor-stage-bg-img')
		expect(bg?.getAttribute('decoding')).toBe('async')
		const portrait = view.host.querySelector('.editor-stage-portrait')
		expect(portrait?.getAttribute('decoding')).toBe('async')
		await view.unmount()
	})
})
