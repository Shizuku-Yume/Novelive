import { createSourceEditVolumesTool } from './edit-volumes'
import { createSourceReadNotesTool, createSourceReadTool } from './read'
import { createSourceScreenIllustrationsTool } from './screen-illustrations'
import { createSourceSearchTool } from './search'
import type { SourceToolsContext } from './types'

export { boundedChapters } from './helpers'

export function createSourceTools(ctx: SourceToolsContext) {
	const sourceReadTool = createSourceReadTool(ctx)
	const sourceReadNotesTool = createSourceReadNotesTool(ctx)
	const sourceSearchTool = createSourceSearchTool(ctx)
	const sourceEditVolumesTool = createSourceEditVolumesTool(ctx)
	const sourceScreenIllustrationsTool = createSourceScreenIllustrationsTool(ctx)

	return [
		sourceReadTool,
		sourceReadNotesTool,
		sourceSearchTool,
		sourceEditVolumesTool,
		sourceScreenIllustrationsTool,
	]
}

export type {
	IllustrationCategory,
	IllustrationDecision,
	IllustrationListItem,
	IllustrationScreeningEntry,
	SourceEditVolumesDetails,
	SourceIndexPort,
	SourceParagraphItem,
	SourceReadDetails,
	SourceReadNotesDetails,
	SourceScreenIllustrationsDetails,
	SourceSearchDetails,
	SourceSearchHitItem,
	SourceToolsContext,
} from './types'
