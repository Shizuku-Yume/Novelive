import type {
	AssetRegistry,
	ImageJobResult,
	ProjectDocument,
	ProjectScope,
	Style,
} from '@novelive/format/model'
import { projectFiles } from '@novelive/format/model'
import { type AgentContext, loadPrompt } from '../../agent/index.js'
import {
	artRegistryResource,
	withResourceLock,
} from '../../editor/history/storage'
import { isFsError } from '../../fs-error'
import {
	type ImageConfig,
	imageSize,
	resolveImageCapabilities,
} from '../../models/image'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../../models/text'
import { encodeProjectDocument, type Project } from '../../project'
import { persistOwnedEntries } from '../../project/series/ownership'
import { resolveRegistry } from '../../project/series/resolve'
import { createReplayFetch, type ReplayOptions } from '../../replay'
import { usagePhase } from '../../usage'
import type { Profile } from '../postprocess'
import type { MattingUnavailableError } from './background'
import type { Dimensions } from './check'
import type { imageRenderer, ModelOptions } from './models'
import type { Drawing } from './prompt'

export const styleAdvisoryPrompt = loadPrompt('art.review-style-advisory')
export const nonGraphicPrompt = loadPrompt('art.non-graphic')

export type RegistryEntry = AssetRegistry['entries'][number]
export type CostumeCandidateBudget = {
	matting: { error?: MattingUnavailableError }
}
export type PaintStop =
	| 'retries'
	| 'moderation'
	| 'reference'
	| 'matting'
	| 'unsupported'
	| 'provider-unsupported'
	| 'provider-outcome'
	| 'escalated'
export type Candidate = { id: string; cachePath: string }
export type VisualCandidates = {
	mainVisuals: Candidate[]
	mattingUnavailable?: true
	characters: {
		characterId: string
		costumeId: string
		candidates: Candidate[]
		/** Costume-candidate jobs of this group that failed to generate
		 * (PREP-9); absent when nothing failed. */
		failed?: number
	}[]
	supplemental: Candidate[]
	/** Main-visual jobs that failed to generate; absent when all three
	 * candidates exist. */
	failedMainVisuals?: number
}
export type Options = ModelOptions & {
	image: ImageConfig
	imageGenerationReplay?: ReplayOptions
	main: TextConnection
	portrait?: TextConnection
	fast: TextConnection
	/** Vision reviewer; absent for runs without the art stage, which never draw. */
	visual?: TextConnection
	scope?: ProjectScope
	readScope?: ProjectScope
	resolution?: '2K' | '4K'
	lossless?: boolean
	desensitized?: boolean
	/**
	 * Creator cache root (`<dataDir>/cache`): round candidates persist there
	 * content-addressed for the run history. Absent in tests that exercise
	 * the pipeline without a runtime — persistence simply skips.
	 */
	cacheDir?: string
}

export const isDrawnBase = ({ type, status }: RegistryEntry) =>
	status === 'drawn' && (type === 'character' || type === 'location')

export type RenderImage = ReturnType<typeof imageRenderer>

/**
 * Shared state and project/registry plumbing of one art production. The
 * operation modules (draw, paint, candidates, install, placeholders) receive
 * it explicitly; the lazy renderer and the in-flight draw dedupe map live
 * here so no module holds mutable state of its own.
 */
export interface ArtContext {
	project: Project
	options: Options
	scope: ProjectScope
	registryFile: ProjectDocument<AssetRegistry>
	render: RenderImage | undefined
	pendingDraws: Map<string, Promise<ImageJobResult>>
}

export function createArtContext(
	project: Project,
	options: Options,
): ArtContext {
	const scope = options.scope ?? { level: 'series' }
	return {
		project,
		options,
		scope,
		registryFile: projectFiles.assetRegistry(scope),
		render: undefined,
		pendingDraws: new Map(),
	}
}

export function scoped(ctx: ArtContext, path: string) {
	return ctx.registryFile.path.replace(/assets\/asset-registry\.json$/, path)
}

export function registry(ctx: ArtContext): Promise<AssetRegistry> {
	return resolveRegistry(ctx.project, ctx.options.readScope ?? ctx.scope)
}

export async function persistRegistry(
	ctx: ArtContext,
	registryValue: AssetRegistry,
	project: Pick<Project, 'read' | 'write'> = ctx.project,
) {
	await persistOwnedEntries(
		project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
		projectFiles.assetRegistry,
		registryValue.entries,
	)
}

export function stageRegistry(
	ctx: ArtContext,
	registryValue: AssetRegistry,
	files: Map<string, string | Uint8Array>,
) {
	return persistRegistry(ctx, registryValue, {
		read: (file) => ctx.project.read(file),
		write: async (file, value) => {
			files.set(file.path, encodeProjectDocument(file, value))
		},
	})
}

export async function file(ctx: ArtContext, path: string) {
	try {
		return await ctx.project.readFile(path)
	} catch (error) {
		if (!isFsError(error, 'ENOENT')) throw error
		return undefined
	}
}

export async function update(
	ctx: ArtContext,
	id: string,
	status: RegistryEntry['status'],
	mattingUnavailableIssue?: string,
) {
	const resolved = await registry(ctx)
	const entry = resolved.entries.find((item) => item.id === id)
	if (!entry) throw new Error(`Unregistered asset: ${id}`)
	entry.status = status
	if (mattingUnavailableIssue)
		entry.mattingUnavailableIssue = mattingUnavailableIssue
	else delete entry.mattingUnavailableIssue
	await persistRegistry(ctx, resolved)
}

export function saveStatus(
	ctx: ArtContext,
	id: string,
	status: RegistryEntry['status'],
) {
	return writeRegistry(ctx, () => update(ctx, id, status))
}

export function writeRegistry<T>(ctx: ArtContext, operation: () => Promise<T>) {
	return withResourceLock(ctx.project, artRegistryResource, operation)
}

export function nativeSize(ctx: ArtContext, portrait: boolean) {
	const { family, nativeMaxEdge } = ctx.options.image
	return imageSize(resolveImageCapabilities(family), nativeMaxEdge, portrait)
}

export function outputSize(ctx: ArtContext, portrait: boolean): Dimensions {
	if (portrait) return { width: 2048, height: 3072 }
	return ctx.options.resolution === '4K'
		? { width: 3840, height: 2160 }
		: { width: 2560, height: 1440 }
}

export function styleReferences(style: Style): Drawing['references'] {
	// No cap here: the product rule (1 main visual + at most 2 supplemental)
	// is enforced when the visual confirmation is written, so the bible never
	// holds more style references; the provider-side reference budget is
	// applied where the references are consumed (imageReferenceLimit).
	return (style.references ?? []).map(({ path, description }) => ({
		path,
		role: 'style',
		label: description,
	}))
}

export function configuredProfile(ctx: ArtContext): Profile {
	return {
		mode: ctx.options.image.postProcess,
		tier: ctx.options.image.upscaleTier,
	}
}

export function resizeProfile(ctx: ArtContext): Profile {
	return { mode: 'off', tier: ctx.options.image.upscaleTier }
}

export function agentContext(ctx: ArtContext, connection: TextConnection) {
	const model = buildTextModel(connection)
	const stream = createTextStream({
		fetch: ctx.options.replay
			? createReplayFetch(ctx.options.replay)
			: undefined,
	})
	return {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('draw', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: connection.apiKey,
					signal: ctx.options.signal,
				} as Parameters<typeof stream>[2]),
			),
		apiKey: connection.apiKey,
		db: ctx.project.database,
		signal: ctx.options.signal,
	} satisfies AgentContext
}
