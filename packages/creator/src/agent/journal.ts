import { createHash } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { InputLike, PromptRef, RunScope } from './kernel-types.js'

/**
 * Canonical JSON: object keys sorted, undefined dropped. Stable across
 * structurally-equal inputs so equal logical units share one input hash.
 */
export function canonicalJson(value: InputLike | undefined): string {
	if (value === undefined) return 'null'
	if (value === null || typeof value !== 'object') return JSON.stringify(value)
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item)).join(',')}]`
	const record = value as { readonly [key: string]: InputLike | undefined }
	const entries = Object.keys(record)
		.sort()
		.filter((key) => record[key] !== undefined)
		.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
	return `{${entries.join(',')}}`
}

export type ModelIdentityInput = Pick<Model<Api>, 'id' | 'api' | 'baseUrl'>

export interface ModelIdentity {
	model: string
	api: string
	endpoint: string | null
}

/** Query parameter names that carry credentials, never endpoint identity. */
const CREDENTIAL_QUERY_PARAMS: Record<string, true> = {
	key: true,
	api_key: true,
	apikey: true,
	token: true,
	access_token: true,
}

/**
 * Canonical query string for endpoint identity: parameters sorted by name
 * (then value, so duplicate names order stably), credential parameters
 * dropped. Returns '' when nothing identifying remains.
 */
function canonicalQuery(url: URL): string {
	const params = [...url.searchParams]
		.filter(([name]) => !CREDENTIAL_QUERY_PARAMS[name.toLowerCase()])
		.sort(([nameA, valueA], [nameB, valueB]) =>
			nameA === nameB
				? valueA < valueB
					? -1
					: valueA > valueB
						? 1
						: 0
				: nameA < nameB
					? -1
					: 1,
		)
	if (params.length === 0) return ''
	const query = new URLSearchParams()
	for (const [name, value] of params) query.append(name, value)
	return `?${query.toString()}`
}

/**
 * Credential-free model identity shared by run-journal hashing and
 * volume-preparation file fingerprints: model id, wire API, and normalized
 * endpoint origin + path + canonical query. Userinfo and fragment are
 * excluded (never part of an endpoint's routing identity); the query is
 * kept because relay deployments route or version through it
 * (`?route=fast`, `?version=2026-01`) and two configurations that differ
 * only there are different endpoints whose outputs must never be reused
 * across each other. The query is canonicalized by sorting parameters so
 * semantically identical URLs share one identity. Parameters carrying
 * credentials — matching CREDENTIAL_QUERY_PARAMS exactly — are dropped so
 * rotating an in-URL key never invalidates the journal.
 */
export function modelIdentity(model: ModelIdentityInput): ModelIdentity {
	const url = URL.parse(model.baseUrl)
	const endpoint =
		url && url.origin !== 'null'
			? url.origin +
				(url.pathname.replace(/\/+$/, '') || '/') +
				canonicalQuery(url)
			: null
	return {
		model: model.id,
		api: String(model.api),
		endpoint,
	}
}

export function stableInputHash(
	prompt: PromptRef,
	model: ModelIdentityInput,
	input: InputLike,
	contract?: string,
): string {
	return createHash('sha256')
		.update(
			canonicalJson({
				prompt: { id: prompt.id, version: prompt.version },
				...modelIdentity(model),
				input,
				...(contract !== undefined ? { contract } : {}),
			}),
		)
		.digest('hex')
}

/**
 * Output-contract fingerprint for journal reuse: the finish output schema's
 * canonical hash plus the verifier identity the spec declares. Any change to
 * the accepted output shape or to verifier semantics yields a different input
 * hash, so results recorded under the old contract can never be reused.
 * Verifier functions cannot be serialized; `AgentSpec.verifierVersion` is the
 * explicit identity a spec bumps when verifier semantics change.
 */
export function contractFingerprint(
	output: unknown,
	verifierVersion: string,
): string {
	return createHash('sha256')
		.update(
			canonicalJson({
				schema: output as InputLike,
				verifier: verifierVersion,
			}),
		)
		.digest('hex')
}

/**
 * One read-only tool call a run made: the tool, its validated arguments and a
 * digest of the result it returned. Replaying the call against current project
 * state tells whether the run's result still reflects what it read.
 */
export type ToolRead = { tool: string; args: InputLike; digest: string }

export function toolResultDigest(content: unknown, isError: boolean): string {
	return createHash('sha256')
		.update(canonicalJson({ isError, content: content as InputLike }))
		.digest('hex')
}

// The agent_run/agent_event tables are created by project/database.ts
// (migration version 3). This journal reads and writes them; it never creates them.
type RunningRow = {
	runId: string
	scope: RunScope
	prompt: PromptRef
	role: string
	model: string
	api: string
	inputHash: string
	parentRunId?: string
	workflowId: string
	reusedFromRunId?: string
	startedAt: number
}

type FinalRow = {
	status: 'ok' | 'partial' | 'escalated' | 'interrupted'
	resultJson?: string
	unresolvedJson?: string
	usageJson?: string
	reason?: string
	endedAt: number
}

export type ReusedRun<O> = {
	runId: string
	result: O
	status: 'ok' | 'partial'
	unresolved: { pointer: string; reason: string }[]
}

export class AgentRunJournal {
	private readonly statements = new Map<string, StatementSync>()

	constructor(private readonly db: DatabaseSync) {}

	private statement(sql: string) {
		let statement = this.statements.get(sql)
		if (!statement) {
			statement = this.db.prepare(sql)
			this.statements.set(sql, statement)
		}
		return statement
	}

	/**
	 * Insert the new running row. Any older `running` rows for the same scope
	 * key are superseded: they were interrupted mid-flight (process died or the
	 * run was never finalized) and the new run re-does the work from scratch.
	 */
	recordRunning(row: RunningRow) {
		const workId = row.scope.workId
		if (workId === undefined)
			throw new Error('agent runs in the journal require scope.workId')
		const insert = this.statement(`INSERT INTO agent_run
			(run_id, parent_run_id, workflow_id, reused_from_run_id, work_id, stage, scope_key, chapter_id, scene_id, asset_id,
			 prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`)
		const supersede = this.statement(
			`UPDATE agent_run SET status = 'interrupted', ended_at = ?
			 WHERE work_id = ? AND scope_key = ? AND status = 'running' AND run_id <> ?`,
		)
		this.db.exec('BEGIN')
		try {
			if (row.reusedFromRunId === undefined)
				supersede.run(row.startedAt, workId, row.scope.key, row.runId)
			insert.run(
				row.runId,
				row.parentRunId ?? null,
				row.workflowId,
				row.reusedFromRunId ?? null,
				workId,
				row.scope.stage,
				row.scope.key,
				row.scope.chapterId ?? null,
				row.scope.sceneId ?? null,
				row.scope.assetId ?? null,
				row.prompt.id,
				row.prompt.version,
				row.role,
				row.model,
				row.api,
				row.inputHash,
				row.startedAt,
			)
			this.db.exec('COMMIT')
		} catch (error) {
			this.db.exec('ROLLBACK')
			throw error
		}
	}

	parentWorkflowId(workId: string, parentRunId: string): string | undefined {
		const row = this.statement(
			'SELECT workflow_id FROM agent_run WHERE work_id = ? AND run_id = ?',
		).get(workId, parentRunId)
		return row
			? typeof row.workflow_id === 'string'
				? row.workflow_id
				: parentRunId
			: undefined
	}

	finalize(runId: string, row: FinalRow) {
		this.statement(
			`UPDATE agent_run SET status = ?, result_json = ?, unresolved_json = ?,
				 usage_json = ?, reason = ?, ended_at = ? WHERE run_id = ?`,
		).run(
			row.status,
			row.resultJson ?? null,
			row.unresolvedJson ?? null,
			row.usageJson ?? null,
			row.reason ?? null,
			row.endedAt,
			runId,
		)
	}

	recordEvent(runId: string, seq: number, kind: string, payload: unknown) {
		this.statement(
			`INSERT OR REPLACE INTO agent_event (run_id, seq, kind, payload_json, at)
				 VALUES (?, ?, ?, ?, ?)`,
		).run(runId, seq, kind, JSON.stringify(payload ?? {}), Date.now())
	}

	visibleEvidenceIds(runId: string): ReadonlySet<string> {
		const rows = this.statement(
			`SELECT DISTINCT evidence.value AS id
			 FROM agent_event, json_each(payload_json, '$.visibleEvidenceIds') AS evidence
			 WHERE run_id = ? AND kind = 'verify' AND evidence.type = 'text'`,
		).all(runId)
		return new Set(
			rows.flatMap(({ id }) => (typeof id === 'string' ? [id] : [])),
		)
	}

	/**
	 * The latest successful run with the same scope key and input hash; the
	 * caller reuses it once its `reads` are confirmed unchanged.
	 * 'interrupted' means an unfinished run exists for this scope key: the caller
	 * must re-run (and supersede) it. undefined means nothing to reuse.
	 */
	reuse<O>(
		workId: string,
		scopeKey: string,
		inputHash: string,
	): ReusedRun<O> | 'interrupted' | undefined {
		const completed = this.statement(
			`SELECT run_id, status, result_json, unresolved_json FROM agent_run
				 WHERE work_id = ? AND scope_key = ? AND input_hash = ? AND status IN ('ok','partial')
				 AND reused_from_run_id IS NULL
				 ORDER BY ended_at DESC LIMIT 1`,
		).get(workId, scopeKey, inputHash) as
			| {
					run_id: string
					status: 'ok' | 'partial'
					result_json: string | null
					unresolved_json: string | null
			  }
			| undefined
		if (completed?.result_json != null) {
			return {
				runId: completed.run_id,
				result: JSON.parse(completed.result_json) as O,
				status: completed.status,
				unresolved: completed.unresolved_json
					? (JSON.parse(completed.unresolved_json) as {
							pointer: string
							reason: string
						}[])
					: [],
			}
		}
		const running = this.statement(
			`SELECT 1 FROM agent_run WHERE work_id = ? AND scope_key = ? AND status = 'running' LIMIT 1`,
		).get(workId, scopeKey)
		return running ? 'interrupted' : undefined
	}

	/**
	 * The tool reads a finished run made, in call order. undefined when the run
	 * executed a tool (other than its finish tool) whose result was journaled
	 * without a digest — runs recorded before reads were fingerprinted — so
	 * what it read can no longer be checked.
	 */
	reads(runId: string, finishTool: string): ToolRead[] | undefined {
		const rows = this.statement(
			`SELECT payload_json FROM agent_event
				 WHERE run_id = ? AND kind = 'tool_result' ORDER BY seq`,
		).all(runId) as { payload_json: string | null }[]
		const reads: ToolRead[] = []
		for (const row of rows) {
			const payload = JSON.parse(row.payload_json ?? '{}') as {
				tool?: string
				durationMs?: number
				read?: ToolRead
			}
			if (payload.read) reads.push(payload.read)
			// No durationMs: the call was blocked or rejected and never executed.
			else if (payload.tool !== finishTool && payload.durationMs !== undefined)
				return undefined
		}
		return reads
	}

	/**
	 * Mark any left-over `running` rows for a work/stage/prompt as `interrupted`
	 * on startup (for externally-driven loops whose scope keys advance per turn
	 * and therefore are not superseded by a subsequent turn's `recordRunning`).
	 */
	interruptRunning(
		workId: string,
		stage: string,
		promptId: string,
		options?: {
			excludeRunIds?: Iterable<string>
			endedAt?: number
		},
	) {
		const excluded = [...(options?.excludeRunIds ?? [])]
		const endedAt = options?.endedAt ?? Date.now()
		if (excluded.length === 0) {
			this.statement(
				`UPDATE agent_run SET status = 'interrupted', ended_at = ?
					 WHERE work_id = ? AND stage = ? AND prompt_id = ? AND status = 'running'`,
			).run(endedAt, workId, stage, promptId)
			return
		}
		const placeholders = excluded.map(() => '?').join(', ')
		this.db
			.prepare(
				`UPDATE agent_run SET status = 'interrupted', ended_at = ?
				 WHERE work_id = ? AND stage = ? AND prompt_id = ? AND status = 'running'
				 AND run_id NOT IN (${placeholders})`,
			)
			.run(endedAt, workId, stage, promptId, ...excluded)
	}
}
