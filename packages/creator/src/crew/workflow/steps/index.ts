import { checkStepExecutor } from './check'
import { directStepExecutor } from './direct'
import { inspectStepExecutor } from './inspect'
import { paintStepExecutor } from './paint'
import { publishStepExecutor } from './publish'
import { reviewStepExecutor } from './review'
import type { StepExecutor } from './types'
import { writeStepExecutor } from './write'

export {
	buildOutlinePrompt,
	checkStepExecutor,
	hasPersistedOutline,
} from './check'
export { directStepExecutor } from './direct'
export {
	assetRecordToPoolTask,
	checkStepGate,
	collectPendingChapterAssets,
	collectPendingInitialVisualTasks,
	computeStepInputHash,
	computeWorkflowStepHash,
	defaultAnchorForRole,
	emitStepResult,
	extractTextFromAssistantMessage,
	findOrCreateAnchoredSession,
} from './helpers'
export {
	defaultInspectAsset,
	inspectStepExecutor,
	runStyleVisualInspection,
} from './inspect'
export {
	defaultPaintAsset,
	executeAssetBatch,
	paintStepExecutor,
	runSingleAsset,
	runStyleVisualPaint,
} from './paint'
export {
	isChapterAlreadyPublishedAndSettled,
	publishStepExecutor,
} from './publish'
export {
	extractLatestReviewVerdict,
	formatReviewRevisionPrompt,
	type ReviewDownstreamProposal,
	type ReviewRoundOutcome,
	reviewStepExecutor,
} from './review'
export type {
	CrewWorkflowSchedulerOptions,
	DirectRoleChatInput,
	DirectRoleChatResult,
	FindOrCreateAnchoredSessionInput,
	SchedulerEvent,
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
	StepRunRoleTurnInput,
} from './types'
export {
	type PreparedWriterExecution,
	prepareWriterExecution,
	runWriterRevision,
	writeStepExecutor,
} from './write'

export function createDefaultStepExecutors(): StepExecutor[] {
	return [
		writeStepExecutor,
		reviewStepExecutor,
		directStepExecutor,
		paintStepExecutor,
		inspectStepExecutor,
		publishStepExecutor,
		checkStepExecutor,
	]
}

export function findStepExecutor(
	executors: readonly StepExecutor[],
	stepId: string,
): StepExecutor | undefined {
	return executors.find((executor) => executor.matches(stepId))
}
