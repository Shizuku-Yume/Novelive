/**
 * Creator host runtime public barrel.
 * Convention: adding a new capability to the host runtime requires adding ONLY
 * one entry to `HOST_HANDLER_MODULES` in `./modules.ts`.
 */
export { createCrewModelResolver } from './crew-bridge'
export { HOST_HANDLER_MODULES, registerHostHandlers } from './modules'
export { createCreatorRuntime } from './runtime'
export type {
	CapabilityHandlerModule,
	CommandRegistryLike,
	CreatorRuntime,
	CreatorRuntimeOptions,
	HostHandlerContext,
} from './types'
