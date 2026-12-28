/**
 * Crew app command handler registry.
 * Convention: adding a new capability to the crew runtime requires adding ONLY
 * one entry to `CREW_HANDLER_MODULES` below.
 */
import { registerCapabilityHandlers } from '../../registry'
import { alertsHandlerModule } from './alerts'
import { assetHandlerModule } from './assets'
import { bibleAssetsHandlerModule } from './bible-assets'
import { boardHandlerModule } from './board'
import { canvasHandlerModule } from './canvas'
import { crewHandlerModule } from './crew'
import { decisionsHandlerModule } from './decisions'
import { directionHandlerModule } from './direction'
import { impactHandlerModule } from './editor'
import { itemsHandlerModule } from './items'
import { musicHandlerModule } from './music'
import { outlineHandlerModule } from './outline'
import { publicationHandlerModule } from './publication'
import { queueHandlerModule } from './queue'
import { reworkHandlerModule } from './rework'
import { sampleHandlerModule } from './sample'
import { screeningHandlerModule } from './screening'
import { seriesHandlerModule } from './series'
import { sessionsHandlerModule } from './sessions'
import { settingsHandlerModule } from './settings'
import { sideStoryHandlerModule } from './side-story'
import { sourceHandlerModule } from './source'
import { storyHandlerModule } from './story'
import type {
	CapabilityHandlerModule,
	CommandRegistryLike,
	CrewCommandHandlers,
	CrewHandlerContext,
} from './types'
import { workSettingsHandlerModule } from './work-settings'
import { workflowHandlerModule } from './workflow'
import { writerHandlerModule } from './writer'

export { recoverPlaceholderPublications } from './assets'
export { recoverDecisions, refreshQueueReceipts } from './decisions'
export { toCrewQueueSnapshotDto } from './dto'
export {
	recordExternalAssetReplaced,
	recordManualChapterSave,
} from './external-sync'
export { publishItems } from './items'
export { recoverUndispatchedSessionTurns } from './sessions'
export type {
	CapabilityHandlerModule,
	CommandRegistryLike,
	CrewAppDependencies,
	CrewCommandHandlers,
	CrewCommandName,
	CrewCommandRegistryLike,
	CrewHandlerContext,
	CrewResolvedModelTarget,
	WorkTurn,
} from './types'

export const CREW_HANDLER_MODULES: readonly CapabilityHandlerModule<CrewHandlerContext>[] =
	[
		crewHandlerModule,
		seriesHandlerModule,
		directionHandlerModule,
		screeningHandlerModule,
		sideStoryHandlerModule,
		storyHandlerModule,
		settingsHandlerModule,
		boardHandlerModule,
		reworkHandlerModule,
		impactHandlerModule,
		itemsHandlerModule,
		musicHandlerModule,
		alertsHandlerModule,
		decisionsHandlerModule,
		outlineHandlerModule,
		queueHandlerModule,
		publicationHandlerModule,
		sessionsHandlerModule,
		workflowHandlerModule,
		writerHandlerModule,
		sampleHandlerModule,
		canvasHandlerModule,
		workSettingsHandlerModule,
		bibleAssetsHandlerModule,
		assetHandlerModule,
		sourceHandlerModule,
	]

function registerCrewHandlers(
	registry: CommandRegistryLike,
	ctx: CrewHandlerContext,
) {
	return registerCapabilityHandlers(registry, CREW_HANDLER_MODULES, ctx)
}

export function collectCrewHandlers(
	ctx: CrewHandlerContext,
): CrewCommandHandlers {
	const handlers: Record<
		string,
		(input: unknown, signal: AbortSignal) => Promise<unknown>
	> = {}
	const collector: CommandRegistryLike = {
		register(name, handler) {
			handlers[name] = async (input, signal) =>
				await handler(input as never, signal)
		},
	}
	registerCrewHandlers(collector, ctx)
	return handlers as unknown as CrewCommandHandlers
}
