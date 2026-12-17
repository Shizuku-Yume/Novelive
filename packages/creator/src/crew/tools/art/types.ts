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
	keep?: readonly string[]
	retryNote?: string
	firstReference?: number
}

export interface ArtTechnicalCheckResult {
	ok: boolean
	png?: Buffer
	width?: number
	height?: number
	issue?: string
	unsupported?: boolean
	crownRestored?: boolean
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
	onRefusedRetry?(): string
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
	'resumeImage' | 'onAccepted' | 'onRefusal' | 'onRefusedRetry'
> & {
	resumeImage: { url: string } | { bytes: Buffer }
	onAccepted?: never
	onRefusal?: never
	onRefusedRetry?: never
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
	afterLineId: string
	op: 'bg' | 'show' | 'hide' | 'face' | 'costume' | 'cg'
	asset?: string
	slot?: 'left' | 'center' | 'right'
	target?: string
}

export interface PlannedAssetInputItem {
	characterId?: string
	locationId?: string
	id: string
	kind: 'character' | 'expression' | 'location' | 'variant' | 'cg'
	description: string
	reason?: string
	base?: string
}

export interface ExistingAssetCandidate {
	id: string
	kind: string
	description?: string
}
