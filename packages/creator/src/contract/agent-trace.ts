import {
	unknown as anyValue,
	arr,
	bool,
	int,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	str,
	union,
} from '@earendil-works/pi-schema'
import { workTarget } from './editor'

/**
 * Contract of the run-history page: read-only workflow projections over the
 * run journal (`agent_run`/`agent_event` tables) plus the persisted round
 * images (`trace_image`). `agentTrace.workflows` lists executions newest
 * first, `agentTrace.workflow` expands one execution's steps and items,
 * `agentTrace.item` opens one unit of work with full run payloads and its
 * rendered images.
 */

const id = str({ minLength: 1 })
const runStatus = oneOf([
	'running',
	'ok',
	'partial',
	'escalated',
	'interrupted',
])
const usage = obj({
	input: num(),
	output: num(),
	cacheRead: num(),
	cacheWrite: num(),
	totalTokens: num(),
})
const runSummary = obj({
	runId: id,
	parentRunId: nullable(id),
	workflowId: id,
	reusedFromRunId: nullable(id),
	stage: id,
	scopeKey: id,
	chapterId: nullable(id),
	sceneId: nullable(id),
	assetId: nullable(id),
	promptId: id,
	promptVersion: int({ minimum: 1 }),
	role: id,
	model: id,
	status: runStatus,
	reason: nullable(str()),
	startedAt: num(),
	endedAt: nullable(num()),
	usage: nullable(usage),
	unresolvedCount: int({ minimum: 0 }),
})
const event = obj({
	seq: int({ minimum: 1 }),
	kind: oneOf([
		'request',
		'model_attempt',
		'cache',
		'tool_call',
		'tool_result',
		'verify',
		'budget',
		'retry',
		'compact',
		'error',
	]),
	at: num(),
	payload: anyValue(),
})
const stats = obj({
	turns: int({ minimum: 0 }),
	toolCalls: int({ minimum: 0 }),
	verifyAttempts: int({ minimum: 0 }),
	verifyRejections: int({ minimum: 0 }),
	compactions: int({ minimum: 0 }),
	retries: int({ minimum: 0 }),
})

/**
 * Workflow projection of the run journal (the run-history page).
 *
 * A *workflow* is one execution of a production pipeline, assembled from the
 * raw `agent_run` rows:
 * - `preparation`: the work's preparation pipeline (one per work, key
 *   `preparation`): preview → synthesis → screening → candidates.
 * - `chapter`: one production attempt of one chapter (retry/redo start a new
 *   attempt): write → review → stage → draw.
 * - `agent`: one Novelive Agent turn with its sub-agents.
 * - `redraw`: one creator-requested regeneration of one image outside the
 *   two pipelines above (editor / bible / chat redraws).
 *
 * A workflow has ordered *steps*; a step holds *items* (one unit of work:
 * a chapter preview segment, an entity card, one illustration, one asset,
 * one scene); an item holds the *runs* (attempts) that worked on it.
 *
 * Status vocabulary (`flowStatus`), derived from run statuses:
 * running → `running`; ok → `done`; partial / escalated → `attention`
 * (needs the creator); interrupted → `stopped`. A step/workflow is
 * `running` when any of its items runs, else `attention` when any item's
 * latest attempt needs attention, else `stopped` when any is stopped, else
 * `done`. `waiting` only appears on steps that have not started yet.
 *
 * Subjects never carry display copy: ids plus resolved *content* names
 * (character / costume / location / entity names from the bible, the source
 * illustration path). The UI composes localized labels from them.
 */
const workflowKind = oneOf(['preparation', 'chapter', 'agent', 'redraw'])
const flowStatus = oneOf(['running', 'done', 'attention', 'stopped'])
const stepStatus = oneOf(['waiting', 'running', 'done', 'attention', 'stopped'])
const stepId = oneOf([
	'preview',
	'synthesis',
	'screening',
	'candidates',
	'write',
	'review',
	'stage',
	'draw',
	'agent',
	'subagent',
])
const subject = obj({
	chapterId: nullable(id),
	sceneId: nullable(id),
	assetId: nullable(id),
	/** Chat session of an `agent` workflow / item. */
	sessionId: nullable(id),
	/**
	 * Resolved content names, most general first (e.g. character name,
	 * costume name). Empty when nothing resolves; never raw ids.
	 */
	names: arr(str()),
	/** Source illustration path (screening items). */
	sourcePath: nullable(str()),
	/** 1-based ordinal inside the subject: preview segment, candidate, batch. */
	ordinal: nullable(int({ minimum: 1 })),
})
const workflowSummary = obj({
	workflowKey: id,
	kind: workflowKind,
	subject,
	/** 1-based execution number for the same subject (chapter attempts). */
	attempt: int({ minimum: 1 }),
	status: flowStatus,
	startedAt: num(),
	endedAt: nullable(num()),
	/**
	 * Time models actually worked: the union of the runs' intervals (a
	 * running run counts until now). Wall-clock end−start spans app restarts
	 * and idle gaps, so durations shown to the creator use this.
	 */
	activeMs: num({ minimum: 0 }),
	usage: nullable(usage),
	/** Images generated inside this workflow (draw candidates rendered). */
	images: int({ minimum: 0 }),
	runCount: int({ minimum: 0 }),
	/** Compact pipeline strip, in pipeline order. */
	steps: arr(
		obj({
			id: stepId,
			status: stepStatus,
			done: int({ minimum: 0 }),
			total: int({ minimum: 0 }),
		}),
	),
})
const itemSummary = obj({
	itemKey: id,
	/** Prompt id of the item's latest run (e.g. `synthesis.entity-card`). */
	operation: id,
	subject,
	status: flowStatus,
	startedAt: num(),
	endedAt: nullable(num()),
	activeMs: num({ minimum: 0 }),
	usage: nullable(usage),
	/** Runs that worked on this item (draw: painter + audit runs). */
	attempts: int({ minimum: 1 }),
	/** The latest run reused a cached result instead of calling a model. */
	reused: bool(),
	/** Cache-relative image path of the item's latest image, if any. */
	thumbnail: nullable(str({ minLength: 1 })),
	/** Short plain-text gist of the result or failure (≤ 160 chars). */
	excerpt: nullable(str()),
})
const workflowStep = obj({
	id: stepId,
	status: stepStatus,
	startedAt: nullable(num()),
	endedAt: nullable(num()),
	activeMs: num({ minimum: 0 }),
	done: int({ minimum: 0 }),
	total: int({ minimum: 0 }),
	items: arr(itemSummary),
})
const visualAudit = obj({
	passed: bool(),
	/** Named audit dimensions (identity, anchors, …) scored 0–1. */
	scores: arr(obj({ check: id, score: num() })),
	failedChecks: arr(str()),
	feedback: str(),
})
const traceImage = obj({
	/** 1-based painter round within the item. */
	round: int({ minimum: 1 }),
	/** 0-based candidate index within the round. */
	index: int({ minimum: 0 }),
	/** Cache-relative path; null when the cache file was swept. */
	cachePath: nullable(str({ minLength: 1 })),
	at: num(),
	auditRunId: nullable(id),
	audit: nullable(visualAudit),
})
const runDetail = obj({
	summary: runSummary,
	stats,
	events: arr(event),
	result: opt(anyValue()),
	unresolved: opt(anyValue()),
})

export const agentTraceCommands = {
	'agentTrace.workflows': {
		input: obj({
			...workTarget,
			kind: opt(workflowKind),
			chapterId: opt(id),
			status: opt(flowStatus),
			/** Opaque cursor from the previous page. */
			cursor: opt(str()),
			limit: opt(int({ minimum: 1, maximum: 100 })),
		}),
		/** Newest first (by latest activity); running workflows first. */
		output: obj({
			workflows: arr(workflowSummary),
			cursor: opt(str()),
		}),
	},
	'agentTrace.workflow': {
		input: obj({ ...workTarget, workflowKey: id }),
		output: union([
			obj({
				found: oneOf([true]),
				summary: workflowSummary,
				steps: arr(workflowStep),
			}),
			obj({ found: oneOf([false]) }),
		]),
	},
	'agentTrace.item': {
		input: obj({ ...workTarget, workflowKey: id, itemKey: id }),
		output: union([
			obj({
				found: oneOf([true]),
				item: itemSummary,
				/** Runs oldest first, full payloads. */
				runs: arr(runDetail),
				/** Draw items: every rendered candidate, oldest first. */
				images: arr(traceImage),
				/** Screening items: the source illustration, cache-relative. */
				sourceImage: nullable(str({ minLength: 1 })),
				/**
				 * Draw items: the asset's / candidate's current file on disk
				 * (cache-relative), whatever round produced it; null if none yet.
				 */
				currentImage: nullable(str({ minLength: 1 })),
			}),
			obj({ found: oneOf([false]) }),
		]),
	},
} as const
