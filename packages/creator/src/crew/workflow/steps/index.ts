import { checkStepExecutor } from './check'
import { directStepExecutor } from './direct'
import { inspectStepExecutor } from './inspect'
import { paintStepExecutor } from './paint'
import { publishStepExecutor } from './publish'
import { reviewStepExecutor } from './review'
import type { StepExecutor } from './types'
import { writeStepExecutor } from './write'

export { checkStepExecutor } from './check'

export {
	assetRecordToPoolTask,
	checkStepGate,
	collectPendingChapterAssets,
	collectPendingInitialVisualTasks,
	computeStepInputHash,
	computeWorkflowStepHash,
	defaultAnchorForRole,
	extractTextFromAssistantMessage,
	findOrCreateAnchoredSession,
} from './helpers'
export { runStyleVisualInspection } from './inspect'
export {
	defaultPaintAsset,
	runSingleAsset,
	runStyleVisualPaint,
} from './paint'
export {
	isChapterAlreadyPublishedAndSettled,
	publishStepExecutor,
} from './publish'
export type { ReviewRoundOutcome } from './review'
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
