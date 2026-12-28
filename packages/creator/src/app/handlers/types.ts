import type {
	CrewStreamBus,
	RoleSessionRuntime,
	SessionDeltaPayload,
} from '../../agent-runtime'
import type {
	CommandInput,
	CommandOutput,
	crewCommands,
	EventEnvelope,
	WriterSettings,
} from '../../contract'
import type {
	CrewConfigLike,
	CrewWorkflowScheduler,
	CrewWorkflowSchedulerOptions,
	VerifyRequest,
	WorkRoleModelOverrides,
	WriterConfigSnapshot,
} from '../../crew'
import type { CrewRole, DomainProject, WorkStyleLoader } from '../../domain'
import type { SampleDrawingReceipt } from '../../domain/sample'

import type {
	CapabilityHandlerModule,
	CommandRegistryLike,
} from '../../registry'

export type { CapabilityHandlerModule, CommandRegistryLike }

export interface CrewResolvedModelTarget {
	model: Parameters<RoleSessionRuntime['runSession']>[0]['model']
	apiKey?: string
}

export interface CrewAppDependencies {
	onWorkRenamed?: (
		workId: string,
		directory: string,
		title: string,
	) => Promise<void>
	saveWorkflowPreset?: (
		name: string,
		steps: import('../../contract/settings').WorkflowStepDto[],
	) => Promise<void>

	cacheDir: string
	listBoundWorkIds?: () => Promise<string[]>
	verifyModelRequest?: VerifyRequest
	resolveProjectDir: (workId: string) => Promise<string | null>
	/** 打开一份导入的作品包；用完由调用方关闭。 */
	openInstalled?: (
		workId: string,
		version: number,
	) => Promise<{ project: DomainProject; dataDir: string } | undefined>
	publishEvent: (envelope: EventEnvelope) => void
	/** 画一张横幅图或透明底立绘，不登记成作品素材。 */
	drawPicture?: {
		(
			project: DomainProject,
			workId: string,
			request: {
				prompt: string
				references: Buffer[]
				transparent?: boolean
				signal: AbortSignal
				sample?: SampleDrawingReceipt
				configRevision?: string
				checkBasis?: () => Promise<() => void>
			},
		): Promise<Buffer>
		pin?(): Promise<{ revision: string; referenceLimit: number }>
	}
	loadWorkStyle?: WorkStyleLoader
	readCrewConfig?: () => Promise<CrewConfigLike>
	readImagePause?: CrewWorkflowSchedulerOptions['readImagePause']
	resumeImageQuota?: () => Promise<void>
	resolveModel?: ((
		role: CrewRole,
		context: {
			workId: string
			sessionId: string
			isPainterVariant?: boolean
			workOverrides?: WorkRoleModelOverrides
			stepBinding?: import('../../contract/config-schema').RoleModelBinding
		},
	) => Promise<CrewResolvedModelTarget>) & {
		preflight?: import('../../config').ConfigStore['preflight']
	}
	toolContextFactory?: CrewWorkflowSchedulerOptions['toolContextFactory']
	streamFn?: CrewWorkflowSchedulerOptions['streamFn']
	fetch?: CrewWorkflowSchedulerOptions['fetch']
	paintAsset?: CrewWorkflowSchedulerOptions['paintAsset']
	inspectAsset?: CrewWorkflowSchedulerOptions['inspectAsset']
	writerCatalog?: Pick<
		import('../../config').ConfigStore,
		'readWriterCatalog' | 'updateWriterCatalog'
	>
	readWriterConfig?: () => Promise<WriterSettings>
	onRestoreWriterConfig?: (
		workId: string,
		snapshot: WriterConfigSnapshot,
		signal?: AbortSignal,
	) => Promise<void> | void
	onActiveChange?: (workId: string, active: boolean) => void
	onSettingsSaved?: (workId: string) => void
}

export type CrewCommandName = keyof typeof crewCommands | 'config.preflight'

export type CrewCommandHandlers = {
	[K in CrewCommandName]: (
		input: CommandInput<K>,
		signal: AbortSignal,
	) => Promise<CommandOutput<K>>
}

export type CrewCommandRegistryLike = {
	register<K extends keyof CrewCommandHandlers>(
		name: K,
		handler: CrewCommandHandlers[K],
	): void
}

export interface WorkTurn {
	controller: AbortController
	settled: Promise<void>
	sessionId?: string
	run?: Promise<void>
}

export interface CrewHandlerContext {
	readonly deps: CrewAppDependencies
	readonly streamBus: CrewStreamBus
	readonly runtimes: Map<string, RoleSessionRuntime>
	readonly subscribedSessions: Map<
		string,
		{ workId: string; unsubscribe: () => void }
	>
	readonly activeSessionTurns: Map<string, AbortController>
	readonly sessionDeltaTail: Map<string, string>
	readonly manuallyStoppedWorks: Set<string>
	readonly workTurns: Map<string, Set<WorkTurn>>
	readonly workStops: Map<string, Promise<CommandOutput<'crew.stop'>>>
	isClosed(): boolean
	ensureRecovered(): Promise<void>
	getScheduler(): CrewWorkflowScheduler | null
	openProjectForWork(workId: string): Promise<DomainProject>
	getRoleRuntime(workId: string, project: DomainProject): RoleSessionRuntime
	ensureScheduler(workId: string, project: DomainProject): CrewWorkflowScheduler
	publishWorkEvent(workId: string, event: EventEnvelope['event']): void
	publishSessionDeltaEvent(delta: SessionDeltaPayload): void
	publishAlert(
		workId: string,
		payload: import('../../domain/alerts').AlertRequest,
	): void
	copyProjectImageToCache(
		project: Pick<DomainProject, 'root' | 'exists' | 'readFile'>,
		relativePath: string,
	): Promise<string | undefined>
	withWorkTurn<T>(
		workId: string,
		fn: (turn: WorkTurn) => Promise<T>,
	): Promise<T>
	runWrapped<T>(fn: () => Promise<T>): Promise<T>
}
