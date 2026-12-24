import type { Character } from '@novelive/format/model'
import type { CrewRole, DomainProject } from '../../../domain/project'

export interface ArtPaintReference {
	path: string
	role: 'style' | 'base' | 'identity' | 'location'
	label: string
	bytes?: Buffer
}

export interface ArtPromptInput {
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
	requestKey: string
	onAccepted(providerRef: string): void
	onRefusal?(): void
	onRefusedRetry?(message: string): string
	onUncertainRetry?(message: string): string
	resumeImage?: never
	checkpoint?(image: { url: string } | { bytes: Buffer }): Promise<void>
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
	| 'onUncertainRetry'
> & {
	resumeImage: { url: string } | { bytes: Buffer }
	onAccepted?: never
	onRefusal?: never
	onRefusedRetry?: never
	onUncertainRetry?: never
}

export interface ArtImageRenderResult {
	bytes: Buffer
	mimeType?: string
	refusal?: boolean
	refusalReason?: string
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
export interface ArtToolsContext {
	listStyles?: (query: string, limit: number) => Promise<CrewStyleSummary[]>
	project: DomainProject
	workId: string
	volumeId: string
	role: CrewRole
	sessionId: string
	imageEngine?: ArtImageEngine
	/** 流程派的活只画这一张，忽略模型填的编号。 */
	paintAssetId?: string
	/** 仅创作者的对话提供：把候选图登记为正在使用，并更新受影响的章节。 */
	adoptCandidate?(
		assetId: string,
		candidateId: string,
	): Promise<{ staleDependentAssetIds: string[] }>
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
	op: 'bg' | 'show' | 'hide' | 'face' | 'costume' | 'cg'
	asset?: string
	slot?: 'left' | 'center' | 'right'
	target?: string
}

export interface PlannedAssetInputItem {
	characterId?: string
	locationId?: string
	characters?: string[]
	id: string
	kind: 'character' | 'expression' | 'location' | 'variant' | 'cg'
	name: string
	description: string
	reason?: string
	base?: string
}

export interface ExistingAssetCandidate {
	id: string
	kind: string
	description?: string
}
