import type { AssetRegistry } from '@novelive/format/model'
import type { ConfigCipher, ConfigStore } from '../../config'
import type {
	BibleChangedEvent,
	ChapterChangedEvent,
	CreatorFrame,
	EventEnvelope,
} from '../../contract'
import type { Project } from '../../project'
import type {
	CapabilityHandlerModule,
	CommandRegistryLike,
	Registry,
} from '../../registry'
import type { ReplayOptions } from '../../replay'
import type { CrewAppRuntime } from '../runtime'

export type { CapabilityHandlerModule, CommandRegistryLike }

export type CreatorRuntimeOptions = {
	/** Creator data directory (config store, project bindings, cache). */
	dataDir: string
	/** Creator generation stamped on every published frame. */
	generation: number
	/**
	 * Receives every event frame the runtime publishes. Events published
	 * before a sink attaches are dropped, matching the utility-process
	 * transport where frames only flow once the port connects.
	 */
	onEvent?: (frame: CreatorFrame) => void
	/** Receives production busy/idle transitions. */
	onActive?: (active: boolean) => void
	/**
	 * Cipher sealing config secrets. Required — there is no default key
	 * anywhere in this package: the desktop utility process receives a random
	 * data key from the main process, the dev bridge and tests inject their
	 * own explicit keys.
	 */
	cipher: ConfigCipher
	/**
	 * Whether the OS keychain protects the data key. Surfaced through the
	 * config snapshot as `secretStorage.protected`; false means secrets are
	 * only obfuscated (Linux without a secret service).
	 */
	keychainAvailable: boolean
	/** Sends trashed project folders to the OS trash via the host process. */
	trashItems?: (paths: readonly string[]) => Promise<void>
}

export type CreatorRuntime = {
	registry: Registry
	config: ConfigStore
	dataDir: string
	cacheDir: string
	/** True once shutdown has started; no new sessions open afterwards. */
	closing(): boolean
	/**
	 * Attaches the event sink after construction (the transport connects).
	 * Pass undefined to detach; frames published while detached are dropped.
	 */
	attachEventSink(sink: ((frame: CreatorFrame) => void) | undefined): void
	/** Drains production, chats and editor sessions (idempotent). */
	shutdown(): Promise<void>
}

export interface PlayerLoadTrackerLike {
	track<T>(workId: string, load: () => Promise<T>): Promise<T>
	settle(workId: string): Promise<void>
}

export interface EventReplayLike {
	list(
		scopeId: string,
		afterSeq: number,
		scope?: EventEnvelope['scope'],
	): {
		events: EventEnvelope[]
		gap: boolean
	}
}

export interface EditorSessionManager {
	editorWork(workId: string): Promise<{ project: Project; volumeId: string }>
	releaseWorkSessions(workId: string): Promise<void>
	shutdown(): Promise<void>
}

export type ResolveProjectRegistryFn = (
	project: Project,
	scope: { level: 'work'; volumeId: string; workId: string },
) => Promise<AssetRegistry>

export interface HostHandlerContext {
	readonly dataDir: string
	readonly cacheDir: string
	readonly generation: number
	readonly config: ConfigStore
	readonly crewApp: CrewAppRuntime
	readonly events: EventReplayLike
	readonly playerLoads: PlayerLoadTrackerLike
	readonly editorSessions: EditorSessionManager
	readonly referenceCopyMemo: Map<string, string>
	readonly assetResolveMemo: Map<string, string>
	readonly trashItems?: (paths: readonly string[]) => Promise<void>
	publish(envelope: EventEnvelope): void
	publishConfigChanged(): void
	publishLibraryChanged(workId: string): void
	publishBibleChanged(payload: BibleChangedEvent['payload']): void
	publishChapterChanged(payload: ChapterChangedEvent['payload']): void
	strictReplayOptions(): ReplayOptions | undefined
	readBindingDir(workId: string): Promise<string | undefined>
	rememberBinding(
		workId: string,
		directory: string,
		title?: string,
	): Promise<void>
	forgetBinding(workId: string): Promise<void>
	evictWorkSessions(workId: string): Promise<void>
	releaseWorkSessions(workId: string): Promise<void>
	resolveProjectRegistry: ResolveProjectRegistryFn
}
