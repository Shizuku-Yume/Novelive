/**
 * Host runtime command handler registry.
 * Convention: adding a new capability to the host runtime requires adding ONLY
 * one entry to `HOST_HANDLER_MODULES` below.
 */
import { registerCapabilityHandlers } from '../../registry'
import { bibleHostModule } from './bible'
import { configHostModule } from './config'
import { editorHostModule } from './editor'
import { eventsHostModule } from './events'
import { importHostModule } from './import'
import { libraryHostModule } from './library'
import { modelsHostModule } from './models'
import { productionHostModule } from './production'
import { styleLibraryHostModule } from './style-library'
import type {
	CapabilityHandlerModule,
	CommandRegistryLike,
	HostHandlerContext,
} from './types'
import { usageHostModule } from './usage'

export const HOST_HANDLER_MODULES: readonly CapabilityHandlerModule<HostHandlerContext>[] =
	[
		configHostModule,
		modelsHostModule,
		libraryHostModule,
		usageHostModule,
		bibleHostModule,
		productionHostModule,
		editorHostModule,
		importHostModule,
		styleLibraryHostModule,
		eventsHostModule,
	]

export function registerHostHandlers(
	registry: CommandRegistryLike,
	ctx: HostHandlerContext,
) {
	return registerCapabilityHandlers(registry, HOST_HANDLER_MODULES, ctx)
}
