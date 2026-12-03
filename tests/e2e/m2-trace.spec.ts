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
type RunListOutput = CommandOutput<'agentTrace.runs'>
type RunSummary = RunListOutput['runs'][number]
type Snapshot = CommandOutput<'production.get'>
type Driver = { calls: Extract<ClientFrame, { type: 'call' }>[] }

const now = Date.now()
const minutes = (value: number) => value * 60000

function run(
	overrides: Partial<RunSummary> & Pick<RunSummary, 'runId'>,
): RunSummary {
	return {
		parentRunId: null,
		workflowId: overrides.runId,
		reusedFromRunId: null,
		stage: 'write',
		scopeKey: 'scope',
		chapterId: null,
		sceneId: null,
		assetId: null,
		promptId: 'prompt',
		promptVersion: 3,
		role: 'writer',
		model: 'offline-art-main',
		status: 'ok',
		reason: null,
		startedAt: now - minutes(30),
		endedAt: now - minutes(27),
		usage: {
			input: 12400,
			output: 2100,
			cacheRead: 0,
			cacheWrite: 800,
			totalTokens: 14500,
		},
		unresolvedCount: 0,
		...overrides,
	}
}

/*
 * 运行列表覆盖追踪面板的全部展示维度：
 * - wf-write：一章的写/审/演出三步归一个 workflow 折叠组
 * - wf-scene：场景级出图运行，带场景序号与素材键上下文、缓存命中用量
 * - wf-sub：父子任务组（子任务 chip），父运行已中断
 * - wf-reuse：复用结果 chip（reusedFromRunId）
 * - wf-live：进行中的运行，快照事件到达后翻成完成（live refresh）
 * - import-screening / synthesis / preview 阶段覆盖本地化标签
 */
const initialRuns: RunSummary[] = [
	run({
		runId: 'run-live',
		workflowId: 'wf-live',
		stage: 'draw',
		chapterId: 'two',
		assetId: 'cg-bridge-night',
		status: 'running',
		endedAt: null,
		startedAt: now - minutes(2),
		usage: null,
	}),
	run({
		runId: 'run-reuse',
		workflowId: 'wf-reuse',
		stage: 'import-screening',
		reusedFromRunId: 'run-reuse-origin',
		startedAt: now - minutes(50),
		endedAt: now - minutes(50) + 42000,
	}),
	run({
		runId: 'run-sub-child',
		workflowId: 'wf-sub',
		parentRunId: 'run-sub-parent',
		stage: 'review',
		chapterId: 'two',
		status: 'ok',
		startedAt: now - minutes(90),
		endedAt: now - minutes(85),
	}),
	run({
		runId: 'run-sub-parent',
		workflowId: 'wf-sub',
		stage: 'write',
		chapterId: 'two',
		status: 'interrupted',
		startedAt: now - minutes(120),
		endedAt: now - minutes(95),
		usage: {
			input: 30200,
			output: 5400,
			cacheRead: 12800,
			cacheWrite: 0,
			totalTokens: 35600,
		},
	}),
	run({
		runId: 'run-scene',
		workflowId: 'wf-scene',
		stage: 'draw',
		chapterId: 'one',
		sceneId: 'scene-002',
		assetId: 'bridge-sunset/dusk',
		startedAt: now - minutes(160),
		endedAt: now - minutes(160) + 47000,
		usage: {
			input: 4300,
			output: 900,
			cacheRead: 2100,
			cacheWrite: 300,
			totalTokens: 5200,
		},
	}),
	run({
		runId: 'run-write-review',
		workflowId: 'wf-write',
		stage: 'review',
		chapterId: 'one',
		status: 'escalated',
		reason: 'verify_rejected',
		unresolvedCount: 2,
		startedAt: now - minutes(200),
		endedAt: now - minutes(197),
	}),
	run({
		runId: 'run-write-stage',
		workflowId: 'wf-write',
		stage: 'stage',
		chapterId: 'one',
		startedAt: now - minutes(230),
		endedAt: now - minutes(228),
	}),
	run({
		runId: 'run-write-main',
		workflowId: 'wf-write',
		stage: 'write',
		chapterId: 'one',
		startedAt: now - minutes(260),
		endedAt: now - minutes(260) + 950,
	}),
	run({
		runId: 'run-synthesis',
		workflowId: 'wf-synthesis',
		stage: 'synthesis',
		startedAt: now - minutes(300),
		endedAt: now - minutes(295),
	}),
	run({
		runId: 'run-preview',
		workflowId: 'wf-preview',
		stage: 'preview',
		startedAt: now - minutes(400),
		endedAt: now - minutes(398),
	}),
]

const finishedLive: RunSummary = {
	...initialRuns[0],
	status: 'ok',
	endedAt: initialRuns[0].startedAt + minutes(4),
	usage: {
		input: 8200,
		output: 1600,
		cacheRead: 0,
		cacheWrite: 400,
		totalTokens: 9800,
	},
}

const snapshot: Snapshot = {
	workId,
	title: '潮汐之城',
	chapterTitles: { one: '纸船', two: '潮汐' },
	phase: 'producing',
	status: 'producing',
	chapters: [
		// 第一章处于校验退回后的失败等待态：只有这样的章节，
		// 追踪面板的「重跑这一章」才允许走到真正重新排队（TR-4 诚实约束）。
		{
			chapterId: 'one',
			status: 'waiting',
			priority: false,
			issue: { kind: 'internal' },
		},
		{ chapterId: 'two', status: 'producing', step: 'draw', priority: false },
	],
	visual: null,
	// COST-1 cumulative work spend; zeroed — the trace fixture exercises run
	// journals, not the spend aggregate.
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
			type Run = (typeof fixture.initialRuns)[number]
			const window = BrowserWindow.getAllWindows()[0]
			const { port1, port2 } = new MessageChannelMain()
			const generation = 200
			const calls: Driver['calls'] = []
			const store = { runs: fixture.initialRuns.map((item) => ({ ...item })) }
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
			const detailFor = (summary: Run) => ({
				found: true as const,
				summary,
				stats: {
					turns: 4,
					toolCalls: 2,
					verifyAttempts: 1,
					verifyRejections: 0,
					compactions: 0,
					retries: 1,
				},
				events: [
					{
						seq: 1,
						kind: 'model_attempt' as const,
						at: summary.startedAt,
						payload: { attempt: 1, status: 'completed', firstTokenMs: 1320 },
					},
					{
						seq: 2,
						kind: 'request' as const,
						at: summary.startedAt + 1000,
						payload: { turn: 1, input: 12400, output: 2100, cacheRead: 3200 },
					},
					{
						seq: 3,
						kind: 'tool_call' as const,
						at: summary.startedAt + 2000,
						payload: { tool: 'search_source' },
					},
					{
						seq: 4,
						kind: 'tool_result' as const,
						at: summary.startedAt + 3000,
						payload: { tool: 'search_source', isError: false },
					},
					{
						seq: 5,
						kind: 'verify' as const,
						at: summary.startedAt + 4000,
						payload: { rejected: [] },
					},
				],
				result: { summary: '章稿完成' },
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
					const index = store.runs.findIndex(
						(item) => item.runId === 'run-live',
					)
					if (index >= 0) store.runs[index] = fixture.finishedLive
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
					case 'agentTrace.runs': {
						const filtered = store.runs.filter((item) => {
							if (input.chapterId && item.chapterId !== input.chapterId)
								return false
							if (input.stage && item.stage !== input.stage) return false
							return true
						})
						respond({
							runs: filtered,
							stages: [...new Set(store.runs.map((item) => item.stage))],
							page: 0,
							pageSize: 20,
							total: filtered.length,
							hasMore: false,
						})
						break
					}
					case 'agentTrace.run': {
						const found = store.runs.find((item) => item.runId === input.runId)
						respond(found ? detailFor(found) : { found: false })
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
		{ workId, initialRuns, finishedLive, snapshot },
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

test('M2 trace panel shows localized runs, groups, detail and live refresh', async () => {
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
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 960),
			)
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await installTraceProjection(app)
			await page.evaluate((hash) => {
				window.location.hash = hash
			}, `#/work/${workId}/production`)

			// 第一章行的「运行追踪」打开追踪面板，定位到该章；
			// 行内操作悬停才显示（精细指针下行底操作收纳进 hover-row）。
			const row = page.getByRole('listitem').filter({ hasText: '纸船' }).first()
			await row.hover()
			await row.getByRole('button', { name: '运行追踪' }).click()
			const drawer = page.getByRole('dialog', { name: /运行追踪/ })
			await expect(drawer).toBeVisible()
			await expect(
				drawer.getByRole('heading', { name: /运行追踪 · 第 1 章 · 纸船/ }),
			).toBeVisible()

			// 章节过滤生效：第一章视图里没有第二章的子任务组（2 次相关运行），
			// 第一章自己的写作流水线组（3 次相关运行）在
			await expect(drawer.getByText('2 次相关运行')).toHaveCount(0)
			await expect(drawer.getByText('3 次相关运行')).toBeVisible()
			// 阶段名绝不渲染原始字面量
			for (const raw of [
				'write',
				'review',
				'stage',
				'draw',
				'import-screening',
				'synthesis',
				'preview',
			])
				await expect(drawer.getByText(raw, { exact: true })).toHaveCount(0)

			// 切到全部章节看完整列表
			await drawer.getByRole('combobox', { name: '章节' }).selectOption('')
			await expect(
				drawer.getByRole('heading', { name: '运行追踪 · 整部作品' }),
			).toBeVisible()

			// —— TR-1/TR-2/TR-6：列表卡的本地化阶段、归属上下文、耗时 ——
			// 插图筛选卡：复用结果 chip + 42 秒耗时
			const reuseCard = drawer
				.getByRole('listitem')
				.filter({ hasText: '插图筛选' })
			await expect(reuseCard.getByText('复用结果')).toBeVisible()
			await expect(reuseCard.getByText('42 秒')).toBeVisible()
			// 场景级出图卡：章节 · 场景 · 素材键的人性化标签（绝不渲染原始键）
			const sceneCard = drawer
				.getByRole('listitem')
				.filter({ hasText: '场景 2' })
			await expect(
				sceneCard.getByText('第 1 章 · 纸船 · 场景 2 · Bridge sunset · Dusk'),
			).toBeVisible()
			await expect(
				sceneCard.getByText('bridge-sunset/dusk', { exact: true }),
			).toHaveCount(0)
			// 缓存命中用量行
			await expect(sceneCard.getByText(/缓存命中 2,100/)).toBeVisible()
			// 不到 1 秒的短写作运行（wf-write 组是折叠组，展开前先不出现；
			// 此卡属于单运行组 write 的子任务组父卡不可见——用 review 组外卡验证）
			await capture(page, 's5-trace-list')

			// —— TR-5：workflow 分组折叠/展开 ——
			// wf-write 组三次运行折叠成一张组卡
			const group = drawer
				.getByRole('listitem')
				.filter({ hasText: '3 次相关运行' })
			const groupHead = group.getByRole('button', {
				name: /3 次相关运行/,
			})
			await expect(groupHead).toHaveAttribute('aria-expanded', 'false')
			await groupHead.click()
			await expect(groupHead).toHaveAttribute('aria-expanded', 'true')
			// 展开后组内三阶段卡可见：写剧本 / 审稿 / 演出，短运行耗时「不到 1 秒」
			await expect(
				group.getByRole('listitem').filter({ hasText: '审稿' }),
			).toBeVisible()
			await expect(
				group.getByRole('listitem').filter({ hasText: '演出' }),
			).toBeVisible()
			await expect(group.getByText('不到 1 秒')).toBeVisible()
			// 子任务组：父运行已中断 + 子任务 chip
			const subGroup = drawer
				.getByRole('listitem')
				.filter({ hasText: '2 次相关运行' })
			await subGroup.getByRole('button', { name: /2 次相关运行/ }).click()
			await expect(subGroup.getByText('子任务')).toBeVisible()
			await expect(subGroup.getByText('已中断')).toBeVisible()
			await capture(page, 's5-trace-groups')

			// —— TR-4/TR-6：详情视图 ——
			// escalated 的审稿运行：校验退回提示 + 重跑按钮（章节级失败阶段）
			await group
				.getByRole('listitem')
				.filter({ hasText: '审稿' })
				.getByRole('button')
				.first()
				.click()
			await expect(
				drawer.getByRole('heading', { name: /审稿 · 提示词 v3/ }),
			).toBeVisible()
			await expect(
				drawer.getByRole('paragraph').filter({ hasText: '第 1 章 · 纸船' }),
			).toBeVisible()
			// 统计格：轮次/工具调用/耗时
			await expect(drawer.getByText('轮次')).toBeVisible()
			await expect(drawer.getByText('耗时')).toBeVisible()
			await expect(
				drawer.getByText('有 2 项未通过校验，结果不完整。'),
			).toBeVisible()
			// 事件时间线：本地化工具名与请求行，绝不出现原始工具名
			await expect(drawer.getByText('搜索原文').first()).toBeVisible()
			await expect(
				drawer.getByText('search_source', { exact: true }),
			).toHaveCount(0)
			await expect(
				drawer.getByText(/第 1 轮 · 输入 12,400 · 输出 2,100 · 缓存命中 3,200/),
			).toBeVisible()
			// 重跑按钮存在（escalated + 章节级阶段）；点击后调 retryChapter
			const retry = drawer.getByRole('button', { name: '重跑这一章' })
			await expect(retry).toBeVisible()
			await retry.click()
			await expect(
				drawer.getByRole('button', { name: '已重新排队' }),
			).toBeVisible()
			expect(await calls(app, 'production.retryChapter')).toEqual([
				{ workId, chapterId: 'one' },
			])
			// 复制详情按钮
			await drawer.getByRole('button', { name: '复制详情' }).click()
			await expect(drawer.getByRole('button', { name: '已复制' })).toBeVisible()
			// 原始 JSON 收在折叠的详细信息里
			const detailsToggle = drawer.getByRole('button', { name: '详细信息' })
			await expect(detailsToggle).toHaveAttribute('aria-expanded', 'false')
			await detailsToggle.click()
			await expect(
				drawer.getByText(/"runId": "run-write-review"/),
			).toBeVisible()
			await capture(page, 's5-trace-detail')
			await drawer.getByRole('button', { name: '返回列表' }).click()

			// —— TR-3：快照事件驱动的实时刷新 ——
			// 唯一的进行中运行：wf-live 出图卡（整列表里只有它有运行中状态行）
			const liveCard = drawer
				.getByRole('listitem')
				.filter({ hasText: '提示词 v3' })
				.filter({ hasNotText: '次相关运行' })
				.filter({ hasText: 'Bridge' })
				.first()
			await expect(liveCard.getByText('进行中')).toBeVisible()
			// 后台完成运行 + 发快照事件：不交互，列表自己翻新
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
			await expect(liveCard.getByText('完成')).toBeVisible()
			await expect(liveCard.getByText('进行中')).toHaveCount(0)
			// 完成后的运行补出了耗时（4 分钟）
			await expect(liveCard.getByText('4 分钟')).toBeVisible()
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
