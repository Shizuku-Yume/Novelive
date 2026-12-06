import type {
	ClientFrame,
	CommandInput,
	EventEnvelope,
	IssueKind,
	ProductionSnapshot,
} from '@novelive/creator/contract'
import type { ElectronApplication } from '@playwright/test'

export const workId = '1827a019-0693-4cf5-8cd3-5dd70b9f8127'
export const candidateColors = ['#849589', '#aaaa89', '#7d8998']
// 视觉设定工作台（task 06）：confirm-visual 页渲染画风卡/角色卡与按版本
// 组织的候选组，不再是三选一主视觉 radio。快照形状见 contract
// production.ts 的 visualWorkbench。
const portraitCandidates = () =>
	candidateColors.map((_color, index) => ({
		candidateIndex: index + 1,
		cachePath: `creation-ui/portrait-${index + 1}.png`,
		source: 'batch' as const,
	}))

const chapters = [
	{ chapterId: 'one', status: 'waiting', priority: true },
	{ chapterId: 'two', status: 'waiting', priority: false },
] as const

const workbench: NonNullable<ProductionSnapshot['visual']> = {
	cards: [
		{ cardId: 'style', kind: 'style', status: 'final', firstChapter: false },
		{
			cardId: 'keeper',
			kind: 'character',
			status: 'draft',
			firstChapter: true,
		},
	],
	gates: { styleFinal: true, firstChapterReady: false },
	style: {
		sourceKind: 'illustration',
		reason: '原作插图带有完整画风，直接沿用为画风参考。',
	},
	groups: [
		{
			cardId: 'keeper',
			costumeId: 'coat',
			characterName: '守塔人',
			costumeName: '旧外套',
			versions: [
				{ version: 1, createdAt: 1, candidates: portraitCandidates() },
			],
		},
	],
	notes: [],
}

const beforeVisual: ProductionSnapshot = {
	workId,
	title: '白塔来信',
	summary: '一封深夜送到灯塔的信。',
	chapterTitles: { one: '灯塔', two: '潮汐' },
	phase: 'confirm-visual',
	status: 'confirm',
	// 第一章已发布过（重制流程：视觉重确认后会重新制作，publish.ts 的
	// republish 路径是产品的真实能力）——书库行据此报 published >= 1，
	// 作品导航的游玩入口自始至终可用，这正是 spec pinned 的基线契约。
	chapters: [{ ...chapters[0], status: 'published' }, chapters[1]],
	spend: { inputTokens: 0, outputTokens: 0, images: 0, referenceCostUsd: null },
	visual: workbench,
}
const producing: ProductionSnapshot = {
	...beforeVisual,
	phase: 'producing',
	status: 'producing',
	chapters: [
		{ ...chapters[0], status: 'producing', step: 'write' },
		chapters[1],
	],
	// 开工后 visual 不退役：后端 workbenchVisual 的卡/版本行持久存在，
	// 快照在第一章开工后照样带工作台（集成测试 m4-series-production 锁定），
	// 创作者在开工后仍可回工作台调整未定稿的卡——放行门同步翻新。
	visual: {
		...workbench,
		cards: workbench.cards.map((card) =>
			card.cardId === 'keeper' ? { ...card, status: 'final' as const } : card,
		),
		gates: { styleFinal: true, firstChapterReady: true },
	},
}
const first: ProductionSnapshot = {
	...producing,
	phase: 'confirm-first',
	status: 'confirm',
	chapters: [
		{
			...chapters[0],
			status: 'published',
			issue: { kind: 'placeholder', count: 1 },
		},
		chapters[1],
	],
}
const blocked: ProductionSnapshot = {
	...first,
	phase: 'producing',
	blockedChapterId: 'two',
	chapters: [
		first.chapters[0],
		{
			...chapters[1],
			issue: {
				kind: 'network',
				detail: '[network] Model connection interrupted',
			},
		},
	],
}
const second: ProductionSnapshot = {
	...first,
	phase: 'producing',
	status: 'producing',
	chapters: [
		first.chapters[0],
		{ ...chapters[1], status: 'producing', step: 'draw' },
	],
}
const finished: ProductionSnapshot = {
	...second,
	phase: 'done',
	status: 'idle',
	chapters: [first.chapters[0], { ...chapters[1], status: 'published' }],
}

const record = (
	seq: number,
	chapterId: string,
	status: 'running' | 'done' | 'failed' | 'cancelled',
	errorKind?: IssueKind,
	detail?: string,
): EventEnvelope => ({
	seq,
	scope: 'work',
	scopeId: workId,
	at: '2026-01-01T08:00:00.000Z',
	event: {
		type: 'production.chapterRecord',
		payload: {
			workId,
			chapterId,
			step: 'write',
			status,
			...(errorKind ? { errorKind } : {}),
			...(detail ? { detail } : {}),
		},
	},
})

type Stage = 'beforeVisual' | 'first' | 'finished'
type ProjectionDriver = {
	calls: Extract<ClientFrame, { type: 'call' }>[]
	publish(stage: Stage): void
}
type TestGlobal = typeof globalThis & { creationProjection: ProjectionDriver }

export async function installProjection(app: ElectronApplication) {
	await app.evaluate(
		({ BrowserWindow, MessageChannelMain }, fixture) => {
			const window = BrowserWindow.getAllWindows()[0]
			const { port1, port2 } = new MessageChannelMain()
			const generation = 100
			let snapshot = fixture.beforeVisual
			let seq = 3
			const persistentEvents = [...fixture.records]
			const calls: ProjectionDriver['calls'] = []
			const sendEvent = (envelope: EventEnvelope) =>
				port1.postMessage({ type: 'event', generation, envelope })
			const publish = (stage: Stage) => {
				snapshot = fixture[stage]
				sendEvent({
					seq: ++seq,
					scope: 'work',
					scopeId: snapshot.workId,
					at: new Date().toISOString(),
					event: { type: 'production.snapshot', payload: snapshot },
				})
			}
			// —— 运行记录投影：第二章执行（wf-two-1）——
			// writeFailed=true：写剧本条目 escalated，摘录带网络错误原文；
			// retryChapter 之后翻成 running。execute 页的状态全部从此推导。
			let writeFailed = true
			const workflowKey = 'chapter:two:wf-two-1'
			const itemKey = 'write:two'
			const subject = {
				chapterId: 'two',
				sceneId: null,
				assetId: null,
				sessionId: null,
				names: [] as string[],
				sourcePath: null,
				ordinal: null,
			}
			const chapterTwoWorkflows = () => {
				const running = !writeFailed
				return [
					{
						workflowKey,
						kind: 'chapter',
						subject,
						attempt: 1,
						status: running ? 'running' : 'attention',
						startedAt: Date.now() - 600000,
						endedAt: null,
						activeMs: 120000,
						usage: null,
						images: 0,
						runCount: 1,
						steps: [
							{
								id: 'write',
								status: running ? 'running' : 'attention',
								done: 0,
								total: 1,
							},
							{ id: 'review', status: 'waiting', done: 0, total: 0 },
							{ id: 'stage', status: 'waiting', done: 0, total: 0 },
							{ id: 'draw', status: 'waiting', done: 0, total: 0 },
						],
					},
				]
			}
			const writeItem = () => ({
				itemKey,
				operation: 'writing.scene-write',
				subject,
				status: writeFailed ? 'attention' : 'running',
				startedAt: Date.now() - 600000,
				endedAt: null,
				activeMs: 120000,
				usage: null,
				attempts: 1,
				reused: false,
				thumbnail: null,
				excerpt: writeFailed ? '无法连接模型服务，请检查网络后重试。' : null,
			})
			const chapterTwoDetail = () => {
				const running = !writeFailed
				return {
					found: true as const,
					summary: chapterTwoWorkflows()[0],
					steps: [
						{
							id: 'write',
							status: running ? 'running' : 'attention',
							startedAt: Date.now() - 600000,
							endedAt: null,
							activeMs: 120000,
							done: 0,
							total: 1,
							items: [writeItem()],
						},
						{
							id: 'review',
							status: 'waiting',
							startedAt: null,
							endedAt: null,
							activeMs: 0,
							done: 0,
							total: 0,
							items: [],
						},
						{
							id: 'stage',
							status: 'waiting',
							startedAt: null,
							endedAt: null,
							activeMs: 0,
							done: 0,
							total: 0,
							items: [],
						},
						{
							id: 'draw',
							status: 'waiting',
							startedAt: null,
							endedAt: null,
							activeMs: 0,
							done: 0,
							total: 0,
							items: [],
						},
					],
				}
			}
			const chapterTwoItem = () => ({
				found: true as const,
				item: writeItem(),
				runs: [
					{
						summary: {
							runId: 'run-write-two-1',
							parentRunId: null,
							workflowId: 'wf-two-1',
							reusedFromRunId: null,
							stage: 'write',
							scopeKey: 'chapter:two',
							chapterId: 'two',
							sceneId: null,
							assetId: null,
							promptId: 'writing.scene-write',
							promptVersion: 1,
							role: 'writing',
							model: 'offline-writing',
							status: writeFailed ? 'escalated' : 'running',
							reason: writeFailed ? 'network' : null,
							startedAt: Date.now() - 600000,
							endedAt: null,
							usage: null,
							unresolvedCount: 0,
						},
						stats: {
							turns: 1,
							toolCalls: 0,
							verifyAttempts: 0,
							verifyRejections: 0,
							compactions: 0,
							retries: 0,
						},
						events: writeFailed
							? [
									{
										seq: 1,
										kind: 'error' as const,
										at: Date.now() - 590000,
										payload: {
											message: '[network] Model connection interrupted',
										},
									},
								]
							: [],
						...(writeFailed
							? {
									result: {
										error: '[network] Model connection interrupted',
									},
								}
							: {}),
					},
				],
				images: [],
				sourceImage: null,
				currentImage: null,
			})
			;(globalThis as TestGlobal).creationProjection = { calls, publish }
			port1.on('message', ({ data }: { data: ClientFrame }) => {
				if (data.type !== 'call') return
				calls.push(data)
				const base = { generation, requestId: data.requestId }
				function respond(result: unknown) {
					port1.postMessage({ ...base, type: 'result', result })
				}
				switch (data.command) {
					case 'library.list':
						respond({
							works: [
								{
									workId: snapshot.workId,
									title: snapshot.title ?? '白塔来信',
									published: snapshot.chapters.filter(
										(chapter) => chapter.status === 'published',
									).length,
									chapters: snapshot.chapters.length,
									project: {
										directory: '/projects/fog-sea',
										seriesId: 'ser-1',
										seriesTitle: '雾海纪行',
										volumeId: 'v1',
										volumeTitle: '灯塔卷',
										volumeIndex: 1,
									},
									reviewPending: false,
									imported: false,
									lastActivityAt: Date.now(),
								},
							],
							unreadable: [],
						})
						break
					case 'production.getQueue':
						respond({ active: null, queued: [], inactive: [] })
						break
					case 'production.get':
						respond(snapshot)
						break
					// 视觉设定工作台命令（task 06）：第一章主要角色卡定稿使
					// firstChapterReady 成立，第一章自动开工——快照切到 producing，
					// 与后端 afterCardFinalized 的放行同一条路径。画风卡定稿（或
					// 重开/重画/恢复）不改变投影的相位，回应当前快照。
					case 'production.finalizeCard': {
						const input =
							data.payload as CommandInput<'production.finalizeCard'>
						const styleFinal = snapshot.visual?.cards.some(
							(card) => card.cardId === 'style' && card.status === 'final',
						)
						const characterCard = snapshot.visual?.cards.find(
							(card) =>
								card.cardId === input.cardId && card.kind === 'character',
						)
						if (characterCard && styleFinal) snapshot = fixture.producing
						respond(snapshot)
						break
					}
					case 'production.reopenCard':
					case 'production.redrawCandidates':
					case 'production.restoreVersion':
						respond(snapshot)
						break
					case 'production.continue':
						snapshot =
							snapshot.phase === 'confirm-first'
								? fixture.blocked
								: fixture.second
						respond(snapshot)
						break
					case 'production.retryChapter': {
						snapshot = fixture.second
						writeFailed = false
						respond(snapshot)
						const liveEvent = { ...fixture.live, seq: ++seq }
						persistentEvents.push(liveEvent)
						sendEvent(liveEvent)
						break
					}
					case 'production.stop':
						snapshot = {
							...fixture.second,
							status: 'stopped',
							chapters: [fixture.second.chapters[0], fixture.waiting],
						}
						respond({
							workId: snapshot.workId,
							mode: 'immediate',
							cancelledQueued: 0,
							abortedRunning: 1,
						})
						break
					case 'events.list':
						respond({ events: persistentEvents, gap: false, snapshot: null })
						break
					// 运行记录页的三条只读命令：投影第二章的执行——
					// 写剧本条目先因网络错误失败（needs attention），retryChapter 之后
					// 同一条目翻成进行中（实时事件驱动列表刷新）。步骤条带上
					// write/review/stage/draw 四步，其余的步没有开始。
					case 'agentTrace.workflows': {
						respond({ workflows: chapterTwoWorkflows() })
						break
					}
					case 'agentTrace.workflow': {
						const key = (data.payload as { workflowKey?: string }).workflowKey
						respond(key === workflowKey ? chapterTwoDetail() : { found: false })
						break
					}
					case 'agentTrace.item': {
						const input = data.payload as {
							workflowKey?: string
							itemKey?: string
						}
						respond(
							input.workflowKey === workflowKey && input.itemKey === itemKey
								? chapterTwoItem()
								: { found: false },
						)
						break
					}
					case 'production.playerChapter': {
						const chapterId =
							(data.payload as CommandInput<'production.playerChapter'>)
								.chapterId ?? 'one'
						const title = chapterId === 'two' ? '潮汐' : '灯塔'
						respond({
							linked: false,
							chapters: snapshot.chapters.map((chapter) => ({
								chapterId: chapter.chapterId,
								title: chapter.chapterId === 'two' ? '潮汐' : '灯塔',
								published: chapter.status === 'published',
								progress: chapter.status,
							})),
							script: `scene ${title}\nsource p0001\n@bg room/night\n: ${title}的第一句。 #0001\n: ${title}的下一句。 #0002\n\nscene ${title} · 夜谈\nsource p0002\n@bg room/day\n@show keeper/coat/neutral center\n: 灯塔下的潮声。 #0003\n`,
							chapter: {
								formatVersion: 1,
								chapterId,
								title,
								paragraphIds: ['p0001', 'p0002'],
								sceneIds: ['aaaabbbb', 'ccccdddd'],
								cg: [],
							},
							registry: {
								formatVersion: 1,
								entries: [
									{
										id: 'room/night',
										type: 'location',
										path: 'creation-ui/visual-1.png',
										status: 'drawn',
										aliases: [],
									},
									{
										id: 'room/day',
										type: 'location',
										path: 'creation-ui/visual-2.png',
										status: 'drawn',
										aliases: [],
									},
									{
										id: 'keeper/coat/neutral',
										type: 'character',
										path: 'creation-ui/portrait-1.png',
										status: 'drawn',
										aliases: [],
									},
								],
							},
							speakers: [],
							speakerNames: {},
							customMarks: {},
						})
						break
					}
					// The production page mounts ModelPreflightNotice, which calls
					// config.preflight on entry. The projection models a fully working
					// setup, so every role resolves clean and the banner stays hidden —
					// the preflight wire shape is validated end-to-end in
					// m0-settings.spec.ts against the real backend.
					case 'config.preflight':
						respond({ roles: [], ok: true })
						break
					case 'config.get':
						port1.postMessage({
							...base,
							type: 'error',
							error: { code: 'unsupported', message: 'Test projection' },
						})
						break
					case 'usage.list':
						respond({
							records: [],
							staleAssets: [
								{ workId: fixture.workId, assetKey: 'keeper/coat' },
								{ workId: fixture.workId, assetKey: 'lighthouse/dusk' },
							],
							unreadableProjects: [],
						})
						break
					case 'production.resolveAsset':
						respond({ cachePath: 'creation-ui/visual-1.png' })
						break
					case 'bible.get':
						respond({
							revision: 1,
							characters: [
								{
									id: 'keeper',
									name: '守塔人',
									costumes: [{ id: 'coat', description: '旧外套' }],
									expressions: [],
								},
							],
							locations: [
								{
									id: 'lighthouse',
									name: '灯塔',
									variants: [{ id: 'dusk', description: '黄昏' }],
								},
							],
							relations: [],
							timeline: [],
							foreshadowing: [],
							styles: [],
							glossary: [],
							proposalIds: [],
							proposalActions: {},
						})
						break
					default:
						throw new Error(`Unexpected command: ${data.command}`)
				}
			})
			port1.start()
			window.webContents.postMessage('novelive:port', generation, [port2])
			window.webContents.send('novelive:ready', { generation })
		},
		{
			workId,
			beforeVisual,
			producing,
			first,
			blocked,
			second,
			finished,
			waiting: chapters[1],
			records: [
				record(1, 'one', 'done'),
				record(
					2,
					'two',
					'failed',
					'network',
					'[network] Model connection interrupted',
				),
				{
					...record(3, 'two', 'done'),
					scopeId: 'other-work',
				},
			],
			live: record(0, 'two', 'running'),
		},
	)
	return {
		publish: (stage: Stage) =>
			app.evaluate(
				(_electron, value) =>
					(globalThis as TestGlobal).creationProjection.publish(value),
				stage,
			),
		calls: (command: string) =>
			app.evaluate(
				(_electron, value) =>
					(globalThis as TestGlobal).creationProjection.calls
						.filter((call) => call.command === value)
						.map((call) => call.payload),
				command,
			),
	}
}
