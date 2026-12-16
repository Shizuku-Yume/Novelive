import { createDisplayTextResolver } from '../../../domain/assets'
import { createBibleResolveConflictTool } from './conflict'
import { createBibleReadTool } from './read'
import { createBibleSearchTool } from './search'
import type { BibleToolsContext } from './types'
import { createBibleWriteTool } from './write'

export type {
	BibleEntryWithProvenance,
	BibleReadCollection,
	BibleReadDetails,
	BibleResolveConflictDetails,
	BibleSearchDetails,
	BibleSearchHit,
	BibleToolsContext,
	BibleWriteDetails,
} from './types'

export function createBibleTools(ctx: BibleToolsContext) {
	const deps = {
		resolveDisplayText: createDisplayTextResolver(ctx.project, ctx.workId),
	}
	return [
		createBibleReadTool(ctx),
		createBibleSearchTool(ctx),
		createBibleWriteTool(ctx, deps),
		createBibleResolveConflictTool(ctx, deps),
	]
}
