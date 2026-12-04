import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
	ClientFrame,
	CommandOutput,
	EventEnvelope,
} from '@novelive/creator/contract'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const workId = '5c1d7d3e-2f0b-4b8e-9a51-8f3c2b6d9e10'
type WorkflowListOutput = CommandOutput<'agentTrace.workflows'>
type WorkflowSummary = WorkflowListOutput['workflows'][number]
type WorkflowStep = Extract<
	CommandOutput<'agentTrace.workflow'>,
	{ found: true }
>['steps'][number]
type ItemDetail = Extract<CommandOutput<'agentTrace.item'>, { found: true }>
type Snapshot = CommandOutput<'production.get'>
type Driver = { calls: Extract<ClientFrame, { type: 'call' }>[] }

const now = Date.now()
const minutes = (value: number) => value * 60000

/*
 * 运行记录页的端到端契约：执行列表 / 工作流图 / 步骤条目 /
 * 条目检查器 / 介入按钮，全部建立在 agentTrace.workflows /
 * workflow / item 三条只读命令上。fixture 覆盖：
 * - chapter 工作流 wf-write（写/审/演出/出图四步，审稿条目
 *   escalated 带校验退回提示与重跑按钮）
 * - 进行中的出图工作流 wf-live，快照事件到达后翻成完成（实时刷新）
 * - preparation 工作流（预览/综合/筛选/候选步）
 * - agent 工作流（打开对话按钮）
 * 深链 ?chapter=one 直接选中第一章的最近一次执行。
 */

function subject(overrides: Partial<WorkflowSummary['subject']> = {}) {
	return {
		chapterId: null,
		sceneId: null,
		assetId: null,
		sessionId: null,
		names: [] as string[],
		sourcePath: null,
		ordinal: null,
		...overrides,
	}
}

function workflow(
	overrides: Partial<WorkflowSummary> & Pick<WorkflowSummary, 'workflowKey'>,
): WorkflowSummary {
	return {
		kind: 'chapter',
		subject: subject(),
		attempt: 1,
		status: 'done',
		startedAt: now - minutes(200),
		endedAt: now - minutes(100),
		activeMs: minutes(80),
		usage: null,
		images: 0,
		runCount: 1,
		steps: [],
		...overrides,
	}
}

function item(
	overrides: Partial<WorkflowStep['items'][number]> &
		Pick<WorkflowStep['items'][number], 'itemKey'>,
): WorkflowStep['items'][number] {
	return {
		operation: 'writing.scene-write',
		subject: subject(),
		status: 'done',
		startedAt: now - minutes(200),
		endedAt: now - minutes(190),
		activeMs: minutes(9),
		usage: null,
		attempts: 1,
		reused: false,
		thumbnail: null,
		excerpt: null,
		...overrides,
	}
}

function step(
	overrides: Partial<WorkflowStep> & Pick<WorkflowStep, 'id'>,
): WorkflowStep {
	return {
		status: 'done',
		startedAt: now - minutes(200),
		endedAt: now - minutes(100),
		activeMs: minutes(20),
		done: 1,
		total: 1,
		items: [],
		...overrides,
	}
}

const chapterOneWorkflow = workflow({
	workflowKey: 'chapter:one:wf-write-1',
	subject: subject({ chapterId: 'one' }),
	attempt: 1,
	status: 'attention',
	startedAt: now - minutes(260),
	endedAt: now - minutes(195),
	usage: {
		input: 30200,
		output: 5400,
		cacheRead: 12800,
		cacheWrite: 0,
		totalTokens: 35600,
	},
	runCount: 4,
	steps: [
		{ id: 'write', status: 'done', done: 1, total: 1 },
		{ id: 'review', status: 'attention', done: 0, total: 1 },
		{ id: 'stage', status: 'done', done: 1, total: 1 },
		{ id: 'draw', status: 'waiting', done: 0, total: 0 },
	],
})

const chapterOneDetail = {
	found: true as const,
	summary: chapterOneWorkflow,
	steps: [
		step({
			id: 'write',
			items: [
				item({
					itemKey: 'write:one',
					operation: 'writing.scene-write',
					subject: subject({ chapterId: 'one' }),
					excerpt: '章稿完成',
				}),
			],
		}),
		step({
			id: 'review',
			status: 'attention',
			done: 0,
			items: [
				item({
					itemKey: 'review:one',
					operation: 'writing.review-fidelity',
					subject: subject({ chapterId: 'one' }),
					status: 'attention',
					excerpt: '有 2 项未通过校验',
				}),
			],
		}),
		step({
			id: 'stage',
			items: [
				item({
					itemKey: 'stage:one',
					operation: 'writing.nvs-reference',
					subject: subject({ chapterId: 'one' }),
				}),
			],
		}),
		step({
			id: 'draw',
			status: 'waiting',
			startedAt: null,
			endedAt: null,
			done: 0,
			total: 0,
			items: [],
		}),
	],
}

const liveWorkflow = workflow({
	workflowKey: 'chapter:two:wf-live',
	subject: subject({ chapterId: 'two' }),
	attempt: 1,
	status: 'running',
	startedAt: now - minutes(2),
	endedAt: null,
	usage: null,
	images: 2,
	runCount: 2,
	steps: [
		{ id: 'write', status: 'done', done: 1, total: 1 },
		{ id: 'review', status: 'done', done: 1, total: 1 },
		{ id: 'stage', status: 'done', done: 1, total: 1 },
		{ id: 'draw', status: 'running', done: 1, total: 2 },
	],
})

const finishedLiveWorkflow: WorkflowSummary = {
	...liveWorkflow,
	status: 'done',
	endedAt: liveWorkflow.startedAt + minutes(4),
	usage: {
		input: 8200,
		output: 1600,
		cacheRead: 0,
		cacheWrite: 400,
		totalTokens: 9800,
	},
	steps: liveWorkflow.steps.map((entry) =>
		entry.id === 'draw' ? { ...entry, status: 'done', done: 2 } : entry,
	),
}

const preparationWorkflow = workflow({
	workflowKey: 'preparation',
	kind: 'preparation',
	status: 'done',
	startedAt: now - minutes(400),
	endedAt: now - minutes(300),
	runCount: 6,
	steps: [
		{ id: 'preview', status: 'done', done: 1, total: 1 },
		{ id: 'synthesis', status: 'done', done: 3, total: 3 },
		{ id: 'screening', status: 'done', done: 2, total: 2 },
		{ id: 'candidates', status: 'done', done: 4, total: 4 },
	],
})

const agentWorkflow = workflow({
	workflowKey: 'agent:session-1',
	kind: 'agent',
	subject: subject({ sessionId: 'session-1', names: ['银票提案'] }),
	status: 'done',
	startedAt: now - minutes(150),
	endedAt: now - minutes(148),
	runCount: 2,
	steps: [
		{ id: 'agent', status: 'done', done: 1, total: 1 },
		{ id: 'subagent', status: 'done', done: 1, total: 1 },
	],
})

const initialWorkflows: WorkflowSummary[] = [
	liveWorkflow,
	agentWorkflow,
	chapterOneWorkflow,
	preparationWorkflow,
]

const reviewItemDetail: ItemDetail = {
	found: true,
	item: chapterOneDetail.steps[1].items[0],
	runs: [
		{
			summary: {
				runId: 'run-review-1',
				parentRunId: null,
				workflowId: 'wf-write-1',
				reusedFromRunId: null,
				stage: 'review',
				scopeKey: 'chapter:one',
				chapterId: 'one',
				sceneId: null,
				assetId: null,
				promptId: 'writing.review-fidelity',
				promptVersion: 3,
				role: 'writing',
				model: 'offline-art-writing',
				status: 'escalated',
				reason: 'verify_rejected',
				startedAt: now - minutes(220),
				endedAt: now - minutes(215),
				usage: null,
				unresolvedCount: 2,
			},
			stats: {
				turns: 4,
				toolCalls: 2,
				verifyAttempts: 1,
				verifyRejections: 1,
				compactions: 0,
				retries: 1,
			},
			events: [
				{
					seq: 1,
					kind: 'model_attempt',
					at: now - minutes(220),
					payload: { attempt: 1, status: 'completed', firstTokenMs: 1320 },
				},
				{
					seq: 2,
					kind: 'request',
					at: now - minutes(219),
					payload: { turn: 1, input: 12400, output: 2100, cacheRead: 3200 },
				},
				{
					seq: 3,
					kind: 'tool_call',
					at: now - minutes(218),
					payload: { tool: 'search_source' },
				},
				{
					seq: 4,
					kind: 'tool_result',
					at: now - minutes(217),
					payload: { tool: 'search_source', isError: false },
				},
				{
					seq: 5,
					kind: 'verify',
					at: now - minutes(216),
					payload: {
						rejected: [
							{ issue: '节奏断层', note: '第二幕转折过快' },
							{ issue: '视角漂移', note: '第三段视角越界' },
						],
					},
				},
			],
			result: {
				issues: [
					{ issue: '节奏断层', suggestion: '第二幕转折过快' },
					{ issue: '视角漂移', suggestion: '第三段视角越界' },
				],
			},
		},
	],
	images: [],
	sourceImage: null,
	currentImage: null,
}

const snapshot: Snapshot = {
	workId,
	title: '潮汐之城',
	chapterTitles: { one: '纸船', two: '潮汐' },
	phase: 'producing',
	status: 'producing',
	chapters: [
		// 第一章处于校验退回后的失败等待态：只有这样，
		// 执行头部的「重跑这一章」才允许真正重新排队。
		{
			chapterId: 'one',
			status: 'waiting',
			priority: false,
			issue: { kind: 'internal' },
		},
		{ chapterId: 'two', status: 'producing', step: 'draw', priority: false },
	],
	visual: null,
	spend: {
		inputTokens: 0,
		outputTokens: 0,
		images: 0,
		referenceCostUsd: null,
	},
}

async function installTraceProjection(app: ElectronApplication) {
	await app.evaluate(
		({ BrowserWindow, MessageChannelMain }, fixture) => {
			type Wf = (typeof fixture.initialWorkflows)[number]
			const window = BrowserWindow.getAllWindows()[0]
			const { port1, port2 } = new MessageChannelMain()
			const generation = 200
			const calls: Driver['calls'] = []
			const store = {
				workflows: fixture.initialWorkflows.map((item) => ({ ...item })),
			}
			let seq = 0
			const emit = (event: EventEnvelope['event']) =>
				port1.postMessage({
					type: 'event',
					generation,
					envelope: {
						seq: ++seq,
						scope: 'work',
						scopeId: fixture.workId,
						at: new Date().toISOString(),
						event,
					} satisfies EventEnvelope,
				})
			;(
				globalThis as typeof globalThis & {
					traceProjection: Driver & {
						finishLiveRun(): void
						emitSnapshot(): void
					}
				}
			).traceProjection = {
				calls,
				finishLiveRun() {
					const index = store.workflows.findIndex(
						(item) => item.workflowKey === 'chapter:two:wf-live',
					)
					if (index >= 0) store.workflows[index] = fixture.finishedLiveWorkflow
				},
				emitSnapshot() {
					emit({ type: 'production.snapshot', payload: fixture.snapshot })
				},
			}
			const text = {
				baseUrl: 'https://relay.invalid/v1',
				apiKeyMasked: '',
				format: 'openai-completions',
				compat: 'auto',
				contextWindow: 12000,
			}
			const config = {
				theme: 'system',
				language: 'zh-CN',
				projectDir: '',
				models: {
					fast: { ...text, model: 'offline-art-fast' },
					main: { ...text, model: 'offline-art-main', inheritFast: false },
					writing: {
						...text,
						model: 'offline-art-writing',
						inheritFast: false,
					},
					visual: { ...text, model: 'offline-art-visual', inheritFast: false },
					image: {
						baseUrl: 'https://relay.invalid/v1',
						apiKeyMasked: '',
						model: 'offline-art-image',
						nativeMaxEdge: 1536,
						concurrency: 1,
						retries: 0,
						quality: 'medium',
						postProcess: 'off',
					},
				},
				providers: [],
				assignments: {},
				production: {
					roleModels: {},
					writer: {
						defaultPresetId: 'default',
						presets: [
							{
								id: 'default',
								name: '默认',
								style: '',
								constraints: '',
								replacements: [],
							},
						],
					},
				},
				secretStorage: { protected: true },
			}
			port1.on('message', ({ data }: { data: ClientFrame }) => {
				if (data.type !== 'call') return
				calls.push(data)
				const base = { generation, requestId: data.requestId }
				const respond = (result: unknown) =>
					port1.postMessage({ ...base, type: 'result', result })
				const input = (data.payload ?? {}) as Record<string, string>
				switch (data.command) {
					case 'config.get':
						respond(config)
						break
					case 'library.list':
						respond({
							works: [
								{
									workId: fixture.workId,
									title: '潮汐之城',
									published: 1,
									chapters: 2,
									project: {
										directory: '/tmp/trace-fixture',
										seriesId: 'series',
										seriesTitle: '潮汐之城',
										volumeId: 'vol01',
										volumeTitle: '第一卷',
										volumeIndex: 1,
									},
									reviewPending: false,
									imported: false,
									lastActivityAt: 0,
								},
							],
							unreadable: [],
						})
						break
					case 'production.get':
						respond(fixture.snapshot)
						break
					case 'production.getQueue':
						respond({ active: null, queued: [], inactive: [] })
						break
					case 'usage.list':
						respond({ records: [], staleAssets: [], unreadableProjects: [] })
						break
					case 'chat.list':
						respond({ sessions: [] })
						break
					case 'events.list':
						respond({ events: [], snapshot: null, hasMore: false })
						break
					case 'agentTrace.workflows': {
						const filtered = store.workflows.filter((item: Wf) => {
							if (input.kind && item.kind !== input.kind) return false
							if (input.chapterId && item.subject.chapterId !== input.chapterId)
								return false
							if (input.status && item.status !== input.status) return false
							return true
						})
						respond({ workflows: filtered })
						break
					}
					case 'agentTrace.workflow': {
						if (input.workflowKey === 'chapter:one:wf-write-1') {
							respond(fixture.chapterOneDetail)
							break
						}
						const found = store.workflows.find(
							(item: Wf) => item.workflowKey === input.workflowKey,
						)
						respond(
							found
								? {
										found: true,
										summary: found,
										steps: found.steps.map((entry) => ({
											...entry,
											startedAt: found.startedAt,
											endedAt: found.endedAt,
											items: [],
										})),
									}
								: { found: false },
						)
						break
					}
					case 'agentTrace.item': {
						if (
							input.workflowKey === 'chapter:one:wf-write-1' &&
							input.itemKey === 'review:one'
						) {
							respond(fixture.reviewItemDetail)
							break
						}
						respond({ found: false })
						break
					}
					case 'production.retryChapter':
						respond(fixture.snapshot)
						break
					default:
						port1.postMessage({
							...base,
							type: 'error',
							error: { code: 'unsupported', message: 'Test projection' },
						})
				}
			})
			port1.start()
			window.webContents.postMessage('novelive:port', generation, [port2])
			window.webContents.send('novelive:ready', { generation })
		},
		{
			workId,
			initialWorkflows,
			finishedLiveWorkflow,
			chapterOneDetail,
			reviewItemDetail,
			snapshot,
		},
	)
}

const calls = (app: ElectronApplication, command: string) =>
	app.evaluate(
		(_electron, name) =>
			(
				globalThis as typeof globalThis & { traceProjection: Driver }
			).traceProjection.calls
				.filter((call) => call.command === name)
				.map((call) => call.payload),
		command,
	)

async function capture(page: Page, name: string) {
	const evidence = process.env.NL_TRACE_EVIDENCE
	if (!evidence) return
	await page.evaluate(() => document.fonts.ready)
	await page.screenshot({ path: join(evidence, `${name}.png`) })
}

test.setTimeout(120_000)

test('M2 runs page shows workflow executions, steps, items and live refresh', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-m2-trace-'))
	try {
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_REPLAY: 'strict',
			},
		})
		try {
			const page = await app.firstWindow()
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1600, 960),
			)
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await installTraceProjection(app)
			await page.evaluate((hash) => {
				window.location.hash = hash
			}, `#/work/${workId}/runs`)

			// —— 页面骨架：标题、返回制作、执行列表 ——
			await expect(
				page.getByRole('heading', { name: '运行记录' }),
			).toBeVisible()
			await expect(page.getByRole('link', { name: '返回制作' })).toBeVisible()
			// 执行列表：四种类型各一行，人类化标题
			await expect(page.getByText('准备制作')).toBeVisible()
			await expect(page.getByText(/第 1 章 · 纸船 · 第 1 次制作/)).toBeVisible()
			await expect(page.getByText(/Agent 对话/)).toBeVisible()
			// 列表绝不出现 workflowKey 原始身份
			await expect(page.getByText('chapter:one:wf-write-1')).toHaveCount(0)
			await expect(page.getByText('preparation', { exact: true })).toHaveCount(
				0,
			)
			// 章节执行的列表行：标题 + 内联元信息 + 状态 Chip
			const chapterRow = page
				.getByRole('button', { name: /第 1 章 · 纸船/ })
				.first()
			await expect(chapterRow).toBeVisible()

			// —— 点行进入视图 B：运行中的 wf-live 执行 ——
			// 步骤名全部本地化（写剧本/审稿/出图），绝不渲染原始 stepId / stage 字面量
			await page
				.getByRole('button', { name: /第 2 章 · 潮汐/ })
				.first()
				.click()
			await expect(
				page.getByRole('heading', { name: /第 2 章 · 潮汐 · 第 1 次制作/ }),
			).toBeVisible()
			await expect(
				page.getByRole('button', { name: '写剧本', exact: true }),
			).toBeVisible()
			await expect(
				page.getByRole('button', { name: '审稿', exact: true }),
			).toBeVisible()
			await expect(
				page.getByRole('button', { name: '出图', exact: true }),
			).toBeVisible()
			for (const raw of ['write', 'review', 'stage', 'draw', 'synthesis'])
				await expect(page.getByText(raw, { exact: true })).toHaveCount(0)

			// —— 选中第一章执行：?chapter 深链重定向到该章最近一次执行 ——
			await page.evaluate((hash) => {
				window.location.hash = hash
			}, `#/work/${workId}/runs?chapter=one`)
			await expect(
				page.getByRole('heading', { name: /第 1 章 · 纸船 · 第 1 次制作/ }),
			).toBeVisible()
			await expect(page).toHaveURL(/runs\?run=chapter/)
			// 执行级用量行
			await expect(page.getByText(/输入 30,200 · 输出 5,400/)).toBeVisible()

			// —— 步骤条目：审稿步骤的条目带需要处理的状态与摘录 ——
			// 默认选中第一个需要处理的步骤（审稿）
			await expect(page.getByText('有 2 项未通过校验')).toBeVisible()
			await capture(page, 's5-runs-execution')

			// —— 条目检查器：打开审稿条目 ——
			await page
				.getByRole('button', { name: /有 2 项未通过校验/ })
				.first()
				.click()
			const inspector = page.getByRole('dialog', { name: /审稿/ })
			await expect(inspector).toBeVisible()
			// 尝试记录：审稿尝试默认展开，统计句带轮次 / 工具调用 / 校验退回
			await expect(inspector.getByText(/4 轮 · 2 次工具调用/)).toBeVisible()
			// 事件日志收在折叠区里：打开后是本地化工具名与请求行，绝不出现原始工具名
			await inspector.getByRole('button', { name: '事件日志' }).click()
			await expect(inspector.getByText('搜索原文').first()).toBeVisible()
			await expect(
				inspector.getByText('search_source', { exact: true }),
			).toHaveCount(0)
			await expect(
				inspector.getByText(
					/第 1 轮 · 输入 12,400 · 输出 2,100 · 缓存命中 3,200/,
				),
			).toBeVisible()
			// 结果区：审稿问题清单渲染
			await expect(
				inspector.getByText('节奏断层', { exact: true }),
			).toBeVisible()
			// 复制详情收在 ⋯ 菜单里，复制后以提示确认
			await inspector.getByRole('button', { name: '更多' }).click()
			await page.getByRole('menuitem', { name: '复制详情' }).click()
			await expect(page.getByText('已复制').first()).toBeVisible()
			// 原始数据收在折叠的详细信息里
			const detailsToggle = inspector.getByRole('button', {
				name: '原始数据',
			})
			await detailsToggle.click()
			await expect(inspector.getByText(/"runId": "run-review-1"/)).toBeVisible()
			// Esc 关闭检查器
			await page.keyboard.press('Escape')
			await expect(inspector).toHaveCount(0)
			await capture(page, 's5-runs-inspector')

			// —— 介入按钮：执行头部的「重跑这一章」走 production.retryChapter ——
			const retry = page.getByRole('button', { name: '重跑这一章' })
			await expect(retry).toBeVisible()
			await retry.click()
			expect(await calls(app, 'production.retryChapter')).toEqual([
				{ workId, chapterId: 'one' },
			])

			// —— 实时刷新：运行中的执行翻成完成 ——
			await page.evaluate((hash) => {
				window.location.hash = hash
			}, `#/work/${workId}/runs`)
			const liveRow = page
				.getByRole('button', { name: /第 2 章 · 潮汐/ })
				.first()
			await expect(liveRow.getByText('进行中')).toBeVisible()
			await app.evaluate(() => {
				const projection = (
					globalThis as typeof globalThis & {
						traceProjection: {
							finishLiveRun(): void
							emitSnapshot(): void
						}
					}
				).traceProjection
				projection.finishLiveRun()
				projection.emitSnapshot()
			})
			await expect(liveRow.getByText('完成')).toBeVisible()
			await expect(liveRow.getByText('进行中')).toHaveCount(0)

			// —— agent 执行的「打开对话」按钮 ——
			await page
				.getByRole('button', { name: /Agent 对话/ })
				.first()
				.click()
			await expect(
				page.getByRole('heading', { name: /Agent 对话/ }),
			).toBeVisible()
			await expect(page.getByRole('button', { name: '打开对话' })).toBeVisible()
			await capture(page, 's5-runs-agent')

			// —— 深链直达条目 ——
			await page.evaluate((hash) => {
				window.location.hash = hash
			}, `#/work/${workId}/runs?run=chapter%3Aone%3Awf-write-1&item=review%3Aone`)
			await expect(
				page.getByRole('dialog', { name: /审稿/ }).getByText(/4 轮/),
			).toBeVisible()

			// —— 章节行入口：制作页章节行的运行记录链接 ——
			await page.evaluate((hash) => {
				window.location.hash = hash
			}, `#/work/${workId}/production`)
			const row = page.getByRole('listitem').filter({ hasText: '纸船' }).first()
			await row.hover()
			await row.getByRole('link', { name: '运行记录' }).click()
			await expect(
				page.getByRole('heading', { name: /第 1 章 · 纸船 · 第 1 次制作/ }),
			).toBeVisible()
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
