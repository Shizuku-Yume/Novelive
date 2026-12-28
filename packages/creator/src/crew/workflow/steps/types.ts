import type { FinishTurn, StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, ImageContent, Model } from '@earendil-works/pi-ai'
import type {
	RoleSessionRuntime,
	RunRoleSessionOptions,
	RunRoleSessionResult,
	StallGuardOptions,
	UiCard,
} from '../../../agent-runtime'
import type {
	AnchorKind,
	ChapterRecord,
	CrewRole,
	DomainProject,
	MessageFocus,
	SessionOrigin,
	SessionRecord,
} from '../../../domain/project'
import type { CrewToolsetContext } from '../../tools'
import type {
	AssetPoolInspectInput,
	AssetPoolInspectVerdict,
	AssetPoolPaintInput,
	AssetPoolPaintOutcome,
	AssetPoolTask,
	ConcurrentAssetPool,
} from '../asset-pool'
import type { EffectiveWorkflowPlan } from '../plan'
import type { WorkRunOutcome } from '../queue'
import type { AppliedReview } from '../review-recovery'

export type SchedulerEvent =
	| import('../asset-pool').ImageEvent
	| {
			type: 'step_started'
			workId: string
			stepId: string
			role: CrewRole
			sessionId: string
			chapterId?: string
			origin: SessionOrigin
	  }
	| {
			type: 'step_reused'
			workId: string
			stepId: string
			role: CrewRole
			sessionId: string
			chapterId?: string
	  }
	| {
			type: 'step_completed'
			workId: string
			stepId: string
			role: CrewRole
			sessionId: string
			chapterId?: string
			reused: boolean
	  }
	| {
			type: 'gate_paused'
			workId: string
			stepId: string
			gateKey: string
			chapterId?: string
			card: UiCard
	  }
	| {
			type: 'chapter_published'
			publication: import('../../../domain/publication').PublishedChapter
			workId: string
			chapterId: string
			seq: number
	  }
	| {
			type: 'work_completed'
			workId: string
			needsAttention: boolean
	  }
	| {
			type: 'work_stopped'
			workId: string
			reason?: string
	  }
	| {
			type: 'work_needs_attention'
			workId: string
			detail: string
			itemId?: string
	  }

export interface FindOrCreateAnchoredSessionInput {
	workId: string
	role: CrewRole
	anchorKind: AnchorKind
	anchorId: string
	origin: SessionOrigin
	title: string
	linkedSessionId?: string | null
}

export interface DirectRoleChatInput {
	proposalOnly?: boolean
	workId: string
	role: CrewRole
	message: string
	anchorKind?: AnchorKind
	anchorId?: string
	focus?: MessageFocus | null
	images?: ImageContent[]
	title?: string
	origin?: SessionOrigin
	linkedSessionId?: string | null
	isPainterVariant?: boolean
	promptVars?: Record<string, string | undefined>
	signal?: AbortSignal
}

export type DirectRoleChatResult =
	| {
			mode: 'steered'
			sessionId: string
	  }
	| {
			mode: 'completed'
			sessionId: string
			result: RunRoleSessionResult
	  }

export interface CrewWorkflowSchedulerOptions {
	readImagePause?: () => Promise<string | undefined>
	readWriterCatalog?: () => Promise<
		import('../../../contract/writer').WriterCatalog
	>
	project: DomainProject
	resolveProject?: (workId: string) => DomainProject
	runtime?: RoleSessionRuntime
	resolveRuntime?: (
		workId: string,
		project: DomainProject,
	) => RoleSessionRuntime
	resolveModel: (
		role: CrewRole,
		context: {
			workId: string
			sessionId: string
			isPainterVariant?: boolean
			stepBinding?: import('../../../contract/config-schema').RoleModelBinding
		},
	) => Model<Api> | Promise<Model<Api>>
	resolveApiKey?: (
		role: CrewRole,
		context: {
			workId: string
			sessionId: string
			model: Model<Api>
			isPainterVariant?: boolean
			stepBinding?: import('../../../contract/config-schema').RoleModelBinding
		},
	) => string | undefined | Promise<string | undefined>
	streamFn?: StreamFn
	fetch?: typeof globalThis.fetch
	stallGuard?: StallGuardOptions | false
	toolContextFactory?: (context: {
		project: DomainProject
		workId: string
		volumeId: string
		role: CrewRole
		sessionId: string
	}) =>
		| Omit<CrewToolsetContext, 'role' | 'sessionId'>
		| Promise<Omit<CrewToolsetContext, 'role' | 'sessionId'>>
	assetPool?: ConcurrentAssetPool
	assetConcurrency?: number
	autoAdvanceOnStop?: boolean
	collectInitialVisualTasks?: (context: {
		project: DomainProject
		workId: string
		volumeId: string
		plan: EffectiveWorkflowPlan
	}) => Promise<AssetPoolTask[]> | AssetPoolTask[]
	collectChapterAssets?: (context: {
		project: DomainProject
		workId: string
		volumeId: string
		chapter: ChapterRecord
		plan: EffectiveWorkflowPlan
	}) => Promise<AssetPoolTask[]> | AssetPoolTask[]
	paintAsset?: (input: AssetPoolPaintInput) => Promise<AssetPoolPaintOutcome>
	inspectAsset?: (
		input: AssetPoolInspectInput,
	) => Promise<AssetPoolInspectVerdict>
	stepExecutors?: readonly StepExecutor[]
	onRework?: (batch: import('../../../contract/rework').Batch) => void
	onEvent?: (event: SchedulerEvent, localOnly?: boolean) => void
}

export interface StepRunRoleTurnInput {
	initialMessages?: RunRoleSessionOptions['initialMessages']
	handoffFrom?: string
	taskId?: string
	checkpoint?: RunRoleSessionOptions['checkpoint']
	writing?: {
		prefix: string
		inject: NonNullable<RunRoleSessionOptions['injectMessages']>
		/** 已收到完整落笔回复，接续时只补本地校验、保存或修正提示。 */
		recover: (
			turn: Parameters<FinishTurn>[0],
			correctionPending: boolean,
		) => Promise<void>
	}
	preparation?: 'chapter' | 'excerpt'
	stepId?: string
	allowedTools?: readonly string[]
	/** 其中任一工具交付后本轮就结束，不再让模型总结。 */
	deliverWith?: readonly string[]
	/** 本轮只画这一张：由程序锁定，不看模型填的编号。 */
	paintAssetId?: string
	portraitReview?: CrewToolsetContext['portraitReview']
	proposalOnly?: boolean
	project: DomainProject
	runtime: RoleSessionRuntime
	workId: string
	volumeId: string
	session: SessionRecord
	prompt:
		| string
		| {
				text: string
				focus?: MessageFocus | null
				images?: ImageContent[]
				displaySummary?: string
		  }
	chapterId?: string
	focus?: MessageFocus | null
	systemAddendum?: string
	finishTurn?: FinishTurn
	inputRef?: import('../../../contract/refs').InputRef
	inputHash?: string
	verifyInput?: () => void
	isPainterVariant?: boolean
	promptVars?: Record<string, string | undefined>
	signal?: AbortSignal
}

export interface StepExecutionInput {
	stepId: string
	workId: string
	volumeId: string
	workTitle?: string
	chapter?: ChapterRecord
	needsAttention?: boolean
	paintStepRan?: boolean
	writerSession?: SessionRecord
	appliedReview?: AppliedReview
	signal?: AbortSignal
}

export interface StepExecutionResult {
	haltOutcome?: WorkRunOutcome
	needsAttention?: boolean
	/** 需要处理时给创作者看的具体原因。 */
	detail?: string
	ran?: boolean
	session?: SessionRecord
}

export interface StepExecutionContext {
	initialImagePause?: string
	executionId?: string
	productionTaskId?: string
	repaintIds?: ReadonlySet<string>
	appliedReview?: AppliedReview
	reuseReviewedWrite?: boolean
	publicationRetry?: { only?: boolean }
	project: DomainProject
	runtime: RoleSessionRuntime
	assetPool: ConcurrentAssetPool
	assetConcurrency: number
	options: CrewWorkflowSchedulerOptions
	runRoleTurn: (input: StepRunRoleTurnInput) => Promise<RunRoleSessionResult>
	emit: (event: SchedulerEvent) => void
}

export interface StepExecutor {
	readonly id: string
	matches(stepId: string): boolean
	execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult>
}
