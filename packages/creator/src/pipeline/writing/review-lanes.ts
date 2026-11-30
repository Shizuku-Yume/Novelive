import type { WorkSettings } from '@novelive/format/model'
import type { CompiledScene } from '@novelive/format/script'
import { formatScene } from '@novelive/format/script'
import {
	type AgentContext,
	runAgent,
	runStructured,
} from '../../agent/index.js'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../../models/text'
import { usagePhase } from '../../usage/index.js'
import type {
	ReviewCategory,
	ReviewInput,
	ReviewIssue,
	ReviewOptions,
} from './review-contract.js'
import {
	type FidelityInput,
	type FidelityOutput,
	fidelitySpec,
} from './review-fidelity.js'
import {
	lineIdsOf,
	sceneParagraphs,
	taggedSource,
} from './review-source-select.js'
import { type StyleInput, type StyleOutput, styleSpec } from './review-style.js'
import type { WriterPresetConfig } from './types.js'

/**
 * First-round lane orchestration: fidelity and style lanes run in parallel
 * per scene, scenes concurrently. Also owns `reviewContext`, the agent
 * context construction shared by the reviewer and writer connections.
 */

export function reviewContext(
	connection: TextConnection,
	options: ReviewOptions,
	preset?: WriterPresetConfig,
): AgentContext {
	const { execution } = options
	const model = buildTextModel(connection)
	const stream = createTextStream({
		fetch: options.fetch,
		...(execution ? { execution, retryOwner: 'transport' as const } : {}),
	})
	const deadlineMs = execution?.remainingMs()
	const { temperature, topP } = preset ?? {}
	return {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('review', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: connection.apiKey,
					signal: streamOptions?.signal ?? options.signal,
					...(temperature !== undefined ? { temperature } : {}),
					...(topP !== undefined ? { samplingParams: { top_p: topP } } : {}),
				} as Parameters<typeof stream>[2]),
			),
		apiKey: connection.apiKey,
		db: options.db,
		signal: options.signal,
		events: options.events,
		...(execution
			? {
					policy: {
						retryOwner: execution.retryOwner,
						maxRetries: execution.remainingRetries(),
						...(deadlineMs !== undefined ? { deadlineMs } : {}),
					},
				}
			: {}),
	}
}

export type LaneResult =
	| { kind: 'ok'; issues: ReviewIssue[] }
	| { kind: 'failed' }
	| { kind: 'policy_blocked' }

function laneOutcome<O>(
	result:
		| { status: 'ok'; value: O }
		| { status: 'partial'; value: O; unresolved?: unknown }
		| { status: 'escalated' }
		| { status: 'policy_blocked' },
	map: (value: O) => ReviewIssue[],
): LaneResult {
	if (result.status === 'policy_blocked') return { kind: 'policy_blocked' }
	if (result.status === 'escalated') return { kind: 'failed' }
	const issues = map(result.value)
	// A `partial` review lane that produced zero verified issues never actually
	// assessed the scene: every submission was rejected or the budget ran out
	// mid-investigation. Treating it as a clean "no issues" review would hide
	// the gap — the scene is unassessed and the chapter must be flagged.
	if (result.status === 'partial' && issues.length === 0)
		return { kind: 'failed' }
	return { kind: 'ok', issues }
}

export async function reviewSceneLanes(
	chapter: ReviewInput,
	scene: CompiledScene['scene'],
	settings: WorkSettings,
	reviewer: AgentContext,
	options: ReviewOptions,
	batchAbort: AbortController,
): Promise<{ fidelity?: LaneResult; style?: LaneResult }> {
	const sceneText = formatScene(scene)
	const paragraphs = sceneParagraphs(chapter, scene)
	const inScene = new Set(paragraphs.map(({ id }) => id))
	const paragraphTexts = new Map(paragraphs.map((p) => [p.id, p.text]))
	const lines = lineIdsOf(scene)
	const jobs: (() => Promise<
		[lane: 'fidelity' | 'style', result: LaneResult]
	>)[] = []
	if (settings.fidelityReview) {
		const spec = fidelitySpec(chapter, paragraphTexts, inScene)
		const input: FidelityInput = {
			language: chapter.language,
			sourceText: taggedSource(paragraphs),
			sceneText,
			paragraphIds: paragraphs.map(({ id }) => id),
			lineIds: lines,
		}
		jobs.push(() =>
			runAgent(
				{
					...spec,
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: scene.id,
						key: `review:fidelity:${chapter.chapterId}:${scene.id ?? scene.source.from}`,
					},
				},
				input,
				reviewer,
			).then((result) => [
				'fidelity' as const,
				laneOutcome(result, (value: FidelityOutput) =>
					value.issues.map((issue) => ({
						id: '',
						category: issue.category as ReviewCategory,
						severity: issue.severity,
						sourceRef: issue.sourceRef,
						scriptRef: { lineIds: issue.scriptRef.lineIds },
						problem: issue.problem,
						...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
						sceneId: scene.id,
					})),
				),
			]),
		)
	}
	if (settings.styleReview) {
		const spec = styleSpec()
		const input: StyleInput = {
			language: chapter.language,
			sceneText,
			lineIds: lines,
		}
		jobs.push(() =>
			runStructured(
				{
					...spec,
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: scene.id,
						key: `review:style:${chapter.chapterId}:${scene.id ?? scene.source.from}`,
					},
				},
				input,
				reviewer,
			).then((result) => [
				'style' as const,
				laneOutcome(result, (value: StyleOutput) =>
					value.issues.map((issue) => ({
						id: '',
						category: 'style' as const,
						severity: issue.severity,
						sourceRef: { paragraphId: scene.source.from, quote: '' },
						scriptRef: { lineIds: issue.scriptRef.lineIds },
						problem: issue.problem,
						...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
						sceneId: scene.id,
					})),
				),
			]),
		)
	}
	const settled = await Promise.allSettled(
		jobs.map(async (job) => {
			try {
				return await job()
			} catch (error) {
				batchAbort.abort(error)
				throw error
			}
		}),
	)
	const out: { fidelity?: LaneResult; style?: LaneResult } = {}
	for (const result of settled) {
		if (result.status === 'rejected') throw result.reason
		const [lane, outcome] = result.value
		out[lane] = outcome
	}
	return out
}
