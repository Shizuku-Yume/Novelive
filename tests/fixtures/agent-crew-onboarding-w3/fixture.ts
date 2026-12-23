import type {
	BibleAssetsListOutput,
	CanvasKindDto,
	CanvasSnapshotDto,
	CommandOutput,
	CrewOverviewDto,
	CrewProposalDto,
	CrewQueueSnapshotDto,
	CrewRoleDto,
	MaskedConfig,
	MemberModelBindingDto,
	PreflightResult,
	RoleRuleDto,
	RoleSummaryDto,
	SessionEntryDto,
	SessionSummaryDto,
	UiCardDto,
	WorkflowPlanDto,
	WorkSettingsV2,
} from '@novelive/creator/contract'

export const WORK_RUNNING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const IMPORTED_WORK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
export const VOLUME_ID = 'vol01'
export const PROJECT_DIR = '/tmp/ac-10/crew-w3-project'
export const IMPORT_PROJECT_DIR = '/tmp/ac-10/crew-w3-imported'
export const SOURCE_PATH = '/tmp/ac-10/e2e-source/雾港守望.txt'
export const BASE_TS = 1_765_400_000_000

export type LibraryListOutput = CommandOutput<'library.list'>
export type ChapterChainOutput = CommandOutput<'workflow.chapter.chain'>
export type EditorSnapshotOutput = CommandOutput<'editor.snapshot'>
export type CanvasMap = Record<CanvasKindDto, CanvasSnapshotDto>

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
	canvases: CanvasMap
}

export interface OnboardingW3Fixture {
	baseTs: number
	primaryWorkId: string
	importedWorkId: string
	sourcePath: string
	modelsConfigured: boolean
	config: MaskedConfig
	configuredConfig: MaskedConfig
	unconfiguredConfig: MaskedConfig
	preflightConfigured: PreflightResult
	preflightUnconfigured: PreflightResult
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
		clearedGates: [],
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
				gate: 'manual',
				kind: 'chapter_paint',
				order: 3,
				dependsOn: ['step-direct'],
				requiredInputs: ['asset_list', 'style', 'references'],
				capabilities: ['art_paint'],
				outputs: ['images'],
				completion: 'each_image_delivered',
				autoAccept: false,
				modelBinding: null,
				failurePolicy: 'stop_and_wait',
				allowedFailurePolicies: ['stop_and_wait', 'use_placeholder'],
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

function makeTextSlot(configured: boolean, model: string) {
	return configured
		? {
				baseUrl: 'https://relay.invalid/v1',
				apiKeyMasked: '••••' as const,
				model,
				format: 'openai-completions' as const,
				compat: 'auto' as const,
				contextWindow: 128000,
			}
		: {
				baseUrl: '',
				apiKeyMasked: '' as const,
				model: '',
				format: 'openai-completions' as const,
				compat: 'auto' as const,
				contextWindow: null,
			}
}

function makeConfig(configured: boolean): MaskedConfig {
	const providerModel = {
		id: 'crew-text-pro',
		name: 'crew-text-pro',
		label: 'Crew Text Pro',
		kind: 'text' as const,
		vision: true,
		contextWindow: 128000,
	}
	return {
		theme: 'light',
		language: 'zh-CN',
		projectDir: PROJECT_DIR,
		models: {
			fast: makeTextSlot(configured, 'crew-fast'),
			main: {
				...makeTextSlot(configured, 'crew-main'),
				inheritFast: false,
			},
			writing: {
				...makeTextSlot(configured, 'crew-writing'),
				inheritFast: false,
			},
			visual: {
				...makeTextSlot(configured, 'crew-visual'),
				inheritFast: false,
			},
			image: configured
				? {
						baseUrl: 'https://relay.invalid/v1',
						apiKeyMasked: '••••' as const,
						model: 'crew-image',
						nativeMaxEdge: 1536,
						concurrency: 2,
						retries: 1,
						quality: 'medium' as const,
						postProcess: 'off' as const,
						upscaleTier: 'anime' as const,
					}
				: {
						baseUrl: '',
						apiKeyMasked: '' as const,
						model: '',
						nativeMaxEdge: 1536,
						concurrency: 1,
						retries: 0,
						quality: 'medium' as const,
						postProcess: 'off' as const,
						upscaleTier: 'anime' as const,
					},
		},
		providers: configured
			? [
					{
						id: 'prov-main',
						name: '测试供应商',
						format: 'openai-completions' as const,
						compat: 'auto' as const,
						baseUrl: 'https://relay.invalid/v1',
						apiKeyMasked: '••••' as const,
						apiKeyLength: 16,
						models: [providerModel],
					},
				]
			: [],
		assignments: configured
			? {
					fast: { providerId: 'prov-main', modelId: providerModel.id },
					main: { providerId: 'prov-main', modelId: providerModel.id },
					writing: { providerId: 'prov-main', modelId: providerModel.id },
					visual: { providerId: 'prov-main', modelId: providerModel.id },
				}
			: {},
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
}

function makePreflight(configured: boolean): PreflightResult {
	const makeRole = (
		role: string,
		slot: 'fast' | 'main' | 'writing' | 'visual' | 'image',
		vision = false,
	): PreflightResult['roles'][number] => ({
		role,
		slot,
		source: configured ? 'provider' : 'unassigned',
		...(configured
			? {
					provider: { id: 'prov-main', name: '测试供应商' },
					model: { id: 'crew-text-pro', label: 'Crew Text Pro' },
				}
			: {}),
		vision: configured ? vision : false,
		contextWindow: configured ? 128000 : null,
		problems: configured
			? []
			: [
					{
						problem: 'missing_model' as const,
						role,
						slot,
					},
				],
	})
	return {
		ok: configured,
		roles: [
			makeRole('producer', 'main'),
			makeRole('archivist', 'fast'),
			makeRole('writer', 'writing'),
			makeRole('reviewer', 'main'),
			makeRole('director', 'main'),
			makeRole('painter', 'main'),
			makeRole('painterVariant', 'fast'),
			makeRole('art_supervisor', 'visual', true),
			makeRole('image', 'image'),
		],
	}
}

function makeSession(
	workId: string,
	sessionId: string,
	role: CrewRoleDto,
	anchorKind: SessionSummaryDto['anchorKind'],
	anchorId: string,
	title: string,
	status: SessionSummaryDto['status'],
	updatedOffset: number,
	overrides: Partial<SessionSummaryDto> = {},
): SessionSummaryDto {
	return {
		sessionId,
		workId,
		role,
		anchorKind,
		anchorId,
		linkedSessionId: null,
		title,
		status,
		origin: 'pipeline',
		steered: false,
		createdAt: BASE_TS - 120_000,
		updatedAt: BASE_TS - updatedOffset,
		lastTextPreview: title,
		pendingConfirmCount: 0,
		...overrides,
	}
}

function messageEntry(
	sessionId: string,
	entryId: string,
	seq: number,
	actor: string,
	messageRole: 'user' | 'assistant' | 'system',
	text: string,
	createdAt: number,
): SessionEntryDto {
	return {
		entryId,
		sessionId,
		seq,
		kind: 'message',
		actor,
		focus: null,
		createdAt,
		messageRole,
		text,
	}
}

function cardEntry(
	sessionId: string,
	entryId: string,
	seq: number,
	actor: string,
	card: UiCardDto,
	createdAt: number,
): SessionEntryDto {
	return {
		entryId,
		sessionId,
		seq,
		kind: 'card',
		actor,
		focus: null,
		createdAt,
		card,
	}
}

const outlineCard: UiCardDto = {
	cardId: 'outline',
	kind: 'tool_result',
	status: 'pending_confirm',
	title: '章节目录核对',
	summary: '已按原文整理 4 章分卷大纲，请核对章节顺序与标题。',
	fields: [
		{ label: '分卷', value: '第一卷 · 雾港' },
		{ label: '章节数', value: '4 章' },
	],
}

const illustrationsCard: UiCardDto = {
	cardId: 'illustrations',
	kind: 'tool_result',
	status: 'pending_confirm',
	title: '原作插图筛选',
	summary: '发现 3 张原作插图，请选择要纳入改编参考的画面。',
	fields: [{ label: '默认选择', value: '人物与关键场景插图' }],
}

const bibleCard: UiCardDto = {
	cardId: 'bible',
	kind: 'review',
	status: 'pending_confirm',
	title: '全书读取汇报与设定集核对',
	summary: '资料员已读完全书，整理出主要角色凛、旧港码头与水彩胶片画风设定。',
	fields: [
		{ label: '角色', value: '1 位主要角色' },
		{ label: '地点', value: '1 处核心场景' },
		{ label: '术语', value: '雾钟' },
	],
}

const visualFinalizeCard: UiCardDto = {
	cardId: 'visual_finalize',
	kind: 'asset_preview',
	status: 'pending_confirm',
	title: '画风选择与第一章角色定稿',
	summary: '请确认水彩胶片画风基准，以及第一章主要角色凛的立绘候选。',
}

const adaptationCard: UiCardDto = {
	cardId: 'card-adaptation-direction',
	kind: 'review',
	status: 'pending_confirm',
	title: '改编方向确认',
	summary: '默认保持忠实改编，战斗与重复旅途描写适度压缩。',
	actions: [
		{
			id: 'reply-faithful',
			label: '保持忠实改编',
			kind: 'primary',
			actionType: 'navigate_session',
			payload: { replyText: '保持忠实改编，节奏按原文走。' },
		},
		{
			id: 'reply-compressed',
			label: '适度压缩',
			kind: 'secondary',
			actionType: 'navigate_session',
			payload: { replyText: '适度压缩重复描写，保留关键心理节拍。' },
		},
	],
}

function makeErrorCards(): UiCardDto[] {
	return [
		{
			cardId: 'card-error-content-policy',
			kind: 'error',
			status: 'error',
			title: 'image_generation_failed content_policy',
			summary:
				'{"error":"image_generation_failed","detail":"content_policy TypeError: prompt rejected"}',
			error: {
				code: 'content_policy',
				title: 'content_policy',
				message:
					'Image generation failed: content_policy TypeError: prompt rejected by safety filter',
				suggestion: 'content_policy raw provider detail',
				actions: ['desensitize_confirm', 'retry'],
				retryable: true,
			},
		},
		{
			cardId: 'card-error-stream',
			kind: 'error',
			status: 'error',
			title: 'model_stream_idle',
			summary: 'model_stream_idle ECONNREFUSED upstream timed out',
			error: {
				code: 'model_stream_idle',
				title: 'model_stream_idle',
				message: 'model_stream_idle ECONNREFUSED upstream timed out',
				suggestion: 'network_error invalid_config missing_key',
				actions: ['retry', 'open_settings'],
				retryable: true,
			},
		},
		{
			cardId: 'card-error-repetition',
			kind: 'error',
			status: 'error',
			title: 'model_repetition_stall',
			summary: 'model_repetition_stall SyntaxError: repeated token loop',
			error: {
				code: 'model_repetition_stall',
				title: 'model_repetition_stall',
				message: 'model_repetition_stall SyntaxError: repeated token loop',
				suggestion: 'model_unsupported invalid_state',
				actions: ['retry', 'switch_model'],
				retryable: true,
			},
		},
		{
			cardId: 'card-error-tool-loop',
			kind: 'error',
			status: 'error',
			title: 'tool_loop_stall',
			summary:
				'[{"tool":"bible.read","error":"tool_loop_stall","detail":"context_overflow"}]',
			error: {
				code: 'tool_loop_stall',
				title: 'tool_loop_stall',
				message:
					'tool_loop_stall context_overflow missing_model insufficient_balance',
				suggestion:
					'auth_failed ECONNREFUSED TypeError: cannot read properties',
				actions: ['retry', 'switch_model'],
				retryable: true,
			},
		},
	]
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
					firstSeenChapter: 'ch01',
					revealedChapter: 'ch01',
					major: true,
					name: '凛',
					aliases: ['守塔人'],
					identity: '灯塔值守员',
					appearance: {
						description: '深蓝色防水邮差大衣，短发，左腕有旧铜表。',
						anchorFeatures: ['深蓝防水大衣', '左腕旧铜表'],
						keyColors: {
							hair: '深褐',
							eyes: '灰蓝',
							clothing: '冷灰蓝大衣',
						},
					},
					personality: '寡言、谨慎，习惯在雾天记录潮位。',
					speech: '句子短促，常以海潮与灯光作比。',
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
					firstSeenChapter: 'ch01',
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
						'水彩胶片：冷灰蓝与暖琥珀灯光，柔和铅笔线稿配合湿水彩晕染。',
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
				assetId: 'harbor-dock/base',
				workId,
				kind: 'location',
				scopeLevel: 'work',
				scopeId: workId,
				baseAssetId: null,
				filePath: 'assets/locations/harbor-dock/base.webp',
				status: 'drawn',
				currentContent: {
					contentId: 'ver-dock-1',
					path: 'assets/locations/harbor-dock/base.webp',
				},
				revision: 1,
				provenance: 'work',
				depicts: { location: 'harbor-dock' },
				updatedAt: BASE_TS - 60_000,
			},
			{
				assetId: 'illustrations/illu-1',
				workId,
				kind: 'illustration',
				scopeLevel: 'work',
				scopeId: workId,
				baseAssetId: null,
				filePath: 'assets/illustrations/illu-1.webp',
				status: 'pending',
				currentContent: null,
				revision: 1,
				provenance: 'work',
				depicts: { characters: ['lin'], location: 'harbor-dock' },
				updatedAt: BASE_TS - 70_000,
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

function makeCanvases(workId: string): CanvasMap {
	return {
		outline: {
			workId,
			kind: 'outline',
			confirmed: false,
			title: '分卷与章节大纲',
			summary: '共 4 章，请核对章节顺序与范围。',
			items: [
				{
					itemId: 'ch01',
					kind: 'chapter',
					title: '潮汐与灯塔',
					subtitle: '第 1 章',
					status: 'ready',
					chapterId: 'ch01',
					seq: 1,
					revision: 1,
				},
				{
					itemId: 'ch02',
					kind: 'chapter',
					title: '海雾中的邮差',
					subtitle: '第 2 章',
					status: 'ready',
					chapterId: 'ch02',
					seq: 2,
					revision: 1,
				},
				{
					itemId: 'ch03',
					kind: 'chapter',
					title: '旧钟楼的来信',
					subtitle: '第 3 章',
					status: 'ready',
					chapterId: 'ch03',
					seq: 3,
					revision: 1,
				},
			],
		},
		illustrations: {
			workId,
			kind: 'illustrations',
			confirmed: false,
			title: '原作插图筛选',
			summary: '共发现 3 张原作插图。',
			items: [
				{
					itemId: 'illu-1',
					kind: 'illustration',
					title: '雾港全景彩页',
					subtitle: '第 1 章卷首',
					status: 'ready',
					selected: true,
					assetId: 'illustrations/illu-1',
					revision: 1,
					meta: [{ label: '建议用途', value: '场景与画风参考' }],
				},
				{
					itemId: 'illu-2',
					kind: 'illustration',
					title: '凛的人物设定图',
					subtitle: '原作附录',
					status: 'ready',
					selected: true,
					revision: 1,
					meta: [{ label: '建议用途', value: '角色外形参考' }],
				},
				{
					itemId: 'illu-3',
					kind: 'illustration',
					title: '章节装饰花边',
					subtitle: '每章页脚',
					status: 'draft',
					selected: false,
					revision: 1,
					meta: [{ label: '建议用途', value: '可不纳入' }],
				},
			],
		},
		bible: {
			workId,
			kind: 'bible',
			confirmed: false,
			title: '作品设定集核对',
			summary: '共 3 项核心设定条目。',
			items: [
				{
					itemId: 'character:lin',
					kind: 'character',
					title: '凛',
					subtitle: '角色设定',
					status: 'ready',
				},
				{
					itemId: 'location:harbor-dock',
					kind: 'location',
					title: '旧港码头',
					subtitle: '场景设定',
					status: 'ready',
				},
				{
					itemId: 'style:watercolor-film',
					kind: 'style',
					title: '水彩胶片',
					subtitle: '画风设定',
					status: 'ready',
				},
			],
		},
		visual_finalize: {
			workId,
			kind: 'visual_finalize',
			confirmed: false,
			title: '首章视觉与画风定稿',
			summary: '确认画风基准与首章主要角色立绘定稿后即可推进后续章节制作。',
			items: [
				{
					itemId: 'style/watercolor',
					kind: 'style',
					title: '水彩胶片画风基准',
					status: 'draft',
					assetId: 'style/watercolor',
					revision: 1,
				},
				{
					itemId: 'lin/casual',
					kind: 'character',
					title: '凛 · 日常立绘',
					status: 'draft',
					assetId: 'lin/casual',
					revision: 2,
				},
			],
		},
	}
}

function makeEditorSnapshot(workId: string): EditorSnapshotOutput {
	return {
		chapter: {
			workId,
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
}

function buildWorkState(workId: string, title: string): WorkCrewState {
	const sessProducerMain = makeSession(
		workId,
		'sess-producer-main',
		'producer',
		'work',
		workId,
		'作品主线 · 前段核对',
		'waiting_confirm',
		2_000,
		{
			origin: 'user',
			lastTextPreview: '等待确认首章视觉定稿与第 2 章重做提案',
			pendingConfirmCount: 1,
		},
	)
	const sessProducerErrors = makeSession(
		workId,
		'sess-producer-errors',
		'producer',
		'rule_topic',
		'production-errors',
		'异常处理复盘',
		'error',
		1_000,
		{
			origin: 'producer',
			lastTextPreview: '生图审核拦截与模型卡死已整理为可操作建议',
		},
	)
	const sessArchivist = makeSession(
		workId,
		'sess-archivist-vol01',
		'archivist',
		'volume',
		VOLUME_ID,
		'第一卷设定整理',
		'done',
		90_000,
	)
	const sessWriterCh01 = makeSession(
		workId,
		'sess-writer-ch01',
		'writer',
		'chapter',
		'ch01',
		'第 1 章 · 潮汐与灯塔',
		'done',
		80_000,
	)
	const sessWriterCh02 = makeSession(
		workId,
		'sess-writer-ch02',
		'writer',
		'chapter',
		'ch02',
		'第 2 章 · 海雾中的邮差',
		'running',
		5_000,
		{ lastTextPreview: '正在起草第 2 章第 2 场对白' },
	)
	const sessReviewerCh01 = makeSession(
		workId,
		'sess-reviewer-ch01',
		'reviewer',
		'chapter',
		'ch01',
		'第 1 章审稿',
		'done',
		70_000,
		{ linkedSessionId: sessWriterCh01.sessionId },
	)
	const sessDirectorCh01 = makeSession(
		workId,
		'sess-director-ch01',
		'director',
		'chapter',
		'ch01',
		'第 1 章演出调度',
		'done',
		60_000,
		{ linkedSessionId: sessWriterCh01.sessionId },
	)
	const sessPainterStyle = makeSession(
		workId,
		'sess-painter-style',
		'painter',
		'style',
		'watercolor-film',
		'画风 · 水彩胶片',
		'done',
		85_000,
	)
	const sessPainterCharLin = makeSession(
		workId,
		'sess-painter-char-lin',
		'painter',
		'character',
		'lin/casual',
		'角色 · 凛（防风大衣）',
		'idle',
		15_000,
	)
	const sessPainterCg = makeSession(
		workId,
		'sess-painter-cg-ch01',
		'painter',
		'chapter',
		'ch01',
		'第 1 章 CG 出图',
		'running',
		1_500,
		{ lastTextPreview: '正在补齐第 1 章 CG 光影细节' },
	)
	const sessPainterLocDock = makeSession(
		workId,
		'sess-painter-loc-dock',
		'painter',
		'location',
		'harbor-dock',
		'地点 · 旧港码头',
		'done',
		52_000,
	)
	const sessSupCharLin = makeSession(
		workId,
		'sess-sup-char-lin',
		'art_supervisor',
		'character',
		'lin/casual',
		'监修 · 凛（防风大衣）',
		'idle',
		14_000,
		{ linkedSessionId: sessPainterCharLin.sessionId },
	)
	const sessSupCg = makeSession(
		workId,
		'sess-sup-cg-ch01',
		'art_supervisor',
		'chapter',
		'ch01',
		'监修 · 第 1 章 CG',
		'idle',
		12_000,
		{ linkedSessionId: sessPainterCg.sessionId },
	)

	const confirmProposal: CrewProposalDto = {
		proposalId: 'prop-redo-ch02',
		workId,
		sessionId: sessProducerMain.sessionId,
		entryId: null,
		actionKind: 'redo_chapter',
		status: 'pending',
		targetKind: 'chapter',
		targetId: 'ch02',
		targetRevision: 1,
		title: '重做第 2 章开场镜头',
		summary: '以码头雾钟声切入，删去重复心理独白；会覆盖当前草稿。',
		fields: [
			{ label: '目标章节', value: '第 2 章 · 海雾中的邮差' },
			{ label: '影响评估', value: '重写本章开头，不影响第 1 章' },
		],
		createdAt: BASE_TS - 12_000,
		resolvedAt: null,
	}

	const errorCards = makeErrorCards()
	const queue: CrewQueueSnapshotDto = {
		slotState: 'running',
		activeWorkId: workId,
		entries: [
			{
				workId,
				title,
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
		],
	}

	return {
		overview: {
			workId,
			volumeId: VOLUME_ID,
			title,
			status: 'running',
			revision: 5,
			roles: makeRoleSummaries({
				producer: {
					status: 'waiting_confirm',
					activeSessionId: sessProducerMain.sessionId,
					activeCount: 1,
					pendingConfirmCount: 1,
					detail: '待确认首章视觉与高花费提案',
				},
				writer: {
					status: 'running',
					activeSessionId: sessWriterCh02.sessionId,
					activeCount: 1,
					detail: '起草第 2 章第 2 场',
				},
				painter: {
					status: 'running',
					activeSessionId: sessPainterCg.sessionId,
					activeCount: 1,
					detail: '补齐第 1 章 CG 光影',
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
			queue,
			updatedAt: BASE_TS - 1_000,
		},
		sessions: [
			sessProducerMain,
			sessProducerErrors,
			sessArchivist,
			sessWriterCh01,
			sessWriterCh02,
			sessReviewerCh01,
			sessDirectorCh01,
			sessPainterStyle,
			sessPainterCharLin,
			sessPainterCg,
			sessPainterLocDock,
			sessSupCharLin,
			sessSupCg,
		],
		entriesBySession: {
			[sessProducerMain.sessionId]: [
				messageEntry(
					sessProducerMain.sessionId,
					'entry-prod-user',
					1,
					'user',
					'user',
					'先推进第一卷制作，前段核对我希望在这里直接确认。',
					BASE_TS - 100_000,
				),
				cardEntry(
					sessProducerMain.sessionId,
					'entry-prod-outline',
					2,
					'producer',
					outlineCard,
					BASE_TS - 80_000,
				),
				cardEntry(
					sessProducerMain.sessionId,
					'entry-prod-illustrations',
					3,
					'producer',
					illustrationsCard,
					BASE_TS - 70_000,
				),
				cardEntry(
					sessProducerMain.sessionId,
					'entry-prod-bible',
					4,
					'producer',
					bibleCard,
					BASE_TS - 60_000,
				),
				cardEntry(
					sessProducerMain.sessionId,
					'entry-prod-adaptation',
					5,
					'producer',
					adaptationCard,
					BASE_TS - 50_000,
				),
				cardEntry(
					sessProducerMain.sessionId,
					'entry-prod-visual',
					6,
					'producer',
					visualFinalizeCard,
					BASE_TS - 40_000,
				),
				messageEntry(
					sessProducerMain.sessionId,
					'entry-prod-lock-note',
					7,
					'producer',
					'assistant',
					'画风基准与凛的第一章立绘候选已放在右侧画布；也可以直接说「第 3 张对了」。',
					BASE_TS - 30_000,
				),
			],
			[sessProducerErrors.sessionId]: errorCards.map((card, index) =>
				cardEntry(
					sessProducerErrors.sessionId,
					`entry-error-${index + 1}`,
					index + 1,
					'producer',
					card,
					BASE_TS - 20_000 + index * 1000,
				),
			),
			[sessArchivist.sessionId]: [
				messageEntry(
					sessArchivist.sessionId,
					'entry-arch-1',
					1,
					'archivist',
					'assistant',
					'已核对第一卷原文并整理好「凛」「旧港码头」与「雾钟」术语条目。',
					BASE_TS - 90_000,
				),
			],
			[sessWriterCh01.sessionId]: [
				messageEntry(
					sessWriterCh01.sessionId,
					'entry-writer-1',
					1,
					'writer',
					'assistant',
					'第 1 章剧本已定稿，保留雾钟响起时望向渡船的心理节拍。',
					BASE_TS - 80_000,
				),
			],
			[sessWriterCh02.sessionId]: [
				messageEntry(
					sessWriterCh02.sessionId,
					'entry-writer-2',
					1,
					'writer',
					'assistant',
					'正在编写第 2 章第 2 场：邮差穿过铁链围栏走上灯塔石阶。',
					BASE_TS - 10_000,
				),
			],
			[sessReviewerCh01.sessionId]: [
				cardEntry(
					sessReviewerCh01.sessionId,
					'entry-rev-1',
					1,
					'reviewer',
					{
						cardId: 'card-review-ch01',
						kind: 'review',
						status: 'success',
						title: '审稿结论 · 第 1 章通过',
						summary: '忠实度与连贯性审查通过，未发现称呼或时间线冲突。',
					},
					BASE_TS - 70_000,
				),
			],
			[sessDirectorCh01.sessionId]: [
				messageEntry(
					sessDirectorCh01.sessionId,
					'entry-dir-1',
					1,
					'director',
					'assistant',
					'第 1 章演出已安排完成：旧港码头采用冷灰蓝慢推镜。',
					BASE_TS - 60_000,
				),
			],
			[sessPainterStyle.sessionId]: [
				messageEntry(
					sessPainterStyle.sessionId,
					'entry-paint-style-1',
					1,
					'painter',
					'assistant',
					'水彩胶片画风候选已生成，等待主线定稿。',
					BASE_TS - 85_000,
				),
			],
			[sessPainterCharLin.sessionId]: [
				messageEntry(
					sessPainterCharLin.sessionId,
					'entry-paint-lin-1',
					1,
					'painter',
					'assistant',
					'凛的三版立绘候选已备好，重点是防水大衣与旧铜表细节。',
					BASE_TS - 15_000,
				),
			],
			[sessPainterCg.sessionId]: [
				messageEntry(
					sessPainterCg.sessionId,
					'entry-paint-cg-1',
					1,
					'painter',
					'assistant',
					'正在补齐第 1 章码头重逢 CG 的雾中灯光层次。',
					BASE_TS - 5_000,
				),
			],
			[sessPainterLocDock.sessionId]: [
				messageEntry(
					sessPainterLocDock.sessionId,
					'entry-paint-dock-1',
					1,
					'painter',
					'assistant',
					'旧港码头背景图已完成并交由美术监修通过。',
					BASE_TS - 52_000,
				),
			],
			[sessSupCharLin.sessionId]: [
				messageEntry(
					sessSupCharLin.sessionId,
					'entry-sup-lin-1',
					1,
					'art_supervisor',
					'assistant',
					'等待画师提交新候选后将核对大衣质感与铜表细节。',
					BASE_TS - 15_000,
				),
			],
			[sessSupCg.sessionId]: [
				messageEntry(
					sessSupCg.sessionId,
					'entry-sup-cg-1',
					1,
					'art_supervisor',
					'assistant',
					'第 1 章 CG 当前构图稳定，等待最终光影批次。',
					BASE_TS - 12_000,
				),
			],
		},
		proposalsBySession: {
			[sessProducerMain.sessionId]: [confirmProposal],
		},
		rules: [
			{
				ruleId: 'rule-writer-1',
				workId,
				role: 'writer',
				scopeChapterId: null,
				text: '人物动作描写尽量通过随身物件体现，避免直白情绪形容词。',
				enabled: true,
				sourceSessionId: sessProducerMain.sessionId,
				createdAt: BASE_TS - 90_000,
			},
			{
				ruleId: 'rule-all-1',
				workId,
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
		workflowPlan: makeDefaultWorkflowPlan(workId),
		bibleAssets: makeBibleAssets(workId),
		chainsByChapter: {
			ch01: {
				workId,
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
						painter: sessPainterCg,
						artSupervisor: sessSupCg,
					},
				],
			},
			ch02: {
				workId,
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
		canvases: makeCanvases(workId),
	}
}

export function createOnboardingW3Fixture(options?: {
	modelsConfigured?: boolean
}): OnboardingW3Fixture {
	const modelsConfigured = options?.modelsConfigured ?? true
	const configuredConfig = makeConfig(true)
	const unconfiguredConfig = makeConfig(false)
	const primaryWorkId = WORK_RUNNING
	const runningWork = buildWorkState(primaryWorkId, '雾港守望')
	const importedWork = buildWorkState(IMPORTED_WORK_ID, '雾港守望')
	importedWork.overview.status = 'idle'
	importedWork.overview.activeSessionsCount = 0
	importedWork.overview.roles = makeRoleSummaries({
		producer: {
			status: 'idle',
			activeSessionId: 'sess-producer-main',
			activeCount: 0,
			pendingConfirmCount: 0,
		},
	})

	const library: LibraryListOutput = {
		works: [
			{
				workId: primaryWorkId,
				title: '雾港守望',
				published: 1,
				chapters: 4,
				project: makeProjectMeta(1, '第一卷 · 雾港'),
				reviewPending: false,
				imported: false,
				lastActivityAt: BASE_TS - 1_000,
			},
		],
		unreadable: [],
	}

	const crewQueue: CrewQueueSnapshotDto = {
		slotState: 'running',
		activeWorkId: primaryWorkId,
		entries: [
			{
				workId: primaryWorkId,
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
		],
	}

	return {
		baseTs: BASE_TS,
		primaryWorkId,
		importedWorkId: IMPORTED_WORK_ID,
		sourcePath: SOURCE_PATH,
		modelsConfigured,
		config: structuredClone(
			modelsConfigured ? configuredConfig : unconfiguredConfig,
		),
		configuredConfig,
		unconfiguredConfig,
		preflightConfigured: makePreflight(true),
		preflightUnconfigured: makePreflight(false),
		library,
		crewQueue,
		works: {
			[primaryWorkId]: runningWork,
			[IMPORTED_WORK_ID]: importedWork,
		},
		editorSnapshot: makeEditorSnapshot(primaryWorkId),
	}
}
