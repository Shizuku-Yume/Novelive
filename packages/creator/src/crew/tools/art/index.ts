import type { CrewTool } from '../../../agent-runtime'
import { createAssetsAdoptTool } from './adopt'
import { createAssetsReadTool } from './assets-read'
import { createArtDirectTool } from './direct'
import { createArtInspectTool } from './inspect'
import { createArtPaintTool } from './paint'
import type { ArtToolsContext } from './types'

export function createArtTools(ctx: ArtToolsContext): CrewTool[] {
	const assetsRead = createAssetsReadTool(ctx)
	const artDirect = createArtDirectTool(ctx)
	const artPaint = createArtPaintTool(ctx)
	const artInspect = createArtInspectTool(ctx)

	return [
		assetsRead,
		createAssetsAdoptTool(ctx),
		artDirect,
		artPaint,
		artInspect,
	] as CrewTool[]
}

export type { AssetsAdoptDetails } from './adopt'
export { mergeSynonymousExpressions } from './directives'
export { depictedCharacters, designReference, mentions } from './figures'
export {
	ART_FINISH_SENTENCE,
	ART_SPRITE_LIGHTING,
	ART_SPRITE_MARGINS,
	buildAppearanceLock,
	buildColorLock,
	compileArtPrompt,
} from './prompt'
export {
	generatePlaceholderWebp,
	runDeterministicImageChecks,
} from './technical-check'
export type {
	ArtImageEngine,
	ArtImageRenderRequest,
	ArtImageRenderResult,
	ArtPaintReference,
	ArtPromptInput,
	ArtTechnicalCheckResult,
	ArtToolsContext,
	DirectiveInputItem,
	ExistingAssetCandidate,
	PlannedAssetInputItem,
	StyleAuditItems,
	VisualAuditScores,
} from './types'
