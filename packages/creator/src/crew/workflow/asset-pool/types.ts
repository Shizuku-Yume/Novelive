import type {
	AnchorKind,
	AssetDepicts,
	AssetKind,
	DomainProject,
	SessionRecord,
} from '../../../domain/project'

export const DEFAULT_ASSET_POOL_CONCURRENCY = 8

export type AssetPoolTaskKind =
	| AssetKind
	| 'main_visual'
	| 'main-visual'
	| 'style_ref'
	| 'character_base'
	| 'character_expression'
	| 'location_base'
	| 'location_variant'

export type AssetPoolTaskStatus =
	| 'approved'
	| 'placeholder'
	| 'aborted'
	| 'unsupported'
	| 'needs_attention'

export interface AssetPoolTask {
	failurePolicy?: import('../../../contract/settings').WorkflowStepDto['failurePolicy']
	requestedAttemptId?: string
	currentAttemptId?: string
	assetId: string
	kind: AssetPoolTaskKind
	baseAssetId?: string
	characterId?: string
	locationId?: string
	chapterId?: string
	priority?: number
	maxRetries?: number
	skipInspection?: boolean
	promptSummary?: string
	depicts?: AssetDepicts
	metadata?: Record<string, unknown>
}

export interface AssetPoolSessionAnchor {
	anchorKind: AnchorKind
	anchorId: string
}

export interface AssetPoolSessions {
	anchor: AssetPoolSessionAnchor
	painterSession: SessionRecord
	supervisorSession: SessionRecord
}

export interface AssetPoolPaintInput {
	/** 创作者要的是新图，不拿未验收的旧候选顶替。 */
	fresh?: boolean
	task: AssetPoolTask
	attempt: number
	maxAttempts: number
	retryFeedback?: string
	painterSession: SessionRecord
	signal?: AbortSignal
}

export type AssetPoolPaintOutcome =
	| {
			ok: true
			versionId?: string
			filePath: string
			promptSummary?: string
	  }
	| {
			ok: false
			unsupported?: boolean
			requestUncertain?: boolean
			retryExhausted?: boolean
			imagePause?: boolean
			invalidImage?: boolean
			contentPolicyRevisionRequired?: boolean
			errorMessage?: string
			/** 画出来了但没过检查的那张，给创作者看。 */
			versionId?: string
	  }

export interface AssetPoolInspectInput {
	task: AssetPoolTask
	versionId: string
	filePath: string
	attempt: number
	maxAttempts: number
	painterSession: SessionRecord
	supervisorSession: SessionRecord
	signal?: AbortSignal
}

export type AssetPoolInspectVerdict =
	| {
			approved: true
			feedback?: string
	  }
	| {
			approved: false
			feedback: string
			needsReinspection?: true
			requestUncertain?: boolean
			contentPolicyRevisionRequired?: boolean
	  }

export interface AssetPoolTaskResult {
	assetId: string
	kind: AssetPoolTaskKind
	status: AssetPoolTaskStatus
	needsAttention: boolean
	attempts: number
	versionId?: string
	filePath?: string
	lastFeedback?: string
	imagePause?: boolean
	baseAssetId?: string
	contentPolicyRevisionRequired?: boolean
	painterSessionId?: string
	supervisorSessionId?: string
	proposalId?: string
}

export type ImageEvent =
	| {
			type: 'asset_attempt'
			workId: string
			taskId: string
			attemptId: string
			itemId: string
			status: import('../../../contract/assets').AttemptStatus
			assetId: string
			sessionId: string
			affectedChapterIds: string[]
	  }
	| {
			type: 'asset_candidate'
			workId: string
			assetId: string
			candidateId: string
			groupId: string
			sessionId: string
			itemId: string
	  }
export interface AssetPoolRunOptions {
	readImagePause?: () => Promise<string | undefined>
	executionId?: string
	planRevision?: (task: AssetPoolTask) => string
	onImageEvent?: (event: ImageEvent) => void
	project: DomainProject
	workId: string
	volumeId?: string
	concurrency?: number
	maxRetries?: number
	signal?: AbortSignal
	paintAsset: (input: AssetPoolPaintInput) => Promise<AssetPoolPaintOutcome>
	inspectAsset?: (
		input: AssetPoolInspectInput,
	) => Promise<AssetPoolInspectVerdict>
	onTaskStart?: (task: AssetPoolTask) => void | Promise<void>
	onTaskComplete?: (result: AssetPoolTaskResult) => void | Promise<void>
}

export interface AssetPoolBatchResult {
	results: Map<string, AssetPoolTaskResult>
	orderedResults: AssetPoolTaskResult[]
	approvedAssetIds: string[]
	placeholderAssetIds: string[]
	abortedAssetIds: string[]
	unsupportedAssetIds: string[]
	needsAttention: boolean
	peakConcurrency: number
	startedOrder: string[]
	completedOrder: string[]
}
