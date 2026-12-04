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
 * Contract of the agent trace viewer: read-only queries over the run journal
 * (`agent_run`/`agent_event` tables). `agentTrace.runs` lists runs filtered by
 * chapter/stage with pagination; `agentTrace.run` expands one run with derived
 * loop statistics and its event stream. Raw payloads are opt-in via
 * `detail: 'full'` so the creator-facing default stays compact.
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
const detail = opt(oneOf(['summary', 'full']))
const filter = {
	chapterId: opt(id),
	stage: opt(id),
	workflowId: opt(id),
}

export const agentTraceCommands = {
	'agentTrace.runs': {
		input: obj({
			...workTarget,
			...filter,
			page: opt(int({ minimum: 0 })),
			pageSize: opt(int({ minimum: 1, maximum: 100 })),
		}),
		output: obj({
			runs: arr(runSummary),
			stages: arr(id),
			page: int({ minimum: 0 }),
			pageSize: int({ minimum: 1 }),
			total: int({ minimum: 0 }),
			hasMore: bool(),
		}),
	},
	'agentTrace.run': {
		input: obj({ ...workTarget, runId: id, detail }),
		output: union([
			obj({
				found: oneOf([true]),
				summary: runSummary,
				stats,
				events: arr(event),
				result: opt(anyValue()),
				unresolved: opt(anyValue()),
			}),
			obj({ found: oneOf([false]) }),
		]),
	},
	/**
	 * IPC-09：一章的持久化运行记录（写／审稿／演出），从 project.db 的
	 * run journal 按步骤尝试（workflow 身份）聚合重建。创作端重启后内存里
	 * 的事件缓冲蒸发，journal 行仍在——制作页的运行记录抽屉用它打底，
	 * 实时事件流继续补增量；两路按 runId 去重合并（事件的 runId 与这里的
	 * runId 同指一次步骤尝试；见 agent/trace.ts 的语义注释）。出图记录
	 * journal 里没有章节归属，仍只由事件缓冲/实时流提供。
	 */
	'agentTrace.chapterRecords': {
		input: obj({ ...workTarget, chapterId: id }),
		output: obj({
			records: arr(
				obj({
					step: oneOf(['write', 'review', 'stage']),
					status: oneOf(['running', 'done', 'failed', 'cancelled']),
					detail: opt(str()),
					runId: id,
					seq: num(),
					at: str(),
				}),
			),
		}),
	},
} as const
