import type {
	BibleAssetsListOutput,
	CommandOutput,
	CrewOverviewDto,
	CrewProposalDto,
	CrewQueueSnapshotDto,
	CrewRoleDto,
	MaskedConfig,
	MemberModelBindingDto,
	RoleRuleDto,
	RoleSummaryDto,
	SessionEntryDto,
	SessionSummaryDto,
	UiCardDto,
	WorkflowPlanDto,
	WorkSettingsV2,
} from '@novelive/creator/contract'

export const WORK_RUNNING = '11111111-1111-4111-8111-111111111111'
export const WORK_WAITING = '22222222-2222-4222-8222-222222222222'
export const WORK_QUEUED = '33333333-3333-4333-8333-333333333333'
export const WORK_PAUSED = '44444444-4444-4444-8444-444444444444'
export const WORK_ATTENTION = '55555555-5555-4555-8555-555555555555'
export const WORK_DONE = '66666666-6666-4666-8666-666666666666'

export const VOLUME_ID = 'vol01'
export const PROJECT_DIR = '/tmp/novelive-crew-ui-project'
export const BASE_TS = 1_765_400_000_000

export type LibraryListOutput = CommandOutput<'library.list'>
export type ChapterChainOutput = CommandOutput<'workflow.chapter.chain'>
export type EditorSnapshotOutput = CommandOutput<'editor.snapshot'>

export interface WorkCrewState {
	overview: CrewOverviewDto
	sessions: SessionSummaryDto[]
	entriesBySession: Record<string, SessionEntryDto[]>
	proposalsBySession: Record<string, CrewProposalDto[]>
	rules: RoleRuleDto[]
	memberBindings: MemberModelBindingDto[]
	workSettingsRevision: string
	workSettings: WorkSettingsV2
	workflowPlan: WorkflowPlanDto
	bibleAssets: BibleAssetsListOutput
	chainsByChapter: Record<string, ChapterChainOutput>
}

export interface CrewProjectionFixture {
	baseTs: number
	primaryWorkId: string
	config: MaskedConfig
	library: LibraryListOutput
	crewQueue: CrewQueueSnapshotDto
	works: Record<string, WorkCrewState>
	editorSnapshot: EditorSnapshotOutput
}

function makeProjectMeta(volumeIndex: number, volumeTitle: string) {
	return {
		directory: PROJECT_DIR,
		seriesId: 'series-tide',
		seriesTitle: '雾港物语',
		volumeId: VOLUME_ID,
		volumeTitle,
		volumeIndex,
	}
}

function makeRoleSummaries(
	overrides: Partial<Record<CrewRoleDto, Partial<RoleSummaryDto>>> = {},
): RoleSummaryDto[] {
	const roles: CrewRoleDto[] = [
		'producer',
		'archivist',
		'writer',
		'reviewer',
		'director',
		'painter',
		'art_supervisor',
	]
	return roles.map((role) => ({
		role,
		status: 'idle',
		activeSessionId: null,
		activeCount: 0,
		pendingConfirmCount: 0,
		...overrides[role],
	}))
}

function makeMemberBindings(): MemberModelBindingDto[] {
	return [
		{
			role: 'producer',
			binding: null,
			effectiveBinding: 'main',
			overridden: false,
		},
		{
			role: 'archivist',
			binding: null,
			effectiveBinding: 'fast',
			overridden: false,
		},
		{
			role: 'writer',
			binding: null,
			effectiveBinding: 'writing',
			overridden: false,
		},
		{
			role: 'reviewer',
			binding: null,
			effectiveBinding: 'main',
			overridden: false,
		},
		{
			role: 'director',
			binding: null,
			effectiveBinding: 'main',
			overridden: false,
		},
		{
			role: 'painter',
			binding: null,
			effectiveBinding: 'main',
			overridden: false,
		},
		{
			role: 'painterVariant',
			binding: null,
			effectiveBinding: 'fast',
			overridden: false,
		},
		{
			role: 'art_supervisor',
			binding: null,
			effectiveBinding: 'visual',
			overridden: false,
		},
	]
}

function makeDefaultWorkflowPlan(workId: string): WorkflowPlanDto {
	return {
		workId,
		volumeId: VOLUME_ID,
		preset: 'default',
		batchingMode: 'chapter_by_chapter',
		planRevision: 'fixture-v1',
		sourceRevisions: [{ scope: 'preset', revision: 'fixture-v1' }],
		manualChecks: {
			outline: true,
			illustrations: true,
			style: true,
			characters: true,
			firstChapter: true,
		},
		clearedGates: ['outline', 'first_chapter_visual'],
		steps: [
			{
				stepId: 'step-write',
				role: 'writer',
				enabled: true,
				gate: 'auto',
				kind: 'chapter_write',
				order: 0,
				dependsOn: [],
				requiredInputs: ['source', 'bible', 'context', 'rules'],
				capabilities: ['write_script'],
				outputs: ['script'],
				completion: 'validated_script_written',
				autoAccept: true,
				modelBinding: null,
				failurePolicy: 'stop_and_wait',
				allowedFailurePolicies: ['stop_and_wait'],
				pauseAfter: false,
				maxRetries: 2,
				maxReviewRounds: 3,
				batchingMode: 'chapter_by_chapter',
				sourceScope: 'preset',
			},
			{
				stepId: 'step-review',
				role: 'reviewer',
				enabled: true,
				gate: 'auto',
				kind: 'chapter_review',
				order: 1,
				dependsOn: ['step-write'],
				requiredInputs: ['source', 'script'],
				capabilities: ['review_submit'],
				outputs: ['verdict'],
				completion: 'explicit_review_verdict',
				autoAccept: true,
				modelBinding: null,
				failurePolicy: 'stop_and_wait',
				allowedFailurePolicies: ['stop_and_wait'],
				pauseAfter: false,
				maxRetries: 2,
				maxReviewRounds: 3,
				batchingMode: 'chapter_by_chapter',
				sourceScope: 'preset',
			},
			{
				stepId: 'step-direct',
				role: 'director',
				enabled: true,
				gate: 'auto',
				kind: 'chapter_direct',
				order: 2,
				dependsOn: ['step-write'],
				requiredInputs: ['script', 'bible', 'assets'],
				capabilities: ['art_direct'],
				outputs: ['staging', 'asset_list'],
				completion: 'staging_and_assets_written',
				autoAccept: true,
				modelBinding: null,
				failurePolicy: 'stop_and_wait',
				allowedFailurePolicies: ['stop_and_wait'],
				pauseAfter: false,
				maxRetries: 2,
				maxReviewRounds: 3,
				batchingMode: 'chapter_by_chapter',
				sourceScope: 'preset',
			},
			{
				stepId: 'step-paint',
				role: 'painter',
				enabled: true,
				gate: 'auto',
				kind: 'chapter_paint',
				order: 3,
				dependsOn: ['step-direct'],
				requiredInputs: ['asset_list', 'style', 'references'],
				capabilities: ['art_paint'],
				outputs: ['images'],
				completion: 'each_image_delivered',
				autoAccept: true,
				modelBinding: null,
				failurePolicy: 'stop_and_wait',
				allowedFailurePolicies: ['stop_and_wait', 'use_placeholder'],
				pauseAfter: false,
				maxRetries: 3,
				maxReviewRounds: 2,
				batchingMode: 'chapter_by_chapter',
				sourceScope: 'preset',
			},
			{
				stepId: 'step-inspect',
				role: 'art_supervisor',
				enabled: true,
				gate: 'manual',
				kind: 'chapter_inspect',
				order: 4,
				dependsOn: ['step-paint'],
				requiredInputs: ['images', 'references'],
				capabilities: ['vision', 'art_inspect'],
				outputs: ['inspection'],
				completion: 'all_targets_inspected',
				autoAccept: false,
				modelBinding: null,
				failurePolicy: 'stop_and_wait',
				allowedFailurePolicies: ['stop_and_wait'],
				pauseAfter: true,
				maxRetries: 3,
				maxReviewRounds: 2,
				batchingMode: 'chapter_by_chapter',
				sourceScope: 'preset',
			},
		],
	}
}

function makeDefaultWorkSettings(): WorkSettingsV2 {
	return {
		adaptation: 'balanced',
		stagingDensity: 'standard',
		requirements: '保留海雾港口的克制氛围，人物对话简洁留白。',
		language: 'zh-CN',
		outputResolution: '2K',
		accent: '#3d5470',
		accentSource: 'manual',
		customMarks: {
			whisper: { css: 'opacity: 0.78; font-style: italic;', perChar: false },
		},
		workflowPreset: 'default',
		batchingMode: 'chapter_by_chapter',
		fidelityReview: true,
		styleReview: true,
	}
}

function makeBibleAssets(workId: string): BibleAssetsListOutput {
	return {
		workId,
		volumeId: VOLUME_ID,
		nextCursor: null,
		conflicts: [],
		bible: {
			character: [
				{
					id: 'lin',
					status: 'confirmed',
					name: '凛',
					aliases: ['守塔人'],
					identity: '灯塔值守员',
					appearance: {
						description: '深蓝色防水邮差大衣，短发，左腕有旧铜表。',
						anchorFeatures: ['深蓝防水大衣', '左腕旧铜表'],
					},
					personality: '寡言、谨慎，习惯在雾天记录潮位。',
					costumes: [{ id: 'casual', description: '日常深蓝防风大衣' }],
					expressions: [{ id: 'calm', description: '平静微垂眼帘' }],
					voice: {
						samples: [
							{
								paragraphId: 'p0001',
								quote: '雾钟响了三声，渡船不会在这个潮位进港。',
							},
							{
								paragraphId: 'p0002',
								quote: '先把灯箱拨到低档，别惊动码头那边。',
							},
						],
						notes: '低沉平稳，很少提高音量。',
					},
				},
			],
			location: [
				{
					id: 'harbor-dock',
					status: 'confirmed',
					name: '旧港码头',
					description:
						'潮湿石阶与锈蚀铁链构成的渔港尽头；晨雾浓重，远处传来低沉雾笛。',
				},
			],
			relation: [],
			timeline: [],
			foreshadowing: [],
			style: [
				{
					id: 'watercolor-film',
					status: 'confirmed',
					description:
						'水彩胶片：冷灰蓝与暖琥珀灯光，柔和铅笔线稿配合湿水彩晕染',
				},
			],
			glossary: [
				{
					id: 'fog-bell',
					status: 'confirmed',
					original: '雾钟',
					written: '雾钟',
					category: '港口设施',
					note: '港口大雾封航时每隔一刻钟敲响的铜钟。',
				},
			],
		},
		provenance: {
			character: { lin: 'work' },
			location: { 'harbor-dock': 'work' },
			relation: {},
			timeline: {},
			foreshadowing: {},
			style: { 'watercolor-film': 'work' },
			glossary: { 'fog-bell': 'work' },
		},
		assets: [
			{
				assetId: 'lin/casual',
				workId,
				kind: 'character',
				scopeLevel: 'work',
				scopeId: workId,
				baseAssetId: null,
				filePath: 'assets/characters/lin/casual.webp',
				status: 'pending',
				currentContent: null,
				revision: 2,
				provenance: 'work',
				depicts: { characters: ['lin'] },
				updatedAt: BASE_TS - 20_000,
			},
			{
				assetId: 'cg-ch01-arrival',
				workId,
				kind: 'cg',
				scopeLevel: 'work',
				scopeId: workId,
				baseAssetId: null,
				filePath: 'assets/cg/cg-ch01-arrival.webp',
				status: 'drawn',
				currentContent: {
					contentId: 'ver-cg-1',
					path: 'assets/cg/cg-ch01-arrival.webp',
				},
				revision: 1,
				provenance: 'work',
				depicts: { characters: ['lin'], location: 'harbor-dock' },
				updatedAt: BASE_TS - 50_000,
			},
		],
		registry: {
			formatVersion: 1,
			entries: [],
		},
		registryProvenance: {},
	}
}

export function createCrewProjectionFixture(): CrewProjectionFixture {
	const textModel = {
		baseUrl: 'https://relay.invalid/v1',
		apiKeyMasked: '••••' as const,
		format: 'openai-completions' as const,
		compat: 'auto' as const,
		contextWindow: 32000,
	}

	const config: MaskedConfig = {
		theme: 'light',
		language: 'zh-CN',
		projectDir: PROJECT_DIR,
		models: {
			fast: { ...textModel, model: 'offline-crew-fast' },
			main: { ...textModel, model: 'offline-crew-main', inheritFast: false },
			writing: {
				...textModel,
				model: 'offline-crew-writing',
				inheritFast: false,
			},
			visual: {
				...textModel,
				model: 'offline-crew-visual',
				inheritFast: false,
			},
			image: {
				baseUrl: 'https://relay.invalid/v1',
				apiKeyMasked: '••••',
				model: 'offline-crew-image',
				nativeMaxEdge: 1536,
				concurrency: 2,
				retries: 1,
				quality: 'medium',
				postProcess: 'off',
				upscaleTier: 'anime',
			},
		},
		providers: [
			{
				id: 'prov-main',
				name: '测试供应商',
				format: 'openai-completions',
				compat: 'auto',
				baseUrl: 'https://relay.invalid/v1',
				apiKeyMasked: '••••',
				apiKeyLength: 16,
				models: [
					{
						id: 'claude-sonnet',
						name: 'claude-sonnet',
						label: 'Claude Sonnet',
						kind: 'text',
						vision: true,
						contextWindow: 128000,
					},
				],
			},
		],
		assignments: {},
		production: {
			roleModels: {},
			writer: {
				style: '叙述克制，景物描写融入心理节奏。',
				constraints: '避免现代网络用语与多余感叹号。',
				replacements: [
					{
						name: '省略号规范',
						find: '\\.\\.\\.',
						replace: '……',
						enabled: true,
					},
				],
			},
		},
		secretStorage: { protected: true },
	}

	const library: LibraryListOutput = {
		works: [
			{
				workId: WORK_RUNNING,
				title: '雾港守望',
				published: 1,
				chapters: 4,
				project: makeProjectMeta(1, '第一卷 · 雾港'),
				reviewPending: false,
				imported: false,
				lastActivityAt: BASE_TS - 1_000,
			},
			{
				workId: WORK_WAITING,
				title: '潮汐来信',
				published: 0,
				chapters: 3,
				project: makeProjectMeta(2, '第二卷 · 来信'),
				reviewPending: true,
				imported: false,
				lastActivityAt: BASE_TS - 2_000,
			},
			{
				workId: WORK_QUEUED,
				title: '灯塔回声',
				published: 0,
				chapters: 5,
				project: makeProjectMeta(3, '第三卷 · 回声'),
				reviewPending: false,
				imported: false,
				lastActivityAt: BASE_TS - 3_000,
			},
			{
				workId: WORK_PAUSED,
				title: '冬日航线',
				published: 2,
				chapters: 5,
				project: makeProjectMeta(4, '第四卷 · 航线'),
				reviewPending: false,
				imported: false,
				lastActivityAt: BASE_TS - 4_000,
			},
			{
				workId: WORK_ATTENTION,
				title: '钟楼旧影',
				published: 0,
				chapters: 2,
				project: makeProjectMeta(5, '第五卷 · 旧影'),
				reviewPending: false,
				imported: false,
				lastActivityAt: BASE_TS - 5_000,
			},
			{
				workId: WORK_DONE,
				title: '晴空终章',
				published: 3,
				chapters: 3,
				project: makeProjectMeta(6, '第六卷 · 终章'),
				reviewPending: false,
				imported: false,
				lastActivityAt: BASE_TS - 6_000,
			},
		],
		unreadable: [],
	}

	const crewQueue: CrewQueueSnapshotDto = {
		slotState: 'running',
		activeWorkId: WORK_RUNNING,
		entries: [
			{
				workId: WORK_RUNNING,
				title: '雾港守望',
				priority: 100,
				enqueuedAt: BASE_TS - 60_000,
				state: 'running',
				manualStop: false,
				eligible: true,
				blockingItemIds: [],
				resumeRefs: [],
				activeTaskIds: ['chapter-production'],
				revision: 1,
				resumeRequired: false,
				canResume: false,
				productionRequested: true,
				order: 1,
			},
			{
				workId: WORK_WAITING,
				title: '潮汐来信',
				priority: 90,
				enqueuedAt: BASE_TS - 50_000,
				state: 'waiting_confirm',
				manualStop: false,
				eligible: false,
				blockingItemIds: ['outline-review'],
				resumeRefs: [],
				activeTaskIds: [],
				revision: 1,
				resumeRequired: false,
				canResume: false,
				productionRequested: true,
				order: 2,
				reason: '第 1 章视觉定稿待确认',
			},
			{
				workId: WORK_QUEUED,
				title: '灯塔回声',
				priority: 80,
				enqueuedAt: BASE_TS - 40_000,
				state: 'queued',
				manualStop: false,
				eligible: true,
				blockingItemIds: [],
				resumeRefs: [],
				activeTaskIds: [],
				revision: 1,
				resumeRequired: false,
				canResume: false,
				productionRequested: true,
				order: 3,
			},
			{
				workId: WORK_PAUSED,
				title: '冬日航线',
				priority: 70,
				enqueuedAt: BASE_TS - 30_000,
				state: 'paused',
				manualStop: true,
				eligible: false,
				blockingItemIds: [],
				resumeRefs: [],
				activeTaskIds: [],
				revision: 1,
				resumeRequired: false,
				canResume: true,
				productionRequested: true,
				order: 4,
			},
			{
				workId: WORK_ATTENTION,
				title: '钟楼旧影',
				priority: 60,
				enqueuedAt: BASE_TS - 20_000,
				state: 'needs_attention',
				manualStop: false,
				eligible: false,
				blockingItemIds: [],
				resumeRefs: [],
				activeTaskIds: [],
				revision: 1,
				resumeRequired: false,
				canResume: false,
				productionRequested: true,
				order: 5,
				reason: '部分立绘参考缺失',
			},
			{
				workId: WORK_DONE,
				title: '晴空终章',
				priority: 10,
				enqueuedAt: BASE_TS - 10_000,
				state: 'done',
				manualStop: false,
				eligible: false,
				blockingItemIds: [],
				resumeRefs: [],
				activeTaskIds: [],
				revision: 1,
				resumeRequired: false,
				canResume: false,
				productionRequested: false,
				order: 6,
			},
		],
	}

	const sessProducerMain: SessionSummaryDto = {
		sessionId: 'sess-producer-main',
		workId: WORK_RUNNING,
		role: 'producer',
		anchorKind: 'work',
		anchorId: WORK_RUNNING,
		linkedSessionId: null,
		title: '作品主线调度',
		status: 'waiting_confirm',
		origin: 'user',
		steered: false,
		createdAt: BASE_TS - 120_000,
		updatedAt: BASE_TS - 2_000,
		lastTextPreview: '等待确认第 2 章开头重做提案',
		pendingConfirmCount: 1,
	}

	const sessArchivistVol01: SessionSummaryDto = {
		sessionId: 'sess-archivist-vol01',
		workId: WORK_RUNNING,
		role: 'archivist',
		anchorKind: 'volume',
		anchorId: VOLUME_ID,
		linkedSessionId: null,
		title: '第一卷设定整理',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 110_000,
		updatedAt: BASE_TS - 90_000,
		lastTextPreview: '已完成角色、地点与术语表核对',
		pendingConfirmCount: 0,
	}

	const sessWriterCh01: SessionSummaryDto = {
		sessionId: 'sess-writer-ch01',
		workId: WORK_RUNNING,
		role: 'writer',
		anchorKind: 'chapter',
		anchorId: 'ch01',
		linkedSessionId: null,
		title: '第 1 章 · 潮汐与灯塔',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 100_000,
		updatedAt: BASE_TS - 80_000,
		lastTextPreview: '第 1 章剧本已定稿并发布',
		pendingConfirmCount: 0,
	}

	const sessWriterCh02: SessionSummaryDto = {
		sessionId: 'sess-writer-ch02',
		workId: WORK_RUNNING,
		role: 'writer',
		anchorKind: 'chapter',
		anchorId: 'ch02',
		linkedSessionId: null,
		title: '第 2 章 · 海雾中的邮差',
		status: 'running',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 40_000,
		updatedAt: BASE_TS - 5_000,
		lastTextPreview: '正在起草第 2 章第 2 场对白',
		pendingConfirmCount: 0,
	}

	const sessReviewerCh01: SessionSummaryDto = {
		sessionId: 'sess-reviewer-ch01',
		workId: WORK_RUNNING,
		role: 'reviewer',
		anchorKind: 'chapter',
		anchorId: 'ch01',
		linkedSessionId: 'sess-writer-ch01',
		title: '第 1 章审稿',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 75_000,
		updatedAt: BASE_TS - 70_000,
		lastTextPreview: '忠实度与连贯性审查通过',
		pendingConfirmCount: 0,
	}

	const sessDirectorCh01: SessionSummaryDto = {
		sessionId: 'sess-director-ch01',
		workId: WORK_RUNNING,
		role: 'director',
		anchorKind: 'chapter',
		anchorId: 'ch01',
		linkedSessionId: 'sess-writer-ch01',
		title: '第 1 章演出调度',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 68_000,
		updatedAt: BASE_TS - 60_000,
		lastTextPreview: '已完成 4 个镜头与素材清单',
		pendingConfirmCount: 0,
	}

	const sessPainterStyle: SessionSummaryDto = {
		sessionId: 'sess-painter-style',
		workId: WORK_RUNNING,
		role: 'painter',
		anchorKind: 'style',
		anchorId: 'watercolor-film',
		linkedSessionId: null,
		title: '画风 · 水彩胶片',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 95_000,
		updatedAt: BASE_TS - 85_000,
		lastTextPreview: '水彩胶片样张已定稿',
		pendingConfirmCount: 0,
	}

	const sessPainterCharLin: SessionSummaryDto = {
		sessionId: 'sess-painter-char-lin',
		workId: WORK_RUNNING,
		role: 'painter',
		anchorKind: 'character',
		anchorId: 'lin/casual',
		linkedSessionId: null,
		title: '角色 · 凛（防风大衣）',
		status: 'running',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 35_000,
		updatedAt: BASE_TS - 1_500,
		lastTextPreview: '正在绘制凛的日常立绘第 2 批候选图',
		pendingConfirmCount: 0,
	}

	const sessPainterLocDock: SessionSummaryDto = {
		sessionId: 'sess-painter-loc-dock',
		workId: WORK_RUNNING,
		role: 'painter',
		anchorKind: 'location',
		anchorId: 'harbor-dock',
		linkedSessionId: null,
		title: '地点 · 旧港码头',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 58_000,
		updatedAt: BASE_TS - 52_000,
		lastTextPreview: '旧港码头晨雾背景已通过监修',
		pendingConfirmCount: 0,
	}

	const sessPainterCgCh01: SessionSummaryDto = {
		sessionId: 'sess-painter-cg-ch01',
		workId: WORK_RUNNING,
		role: 'painter',
		anchorKind: 'cg',
		anchorId: 'cg-ch01-arrival',
		linkedSessionId: null,
		title: 'CG · 码头重逢',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 55_000,
		updatedAt: BASE_TS - 48_000,
		lastTextPreview: '第 1 章 CG 已采纳',
		pendingConfirmCount: 0,
	}

	const sessSupCharLin: SessionSummaryDto = {
		sessionId: 'sess-sup-char-lin',
		workId: WORK_RUNNING,
		role: 'art_supervisor',
		anchorKind: 'character',
		anchorId: 'lin/casual',
		linkedSessionId: 'sess-painter-char-lin',
		title: '监修 · 凛（防风大衣）',
		status: 'idle',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 30_000,
		updatedAt: BASE_TS - 15_000,
		lastTextPreview: '等待画师提交新一轮立绘候选',
		pendingConfirmCount: 0,
	}

	const sessSupCgCh01: SessionSummaryDto = {
		sessionId: 'sess-sup-cg-ch01',
		workId: WORK_RUNNING,
		role: 'art_supervisor',
		anchorKind: 'cg',
		anchorId: 'cg-ch01-arrival',
		linkedSessionId: 'sess-painter-cg-ch01',
		title: '监修 · 码头重逢',
		status: 'done',
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 47_000,
		updatedAt: BASE_TS - 46_000,
		lastTextPreview: '构图与角色造型一致，监修通过',
		pendingConfirmCount: 0,
	}

	const toolProgressCard: UiCardDto = {
		cardId: 'card-tool-progress',
		kind: 'tool_progress',
		status: 'success',
		title: '已完成第 1 章全链路核对',
		summary: '剧本、审稿、导演与码头 CG 均已就绪，可随时预览或导出。',
		fields: [
			{ label: '当前章节', value: '第 1 章 · 潮汐与灯塔' },
			{ label: '已完成素材', value: '2 / 3 项' },
		],
		badges: ['流程正常'],
	}

	const reviewCard: UiCardDto = {
		cardId: 'card-review-ch01',
		kind: 'review',
		status: 'success',
		title: '审稿结论 · 第 1 章通过',
		summary: '保留了原作的雾港心理描写，未发现人物称呼或时间线冲突。',
		fields: [
			{ label: '忠实度', value: '通过' },
			{ label: '连贯性', value: '通过' },
		],
	}

	const proposalCard: UiCardDto = {
		cardId: 'card-proposal-redo-ch02',
		kind: 'proposal',
		status: 'pending_confirm',
		title: '建议重做第 2 章开场镜头',
		summary:
			'当前第 2 章开头旁白偏长，建议改为码头雾钟声音效切入，需要你确认后再覆盖。',
		fields: [
			{ label: '目标范围', value: '第 2 章 · 海雾中的邮差' },
			{ label: '影响评估', value: '重生成本章剧本（不覆盖已定稿第 1 章）' },
		],
		actions: [
			{
				id: 'act-approve-ch02',
				label: '确认重做',
				kind: 'primary',
				actionType: 'approve_proposal',
				payload: { proposalId: 'prop-redo-ch02' },
			},
			{
				id: 'act-reject-ch02',
				label: '保留现状',
				kind: 'secondary',
				actionType: 'reject_proposal',
				payload: { proposalId: 'prop-redo-ch02' },
			},
		],
	}

	const stallErrorCard: UiCardDto = {
		cardId: 'card-error-stall',
		kind: 'error',
		status: 'error',
		title: '模型调用一度卡在重复检索',
		summary: '系统检测到连续重复查询同一条设定，已自动中止该轮调用。',
		error: {
			code: 'tool_loop_stall',
			title: '重复工具调用已自动拦截',
			message: '连续三次查询相同设定条目未取得新信息，已为你停下避免无效消耗。',
			suggestion: '请补充更具体的修改指向，或切换到主模型后重试。',
			actions: ['retry', 'switch_model'],
			retryable: true,
		},
		actions: [
			{
				id: 'act-retry-stall',
				label: '重新尝试',
				kind: 'secondary',
				actionType: 'retry',
			},
		],
	}

	const networkErrorCard: UiCardDto = {
		cardId: 'card-error-network',
		kind: 'error',
		status: 'error',
		title: '早先网络波动提示',
		summary: '向模型服务发送请求时短暂断连，现已恢复正常队列。',
		error: {
			code: 'network_error',
			title: '模型接口连接中断',
			message: '与模型服务商的连接超时，未产生扣费。',
			suggestion: '可点击重试或检查设置中的接口地址。',
			actions: ['retry', 'open_settings'],
			retryable: true,
		},
	}

	const producerProposal: CrewProposalDto = {
		proposalId: 'prop-redo-ch02',
		workId: WORK_RUNNING,
		sessionId: 'sess-producer-main',
		entryId: 'entry-prod-4',
		actionKind: 'redo_chapter',
		status: 'pending',
		targetKind: 'chapter',
		targetId: 'ch02',
		targetRevision: 1,
		title: '重做第 2 章开场镜头',
		summary: '以码头雾钟声切入，删去重复的心理独白。',
		fields: [{ label: '目标章节', value: '第 2 章 · 海雾中的邮差' }],
		createdAt: BASE_TS - 12_000,
		resolvedAt: null,
	}

	const runningWorkState: WorkCrewState = {
		overview: {
			workId: WORK_RUNNING,
			volumeId: VOLUME_ID,
			title: '雾港守望',
			status: 'running',
			revision: 5,
			roles: makeRoleSummaries({
				producer: {
					status: 'waiting_confirm',
					activeSessionId: 'sess-producer-main',
					activeCount: 1,
					pendingConfirmCount: 1,
					detail: '待确认第 2 章开场提案',
				},
				writer: {
					status: 'running',
					activeSessionId: 'sess-writer-ch02',
					activeCount: 1,
					detail: '起草第 2 章第 2 场',
				},
				painter: {
					status: 'running',
					activeSessionId: 'sess-painter-char-lin',
					activeCount: 1,
					detail: '绘制凛的日常立绘',
				},
			}),
			seq: 1,
			seriesId: 'series-a',
			controls: { stopped: false, resumeRequired: false, requested: true },
			preparation: [],
			totals: {
				total: 4,
				published: 1,
				playable: 1,
				outdated: 0,
				needsAttention: 0,
				placeholderCount: 0,
			},
			actionableCount: 1,
			activeSessionsCount: 3,
			queue: crewQueue,
			updatedAt: BASE_TS - 1_000,
		},
		sessions: [
			sessProducerMain,
			sessArchivistVol01,
			sessWriterCh01,
			sessWriterCh02,
			sessReviewerCh01,
			sessDirectorCh01,
			sessPainterStyle,
			sessPainterCharLin,
			sessPainterLocDock,
			sessPainterCgCh01,
			sessSupCharLin,
			sessSupCgCh01,
		],
		entriesBySession: {
			'sess-producer-main': [
				{
					entryId: 'entry-prod-1',
					sessionId: 'sess-producer-main',
					seq: 1,
					kind: 'message',
					actor: 'user',
					focus: null,
					createdAt: BASE_TS - 100_000,
					messageRole: 'user',
					text: '先推进第一卷制作，第 2 章开头帮我看下节奏。',
				},
				{
					entryId: 'entry-prod-2',
					sessionId: 'sess-producer-main',
					seq: 2,
					kind: 'card',
					actor: 'producer',
					focus: null,
					createdAt: BASE_TS - 60_000,
					card: toolProgressCard,
				},
				{
					entryId: 'entry-prod-3',
					sessionId: 'sess-producer-main',
					seq: 3,
					kind: 'card',
					actor: 'producer',
					focus: null,
					createdAt: BASE_TS - 30_000,
					card: reviewCard,
				},
				{
					entryId: 'entry-prod-4',
					sessionId: 'sess-producer-main',
					seq: 4,
					kind: 'card',
					actor: 'producer',
					focus: null,
					createdAt: BASE_TS - 12_000,
					card: proposalCard,
				},
				{
					entryId: 'entry-prod-5',
					sessionId: 'sess-producer-main',
					seq: 5,
					kind: 'card',
					actor: 'producer',
					focus: null,
					createdAt: BASE_TS - 8_000,
					card: stallErrorCard,
				},
				{
					entryId: 'entry-prod-6',
					sessionId: 'sess-producer-main',
					seq: 6,
					kind: 'card',
					actor: 'producer',
					focus: null,
					createdAt: BASE_TS - 5_000,
					card: networkErrorCard,
				},
			],
			'sess-archivist-vol01': [
				{
					entryId: 'entry-arch-1',
					sessionId: 'sess-archivist-vol01',
					seq: 1,
					kind: 'message',
					actor: 'archivist',
					focus: null,
					createdAt: BASE_TS - 90_000,
					messageRole: 'assistant',
					text: '已核对第一卷原文并整理好「凛」「旧港码头」与「雾钟」术语条目。',
				},
			],
			'sess-writer-ch01': [
				{
					entryId: 'entry-writer-1',
					sessionId: 'sess-writer-ch01',
					seq: 1,
					kind: 'message',
					actor: 'writer',
					focus: {
						kind: 'chapter',
						id: 'ch01',
						label: '第 1 章 · 潮汐与灯塔',
						chapterId: 'ch01',
					},
					createdAt: BASE_TS - 85_000,
					messageRole: 'assistant',
					text: '已完成第 1 章三场互动剧本编写，重点保留了凛在雾钟响起时望向渡船的心理节拍。',
				},
			],
			'sess-writer-ch02': [
				{
					entryId: 'entry-writer-2',
					sessionId: 'sess-writer-ch02',
					seq: 1,
					kind: 'message',
					actor: 'writer',
					focus: {
						kind: 'chapter',
						id: 'ch02',
						label: '第 2 章 · 海雾中的邮差',
						chapterId: 'ch02',
					},
					createdAt: BASE_TS - 10_000,
					messageRole: 'assistant',
					text: '正在编写第 2 章第 2 场：邮差穿过铁链围栏走上灯塔石阶。',
				},
			],
			'sess-reviewer-ch01': [
				{
					entryId: 'entry-rev-1',
					sessionId: 'sess-reviewer-ch01',
					seq: 1,
					kind: 'card',
					actor: 'reviewer',
					focus: null,
					createdAt: BASE_TS - 70_000,
					card: reviewCard,
				},
			],
			'sess-director-ch01': [
				{
					entryId: 'entry-dir-1',
					sessionId: 'sess-director-ch01',
					seq: 1,
					kind: 'message',
					actor: 'director',
					focus: {
						kind: 'chapter',
						id: 'ch01',
						label: '第 1 章 · 潮汐与灯塔',
						chapterId: 'ch01',
					},
					createdAt: BASE_TS - 60_000,
					messageRole: 'assistant',
					text: '第 1 章演出已安排完成：旧港码头采用冷灰蓝慢推镜，切入凛的特写立绘与码头重逢 CG。',
				},
			],
			'sess-painter-style': [
				{
					entryId: 'entry-paint-style-1',
					sessionId: 'sess-painter-style',
					seq: 1,
					kind: 'message',
					actor: 'painter',
					focus: null,
					createdAt: BASE_TS - 85_000,
					messageRole: 'assistant',
					text: '水彩胶片画风定稿完成，色板锁定冷灰蓝与低饱和暖灯光。',
				},
			],
			'sess-painter-char-lin': [
				{
					entryId: 'entry-paint-lin-1',
					sessionId: 'sess-painter-char-lin',
					seq: 1,
					kind: 'message',
					actor: 'painter',
					focus: {
						kind: 'character',
						id: 'lin',
						label: '凛',
						assetId: 'lin/casual',
					},
					createdAt: BASE_TS - 15_000,
					messageRole: 'assistant',
					text: '正在根据第 1 章码头风雪光线绘制凛的防风大衣立绘，当前已完成底稿渲染。',
				},
			],
			'sess-painter-loc-dock': [
				{
					entryId: 'entry-paint-dock-1',
					sessionId: 'sess-painter-loc-dock',
					seq: 1,
					kind: 'message',
					actor: 'painter',
					focus: null,
					createdAt: BASE_TS - 52_000,
					messageRole: 'assistant',
					text: '旧港码头背景图已完成并交由美术监修通过。',
				},
			],
			'sess-painter-cg-ch01': [
				{
					entryId: 'entry-paint-cg-1',
					sessionId: 'sess-painter-cg-ch01',
					seq: 1,
					kind: 'message',
					actor: 'painter',
					focus: null,
					createdAt: BASE_TS - 48_000,
					messageRole: 'assistant',
					text: '第 1 章码头重逢 CG 已采用第 1 候选版本。',
				},
			],
			'sess-sup-char-lin': [
				{
					entryId: 'entry-sup-lin-1',
					sessionId: 'sess-sup-char-lin',
					seq: 1,
					kind: 'message',
					actor: 'art_supervisor',
					focus: null,
					createdAt: BASE_TS - 15_000,
					messageRole: 'assistant',
					text: '将在画师提交新候选后立即核对大衣质感与铜表细节。',
				},
			],
			'sess-sup-cg-ch01': [
				{
					entryId: 'entry-sup-cg-1',
					sessionId: 'sess-sup-cg-ch01',
					seq: 1,
					kind: 'message',
					actor: 'art_supervisor',
					focus: null,
					createdAt: BASE_TS - 46_000,
					messageRole: 'assistant',
					text: 'CG 码头重逢光线自然，无肢体或透视异常，同意采纳。',
				},
			],
		},
		proposalsBySession: {
			'sess-producer-main': [producerProposal],
		},
		rules: [
			{
				ruleId: 'rule-writer-1',
				workId: WORK_RUNNING,
				role: 'writer',
				scopeChapterId: null,
				text: '人物动作描写尽量通过随身物件体现，避免直白情绪形容词。',
				enabled: true,
				sourceSessionId: 'sess-producer-main',
				createdAt: BASE_TS - 90_000,
			},
			{
				ruleId: 'rule-all-1',
				workId: WORK_RUNNING,
				role: 'all',
				scopeChapterId: null,
				text: '全书统一称「凛」为灯塔值守员，不写作「管理员」。',
				enabled: true,
				sourceSessionId: null,
				createdAt: BASE_TS - 95_000,
			},
		],
		memberBindings: makeMemberBindings(),
		workSettingsRevision: 'rev-ws-1',
		workSettings: makeDefaultWorkSettings(),
		workflowPlan: makeDefaultWorkflowPlan(WORK_RUNNING),
		bibleAssets: makeBibleAssets(WORK_RUNNING),
		chainsByChapter: {
			ch01: {
				workId: WORK_RUNNING,
				chapterId: 'ch01',
				steps: [],
				scenes: [],
				resumeRefs: [],
				writer: sessWriterCh01,
				reviewer: sessReviewerCh01,
				director: sessDirectorCh01,
				assets: [
					{
						assetId: 'lin/casual',
						kind: 'character',
						status: 'pending',
						painter: sessPainterCharLin,
						artSupervisor: sessSupCharLin,
					},
					{
						assetId: 'cg-ch01-arrival',
						kind: 'cg',
						status: 'drawn',
						painter: sessPainterCgCh01,
						artSupervisor: sessSupCgCh01,
					},
				],
			},
			ch02: {
				workId: WORK_RUNNING,
				chapterId: 'ch02',
				steps: [],
				scenes: [],
				resumeRefs: [],
				writer: sessWriterCh02,
				reviewer: null,
				director: null,
				assets: [],
			},
		},
	}

	function makeMinimalWorkState(
		workId: string,
		title: string,
		status: CrewOverviewDto['status'],
	): WorkCrewState {
		const mainSession: SessionSummaryDto = {
			sessionId: `sess-${workId.slice(0, 8)}-main`,
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
			linkedSessionId: null,
			title: '作品主线',
			status: status === 'waiting_confirm' ? 'waiting_confirm' : 'idle',
			origin: 'user',
			steered: false,
			createdAt: BASE_TS - 50_000,
			updatedAt: BASE_TS - 10_000,
			lastTextPreview: `${title}主线会话`,
			pendingConfirmCount: status === 'waiting_confirm' ? 1 : 0,
		}
		return {
			overview: {
				workId,
				volumeId: VOLUME_ID,
				title,
				status,
				revision: 1,
				roles: makeRoleSummaries({
					producer: {
						status: status === 'waiting_confirm' ? 'waiting_confirm' : 'idle',
						activeSessionId: mainSession.sessionId,
						activeCount: status === 'running' ? 1 : 0,
						pendingConfirmCount: status === 'waiting_confirm' ? 1 : 0,
					},
				}),
				seq: 1,
				seriesId: 'series-a',
				controls: {
					stopped: false,
					resumeRequired: false,
					requested: status === 'running',
				},
				preparation: [],
				totals: {
					total: 1,
					published: Number(status === 'done'),
					playable: Number(status === 'done'),
					outdated: 0,
					needsAttention: 0,
					placeholderCount: 0,
				},
				actionableCount: Number(status === 'waiting_confirm'),
				activeSessionsCount: 0,
				queue: crewQueue,
				updatedAt: BASE_TS - 10_000,
			},
			sessions: [mainSession],
			entriesBySession: {
				[mainSession.sessionId]: [
					{
						entryId: `entry-${workId.slice(0, 8)}-1`,
						sessionId: mainSession.sessionId,
						seq: 1,
						kind: 'message',
						actor: 'producer',
						focus: null,
						createdAt: BASE_TS - 10_000,
						messageRole: 'assistant',
						text: `${title}已准备就绪。`,
					},
				],
			},
			proposalsBySession: {},
			rules: [],
			memberBindings: makeMemberBindings(),
			workSettingsRevision: 'rev-ws-1',
			workSettings: makeDefaultWorkSettings(),
			workflowPlan: makeDefaultWorkflowPlan(workId),
			bibleAssets: makeBibleAssets(workId),
			chainsByChapter: {},
		}
	}

	const works: Record<string, WorkCrewState> = {
		[WORK_RUNNING]: runningWorkState,
		[WORK_WAITING]: makeMinimalWorkState(
			WORK_WAITING,
			'潮汐来信',
			'waiting_confirm',
		),
		[WORK_QUEUED]: makeMinimalWorkState(WORK_QUEUED, '灯塔回声', 'queued'),
		[WORK_PAUSED]: makeMinimalWorkState(WORK_PAUSED, '冬日航线', 'paused'),
		[WORK_ATTENTION]: makeMinimalWorkState(
			WORK_ATTENTION,
			'钟楼旧影',
			'needs_attention',
		),
		[WORK_DONE]: makeMinimalWorkState(WORK_DONE, '晴空终章', 'done'),
	}

	const editorSnapshot: EditorSnapshotOutput = {
		chapter: {
			workId: WORK_RUNNING,
			chapterId: 'ch01',
			revision: 'rev-ch01-3',
			title: '潮汐与灯塔',
			paragraphs: [{ id: 'p0001', text: '清晨的雾钟在旧港码头响起。' }],
			scenes: [
				{
					sceneId: 'a1b2c3d4',
					sourceIds: ['p0001'],
					nvs: '@bg harbor-dock\n[凛#1111] 渡船应该快靠岸了。',
				},
			],
			markSuggestions: [],
		},
		settings: {
			adaptation: 'balanced',
			stagingDensity: 'standard',
			requirements: '保留海雾港口的克制氛围。',
			rules: [],
			chapterRules: {},
			fidelityReview: true,
			styleReview: false,
			autoFinalize: false,
			confirmFirstChapter: true,
			outputResolution: '2K',
			accent: '#3d5470',
			accentSource: 'manual',
			customMarks: {},
		},
		settingsRevision: 'rev-ws-1',
	}

	return {
		baseTs: BASE_TS,
		primaryWorkId: WORK_RUNNING,
		config,
		library,
		crewQueue,
		works,
		editorSnapshot,
	}
}
