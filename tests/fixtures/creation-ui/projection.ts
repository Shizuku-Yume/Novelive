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
// 视觉设定工作台（task 06）：快照 visual 带画风卡/角色卡与按版本组织的
// 候选组，不再是三选一主视觉 radio。快照形状见 contract production.ts
// 的 visualWorkbench 与 .workflow/evidence/visual-direction/task06/contract.md。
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
		// 画风卡开局已定稿（finalizeCard 写 finalized_at）：本作沿用原作
		// 插图的画风参考，准备阶段自动定稿语义等价于创作者早已定稿。
		{
			cardId: 'style',
			kind: 'style',
			status: 'final',
			firstChapter: false,
			finalizedAt: 1,
		},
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
	// 准备完成、在工作台等待定稿的作品没有 confirm-visual 相位（task 06：
	// 章节行只在放行门成立的那一刻提交并当场恢复，相位永不停在
	// confirm-visual）。scheduler/chapter/snapshot.ts 的 phaseOf：确认原因
	// 不在、章节任务行尚未提交时作品报 ['preview', 'idle']——等待定稿
	// 就是准备做完后的 preview 闲置态，概览页/制作页的工作台入口只认
	// visual != null && !gates.firstChapterReady，与相位无关。
	phase: 'preview',
	status: 'idle',
	// 第一章已发布过（重制流程：视觉重确认后会重新制作，publish.ts 的
	// republish 路径是产品的真实能力）——书库行据此报 published >= 1，
	// 作品导航的游玩入口自始至终可用，这正是 spec pinned 的基线契约。
	chapters: [{ ...chapters[0], status: 'published' }, chapters[1]],
	spend: { inputTokens: 0, outputTokens: 0, images: 0, referenceCostUsd: null },
	// 准备状态一旦跑过就持久化在 project.db 并随快照透出（session.ts 的
	// snapshot() 只在 persisted 缺失且没有阶段行时才省略该字段）——等待
	// 定稿的作品 preparation 是 done。缺了它 productionPrimaryAction 会把
	// preview 相位当成「还没开始准备」而亮出开始制作按钮，那不是一部
	// 准备做完、只差定稿的作品该有的样子。
	preparation: {
		status: 'done',
		stages: (
			[
				['preview', 2],
				['synthesis', 1],
				['screening', 3],
				['candidates', 3],
			] as const
		).map(([id, total]) => ({
			id,
			status: 'done' as const,
			done: total,
			total,
			failures: 0,
			startedAt: 1,
			endedAt: 2,
			spend: {
				inputTokens: 0,
				outputTokens: 0,
				images: 0,
				referenceCostUsd: null,
			},
		})),
		updatedAt: 2,
	},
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
			card.cardId === 'keeper'
				? { ...card, status: 'final' as const, finalizedAt: 2 }
				: card,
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
			// 工作台卡状态是投影里的可变真相：finalize/reopen 命令改写它，
			// 相位与章节行仍由快照基底（fixture 的各阶段）承担。publish(stage)
			// 是测试驱动把世界整体拨到某阶段——卡状态随之重置成该阶段的
			// visual，之后命令 mutation 在其上累积。gates 每次从卡状态重算
			// （后端 readWorkbenchState 同一份判定：画风定稿且全部第一章
			// 主要角色定稿时 firstChapterReady 成立），绝不手写。
			type VisualState = NonNullable<ProductionSnapshot['visual']>
			const cloneVisual = (visual: VisualState): VisualState =>
				JSON.parse(JSON.stringify(visual)) as VisualState
			const recomputeGates = (visual: VisualState) => {
				const styleFinal = visual.cards.some(
					(card) => card.kind === 'style' && card.status === 'final',
				)
				const characterPending = visual.cards.some(
					(card) =>
						card.kind === 'character' &&
						card.firstChapter &&
						card.status !== 'final',
				)
				visual.gates = {
					styleFinal,
					firstChapterReady: styleFinal && !characterPending,
				}
			}
			let visual = cloneVisual(fixture.beforeVisual.visual as VisualState)
			const serve = () => ({ ...snapshot, visual })
			const publish = (stage: Stage) => {
				snapshot = fixture[stage]
				visual = cloneVisual(fixture[stage].visual as VisualState)
				sendEvent({
					seq: ++seq,
					scope: 'work',
					scopeId: snapshot.workId,
					at: new Date().toISOString(),
					event: { type: 'production.snapshot', payload: serve() },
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
						respond(serve())
						break
					// 视觉设定工作台命令（task 06）：定稿把卡转 final，使
					// firstChapterReady 由 false 翻 true 的那次定稿触发第一章开工
					// ——章节行在放行门成立的那一刻提交，快照基底切到 producing，
					// 与后端 afterCardFinalized 的放行同一条路径（开工后重开卡
					// 不回笼：相位与章节行不动，只有 visual 卡状态与放行门翻新）。
					// 重复定稿幂等：卡已 final 时什么也不翻。
					case 'production.finalizeCard': {
						const input =
							data.payload as CommandInput<'production.finalizeCard'>
						const card = visual.cards.find(
							(entry) => entry.cardId === input.cardId,
						)
						if (card) {
							const wasReady = visual.gates.firstChapterReady
							card.status = 'final'
							card.finalizedAt = Date.now()
							recomputeGates(visual)
							if (
								!wasReady &&
								visual.gates.firstChapterReady &&
								snapshot.phase === 'preview'
							)
								snapshot = fixture.producing
						}
						respond(serve())
						break
					}
					// 重开：卡回草稿；画风卡重开连锁全部角色卡回草稿（契约 §3
					// 「整批重画」的受控入口），放行门随之翻新。已开工的制作不停——
					// 已放行的图不回笼，只有尚未开工的图重新等待（s2 逐图门禁
					// 每次重读卡状态），所以这里绝不回退快照基底的相位。
					case 'production.reopenCard': {
						const input = data.payload as CommandInput<'production.reopenCard'>
						const card = visual.cards.find(
							(entry) => entry.cardId === input.cardId,
						)
						if (card) {
							card.status = 'draft'
							delete card.finalizedAt
							if (card.kind === 'style')
								for (const entry of visual.cards)
									if (entry.kind === 'character') {
										entry.status = 'draft'
										delete entry.finalizedAt
									}
							recomputeGates(visual)
						}
						respond(serve())
						break
					}
					case 'production.redrawCandidates':
					case 'production.restoreVersion':
						respond(serve())
						break
					// 裁图索引投影（契约 03）：守塔人从多人插图裁出的全身/脸部
					// 裁图各一条，multiPerson 如实标记——角色卡的插图来源判定、
					// 换一张面板都读这份索引。reference-N.png 与 bible.get 的
					// references 路径同一份缓存副本（spec 写进 userData 缓存的
					// creation-ui/ 前缀下）。
					case 'production.listCharacterCrops':
						respond({
							crops: [
								{
									cropId: 'crop-keeper-full',
									characterId: 'keeper',
									characterName: '守塔人',
									slot: 'full',
									illustrationId: 'cover',
									illustrationLabel: '封面',
									multiPerson: true,
									cachePath: 'creation-ui/reference-1.png',
								},
								{
									cropId: 'crop-keeper-face',
									characterId: 'keeper',
									characterName: '守塔人',
									slot: 'face',
									illustrationId: 'cover',
									illustrationLabel: '封面',
									multiPerson: true,
									cachePath: 'creation-ui/reference-2.png',
								},
							],
						})
						break
					// 作品设置快照投影（自动定稿开关的读取基线）：editor.snapshot
					// 的契约形状 = chapter 快照 + settings 整份 + settingsRevision。
					// settings 是 workSettingsSchema 的全必填形状（缺省值如实填：
					// autoFinalize 关、confirmFirstChapter 开），与作品设置抽屉
					// 同一份初值；chapter 行给第一章的空快照（工作台只读 settings，
					// 章节字段没人消费，但 schema 必填就得给真形状）。
					case 'editor.snapshot':
						respond({
							chapter: {
								workId: fixture.workId,
								chapterId: 'one',
								revision: '1',
								title: '灯塔',
								paragraphs: [],
								scenes: [],
								markSuggestions: [],
							},
							settings: {
								adaptation: 'faithful',
								stagingDensity: 'standard',
								requirements: '',
								rules: [],
								chapterRules: {},
								fidelityReview: true,
								styleReview: true,
								autoFinalize: false,
								confirmFirstChapter: true,
								customMarks: {},
								outputResolution: '2K',
							},
							settingsRevision: '1',
							undoLines: [],
						})
						break
					case 'work.saveSettings': {
						// 整份乐观写回的契约输出 = 新 revision + 写进去的 settings
						// 整份（workSettingsSchema 全必填——echo 调用方提交的内容，
						// 与后端持久化后回读同一份语义）。
						const input = data.payload as {
							settings?: Record<string, unknown>
						}
						respond({ revision: '2', settings: input.settings })
						break
					}
					case 'production.setCharacterReference':
					case 'production.removeCharacterReference':
					case 'production.uploadCharacterReference':
						respond({
							references: [
								{
									path: 'creation-ui/reference-1.png',
									description: '全身参考（裁自插图 cover）',
								},
								{
									path: 'creation-ui/reference-2.png',
									description: '脸部参考（裁自插图 cover）',
								},
							],
						})
						break
					// 画风库列表投影：本作画风来源是插图（不在画风库），
					// 列表为空——画风卡的「在画风库中编辑」链接不渲染，
					// 与测试作品的设定一致。
					case 'styleLibrary.list':
						respond({ styles: [] })
						break
					case 'production.continue':
						snapshot =
							snapshot.phase === 'confirm-first'
								? fixture.blocked
								: fixture.second
						respond(serve())
						break
					case 'production.retryChapter': {
						snapshot = fixture.second
						writeFailed = false
						respond(serve())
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
					// 设定集投影：工作台角色卡读 bible 的 references（全身/脸部
					// 参考的换一张/删除数据源，契约 §4 修订——references 不进
					// visual 快照）、appearance 外形卡字段与 figure 人物标签。
					// references 顺序是硬契约（writeCropReferences：全身必须第一、
					// 脸部第二——出图管线拿 references[0] 当身份参考）；路径指向
					// 各 spec 写进 userData 缓存的 creation-ui/reference-N.png，
					// 与候选 cachePath 同一份可服务副本语义。description 沿用后端
					// 写入格式「全身参考（裁自插图 …）」。appearance 填满三类字段：
					// 描述句是原文事实，锚点/主色是插图看得见的细节——工作台按
					// 字段标明来自插图还是原文时需要两类都有得渲染。
					case 'bible.get':
						respond({
							revision: 1,
							characters: [
								{
									id: 'keeper',
									status: 'confirmed',
									name: '守塔人',
									aliases: ['老人'],
									major: true,
									firstSeenChapter: 'one',
									figure: { gender: 'male', age: 'elder' },
									appearance: {
										description: '原文只写他背微驼、嗓音低，插图之外不添细节。',
										anchorFeatures: [
											'花白短发',
											'海风刻出的深皱纹',
											'旧铜钥匙串',
										],
										keyColors: {
											hair: '灰白',
											eyes: '深灰',
											clothing: '褪色海军蓝',
										},
									},
									costumes: [{ id: 'coat', description: '旧外套' }],
									expressions: [],
									references: [
										{
											path: 'creation-ui/reference-1.png',
											description: '全身参考（裁自插图 cover）',
										},
										{
											path: 'creation-ui/reference-2.png',
											description: '脸部参考（裁自插图 cover）',
										},
									],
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
						// 未建模的命令按错误帧应答而不是抛出：port 消息回调里的
						// 未捕获异常会杀掉整个 Electron 主进程（应用当场退出，
						// 渲染端既等不到响应也再不能跑——表现就是点击永久挂起）。
						// 错误帧让调用方走自己的失败路径（工作台/设置各自降级），
						// 测试里仍然能一眼看见哪条命令缺了投影（调用方 console.error）。
						port1.postMessage({
							...base,
							type: 'error',
							error: {
								code: 'unsupported',
								message: `Test projection: unexpected command ${data.command}`,
							},
						})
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
