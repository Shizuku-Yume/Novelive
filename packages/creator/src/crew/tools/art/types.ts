import type { Static } from '@earendil-works/pi-schema'
import type { Character } from '@novelive/format/model'
import type { ImageFailureInfo } from '../../../agent-runtime'
import type { LocalEdit } from '../../../domain/assets'
import type { CrewRole, DomainProject } from '../../../domain/project'
import type { SceneReceipt } from '../../../domain/screening'
import type { continuitySchema } from './continuity'

export interface ArtPaintDetails {
	assetId: string
	assetLabel?: string
	versionId?: string
	candidateIds?: string[]
	width?: number
	height?: number
	checkPassed: boolean
	desensitizationRequired?: boolean
	unsupported?: boolean
	requestUncertain?: boolean
	retryExhausted?: boolean
	imagePause?: 'quota' | 'rate_limit'
	retryAt?: number
	invalidImage?: boolean
	localDeliveryPending?: boolean
	issue?: string
	droppedReferences?: string[]
	referenceCount: number
	/** 正在用这张图的章节；采用新图后一起换。 */
	usedIn?: string[]
	errorMessage?: string
	imageFailure?: ImageFailureInfo
}

export interface ArtPaintReference {
	path: string
	role: 'style' | 'base' | 'identity' | 'location'
	label: string
	bytes?: Buffer
}

export interface ArtPromptInput {
	/** 导演明确登记的姿势差分；普通表情也有画师填写的 slots.pose。 */
	poseVariant?: boolean
	continuity?: string
	kind:
		| 'character'
		| 'expression'
		| 'location'
		| 'variant'
		| 'cg'
		| 'main-visual'
	description: string
	style: string
	slots: {
		subject: string
		pose: string
		camera?: string
		lighting?: string
		mood: string
		expressionCue?: string
	}
	references: readonly ArtPaintReference[]
	characters?: readonly Character[]
	characterDescriptionFallback?: string
	/** 仅描述当前采用的立绘，不是对新图的姿态要求。 */
	portraitNote?: string
	/** 这张立绘画的是哪一套造型；与外貌里写的衣着不一致时以它为准。 */
	outfit?: string
	/** 事件图里每个人这一刻穿的造型。 */
	worn?: readonly { name: string; look: string }[]
	keep?: readonly string[]
	retryNote?: string
	/** 只改底图的这一处，其余照旧。 */
	change?: string
	firstReference?: number
}

// 未通过的图只要能解码就带回 png：成果先登记为候选，检查只决定状态和原因。
export type ArtTechnicalCheckResult =
	| {
			ok: true
			png: Buffer
			width: number
			height: number
	  }
	| {
			ok: false
			issue: string
			png?: Buffer
			unsupported?: boolean
			/** 图本身能用，只是取景不理想：重画机会用完后照样采用。 */
			usable?: boolean
	  }

export interface VisualAuditScores {
	identity: number
	anchors: number
	description: number
	style: number
	artifacts: number
}

export interface StyleAuditItems {
	lineWeight: { pass: boolean; reason: string }
	skin: { pass: boolean; reason: string }
	shadowDepth: { pass: boolean; reason: string }
	fragmentTexture: { pass: boolean; reason: string }
}

export interface ArtImageRenderRequest {
	/** 只送选区；提供方有固定画幅时先补边，返回后再取出选区。 */
	localEdit?: { baseAssetId: string; contentId: string }
	requestKey: string
	onAccepted(providerRef: string): void
	onRefusal?(): void
	onRefusedRetry?(message: string): string
	dispatchSignal?: AbortSignal
	resumeImage?: never
	checkpoint?(
		image: { url: string } | { bytes: Buffer },
		index?: number,
	): Promise<void>
	prompt: string
	references: readonly {
		path: string
		role: ArtPaintReference['role']
		label: string
		bytes: Buffer
	}[]
	width: number
	height: number
	transparent: boolean
	quality?: 'standard' | 'hd'
	signal?: AbortSignal
}

type ArtImageResumeRequest = Omit<
	ArtImageRenderRequest,
	| 'resumeImage'
	| 'onAccepted'
	| 'onRefusal'
	| 'onRefusedRetry'
	| 'dispatchSignal'
> & {
	resumeImage: { url: string } | { bytes: Buffer }
	onAccepted?: never
	onRefusal?: never
	onRefusedRetry?: never
	dispatchSignal?: never
}

export interface ArtImageRenderResult {
	bytes: Buffer
	additionalImages?: Buffer[]
	mimeType?: string
	refusal?: boolean
	refusalReason?: string
	refusalInfo?: ImageFailureInfo
}

export interface ArtImageEngine {
	getReferenceLimit?(): Promise<number>
	renderImage(req: ArtImageRenderRequest): Promise<ArtImageRenderResult>
	resumeImage?(req: ArtImageResumeRequest): Promise<ArtImageRenderResult>
	upscaleImage?(input: {
		bytes: Buffer
		targetWidth: number
		targetHeight: number
		transparent: boolean
		signal?: AbortSignal
	}): Promise<Buffer>
	postprocessEnabled?: boolean
}

export interface CrewStyleSummary {
	name: string
	status: string
	confirmed: number
	thumbnailKey?: string
}
export interface AssetPublicationUpdate {
	affected: number
	updated: number
	missingRefs: string[]
}
export type AssetAdoptionResult =
	| { changed: false }
	| {
			changed: true
			staleDependentAssetIds: string[]
			publication: AssetPublicationUpdate
	  }
export interface ArtToolsContext {
	/** assets_read 与 art_direct 只共享本次模型输入里实际可见的正式背景。 */
	viewedBackgrounds?: Map<string, string>
	imageTurnSignal?: () => AbortSignal | undefined
	listStyles?: (query: string, limit: number) => Promise<CrewStyleSummary[]>
	project: DomainProject
	workId: string
	volumeId: string
	role: CrewRole
	sessionId: string
	imageEngine?: ArtImageEngine
	/** 流程派的活只画这一张，忽略模型填的编号。 */
	paintAssetId?: string
	/** Only the base portrait actually attached to this review turn. */
	portraitReview?: { assetId: string; candidateId: string; contentId: string }
	/** 仅限流程交付；自由对话可按创作者要求单独重排。 */
	direction?: {
		chapterId: string
		remaining: ReadonlySet<string>
		reopened: ReadonlyMap<string, string>
		revising: boolean
		reviewed: boolean
		canReplace(sceneId: string): boolean
		applySceneResult(scene: SceneReceipt, failed: boolean): void
		interruptRevision(unfinished: readonly string[]): void
		/** 自动制作验收整章交接；创作者要求的局部返工尊重原调度。 */
		automatic?: boolean
	}
	/** 仅创作者的对话提供：把候选图登记为正在使用，并更新受影响的章节。 */
	adoptCandidate?(
		assetId: string,
		candidateId: string,
		targetRevision: number,
		pendingOnly: boolean,
	): Promise<AssetAdoptionResult>
	manualImagePool?: {
		runManual<T>(
			project: DomainProject,
			workId: string,
			assetId: string,
			baseAssetId: string | undefined,
			draw: () => Promise<T>,
			signal?: AbortSignal,
		): Promise<T>
	}
	maxStyleReferences?: number
	targetDimensions?: {
		portrait?: { width: number; height: number }
		landscape?: { width: number; height: number }
	}
	customMarks?: Iterable<string>
}

export interface DirectiveInputItem {
	/** 从这一句起生效：写在它前面。空串是场景开头。 */
	atLineId: string
	op: 'bg' | 'show' | 'hide' | 'face' | 'costume' | 'cg' | 'shadow' | 'filter'
	value?: number
	mode?: 'on' | 'off'
	asset?: string
	slot?: 'left' | 'center' | 'right'
	target?: string
}

export interface PlannedAssetInputItem {
	continuity?: Static<typeof continuitySchema>
	outfits?: Record<string, string>
	characterId?: string
	locationId?: string
	characters?: string[]
	id: string
	kind: 'character' | 'expression' | 'location' | 'variant' | 'cg'
	name: string
	description: string
	reason?: string
	base?: string
	pose?: boolean
	localEdit?: LocalEdit & { contentId: string }
}

export interface ExistingAssetCandidate {
	continuity?: unknown
	id: string
	kind: string
	localEdit?: boolean
	unavailable?: boolean
	pendingElsewhere?: boolean
	description?: string
	pose?: boolean
	base?: string
}
