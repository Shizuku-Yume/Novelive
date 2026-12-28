import { DatabaseSync } from 'node:sqlite'

// Compare up to four different expressions of the same outfit. The unit is a
// target, not an attempt: a correction cannot be planned before its feedback.
function expressions(db: DatabaseSync) {
	const rows = db
		.prepare(`WITH candidates AS (
		SELECT a.work_id, a.batch_id, a.asset_id, c.base_asset_id,
			json_extract(c.base_ref_json,'$.contentId') AS pose,
			json_extract(c.style_ref_json,'$.contentId') AS style,
			c.created_at AS ready, min(u.created_at) AS review,
			row_number() OVER (PARTITION BY a.work_id,a.batch_id,a.asset_id ORDER BY min(a.created_at),c.created_at,c.candidate_id) AS attempt
		FROM asset_attempt a JOIN asset_candidate c USING(work_id,asset_id,candidate_id)
		JOIN usage u ON u.session_id=a.supervisor_id AND u.kind='text'
			AND u.created_at BETWEEN c.created_at AND a.updated_at
		WHERE a.usage='face' AND a.batch_id IS NOT NULL AND c.base_asset_id IS NOT NULL
		GROUP BY a.work_id,a.batch_id,c.candidate_id HAVING pose IS NOT NULL AND style IS NOT NULL
	) SELECT dense_rank() OVER (ORDER BY work_id,batch_id,base_asset_id,pose,style) AS family,
		ready, review FROM candidates WHERE attempt=1 ORDER BY review,ready`)
		.all()
	const groups = Map.groupBy(rows, (row) => row.family)
	const windows = [0, 5000, 30000].map((windowMs) => {
		let batches = 0
		let addedWaitMs = 0
		for (const group of groups.values()) {
			const pending = new Set(group)
			while (pending.size) {
				const first = Number(pending.values().next().value?.review)
				const batch = []
				let start = first
				for (const item of pending) {
					if (Number(item.ready) > first + windowMs) continue
					batch.push(item)
					pending.delete(item)
					start = Math.max(start, Number(item.ready))
					if (batch.length === 4) break
				}
				for (const item of batch)
					addedWaitMs += Math.max(0, start - Number(item.review))
				batches++
			}
		}
		return { windowMs, batches, addedWaitMs }
	})
	let planningGroups = 0
	for (const group of groups.values())
		planningGroups += Math.ceil(group.length / 4)
	return { targets: rows.length, planningGroups, windows }
}

// Run with Node 24 and one or more project.db files. Emit only aggregate data,
// never the paths, prompts, asset keys, endpoints, tool arguments or responses.
function baseline(file: string) {
	const db = new DatabaseSync(file, { readOnly: true })
	try {
		db.exec('BEGIN')
		const columns = new Set(
			db
				.prepare('PRAGMA table_info(usage)')
				.all()
				.map((row) => row.name),
		)
		const origin = columns.has('origin') ? 'u.origin' : 'NULL'
		const write = columns.has('cache_write_tokens')
			? 'u.cache_write_tokens'
			: 'NULL'
		const elapsed = columns.has('elapsed_ms') ? 'u.elapsed_ms' : 'NULL'
		const requests = db
			.prepare(`SELECT
			coalesce(${origin}, CASE
				WHEN e.task_kind IS NOT NULL OR owner.task_kind IS NOT NULL THEN 'production'
				WHEN userInput.origin='user' AND userInput.actor='user' THEN 'chat'
				ELSE 'unknown' END) AS source,
			u.role, u.kind, count(*) AS calls, sum(u.settled) AS settled,
			sum(u.input_tokens) AS input, sum(u.cache_read_tokens) AS cacheRead,
			sum(${write}) AS cacheWrite, count(${write}) AS withWriteMeter,
			sum(u.output_tokens) AS output, sum(u.image_count) AS images,
			count(${elapsed}) AS timed, sum(${elapsed}) AS requestMs, max(${elapsed}) AS longestMs,
			count(m.state) AS tracked, count(*) FILTER (WHERE m.state='delivered') AS delivered,
			count(*) FILTER (WHERE m.state='unknown') AS uncertain,
			count(*) FILTER (WHERE m.state='rejected') AS rejected
			FROM usage u LEFT JOIN model_request m USING(request_key)
			LEFT JOIN task_execution e ON e.execution_id=m.execution_id AND e.work_id=u.work_id
			LEFT JOIN task_execution owner ON owner.execution_id=json_extract(e.input_ref,'$.productionExecutionId') AND owner.work_id=u.work_id
			LEFT JOIN session_entry userInput ON userInput.entry_id=e.task_id AND userInput.session_id=e.session_id
			GROUP BY source,u.role,u.kind ORDER BY 1,2,3`)
			.all()
		const output = db
			.prepare(`WITH first AS (
			SELECT work_id,chapter_id,min(created_at) published FROM chapter_publication GROUP BY work_id,chapter_id
		), starts AS (
			SELECT work_id,min(started_at) started FROM task_execution WHERE task_kind='production' GROUP BY work_id
		) SELECT count(*) AS publishedChapters, count(DISTINCT work_id) AS publishedWorks,
			min(CASE WHEN published>=started THEN published-started END) AS earliestChapterMs,
			(SELECT count(*) FROM asset_candidate) AS candidates,
			(SELECT count(*) FROM asset_candidate WHERE state='adopted') AS adopted,
			(SELECT count(*) FROM usage WHERE kind='image' AND image_count>1) AS multiImageRequests,
			(SELECT count(*) FROM model_request m JOIN usage u USING(request_key) JOIN task_execution e USING(execution_id)
			 WHERE u.kind='image' AND m.state='unknown' AND EXISTS (
				SELECT 1 FROM task_execution r JOIN model_request n USING(execution_id)
				WHERE r.resumes_execution_id=e.execution_id AND n.target_id=m.target_id
			 )) AS uncertainWithSuccessor
			FROM first LEFT JOIN starts USING(work_id)`)
			.get()
		// Session receipts are a separate diagnostic, not an addition to ledger usage.
		// Older projects recorded cache writes here but not in the usage table.
		const turns = db
			.prepare(`WITH replies AS (
			SELECT s.role, se.execution_id,
				json_extract(content_json,'$.message.usage.cacheWrite') AS wrote,
				json_extract(content_json,'$.message.usage.cacheRead') AS reused,
				json_extract(content_json,'$.message.usage.totalTokens') AS tokens,
				json_extract(content_json,'$.message.durationMs') AS duration,
				lag(execution_id) OVER w AS prior
			FROM session_entry se JOIN session s USING(session_id)
			WHERE se.kind='message' AND se.actor='assistant' AND se.execution_id IS NOT NULL
			WINDOW w AS (PARTITION BY se.session_id ORDER BY seq)
		) SELECT role, count(*) AS replies, sum(wrote) AS cacheWrite, sum(reused) AS cacheRead,
			max(tokens) AS largestTurn, count(duration) AS timedReplies, sum(duration) AS replyMs,
			count(*) FILTER (WHERE prior=execution_id) AS continuations,
			count(*) FILTER (WHERE prior=execution_id AND wrote>reused) AS writeHeavyContinuations
			FROM replies GROUP BY role ORDER BY role`)
			.all()
		const work = db
			.prepare(`WITH history AS (
			SELECT se.session_id,se.seq,se.kind,se.actor,s.role,se.execution_id,
				json_extract(content_json,'$.message.toolName') AS tool,
				json_extract(content_json,'$.message.isError') AS error,
				json_extract(content_json,'$.message.stopReason') AS stop,
				count(*) FILTER (WHERE se.actor='assistant') OVER (PARTITION BY se.session_id ORDER BY seq) AS assistantTurns,
				lag(json_extract(content_json,'$.message.toolName')) OVER w AS prev,
				lag(json_extract(content_json,'$.message.isError')) OVER w AS prevError,
				lead(seq) OVER w AS next
			FROM session_entry se JOIN session s USING(session_id)
			WHERE se.kind IN ('tool','message') AND se.execution_id IS NOT NULL
			WINDOW w AS (PARTITION BY execution_id ORDER BY seq)
		) SELECT count(*) FILTER (WHERE kind='tool' AND actor='tool') AS toolResults,
			count(*) FILTER (WHERE kind='tool' AND actor='tool' AND error=1) AS toolErrors,
			count(DISTINCT session_id) FILTER (WHERE role='archivist' AND session_id LIKE 'child:%') AS archiveChildren,
			count(DISTINCT session_id) FILTER (WHERE role='archivist' AND session_id LIKE 'child:%' AND assistantTurns=1 AND tool='source_read') AS childrenReadingOnFirstTurn,
			count(*) FILTER (WHERE role='director' AND actor='assistant' AND stop='stop'
				AND prev='art_direct' AND prevError=0 AND next IS NULL) AS directorTailReplies FROM history`)
			.get()
		// Attribute only linked calls. Do not add concurrent waits together as wall time.
		const tasks = db
			.prepare(`WITH jobs AS (
			SELECT u.work_id,u.task_id,count(*) AS calls,sum(u.image_count) AS images,
				count(*) FILTER (WHERE m.state='delivered') AS receipts,
				count(${elapsed}) AS timed,sum(${elapsed}) AS requestMs
			FROM usage u LEFT JOIN model_request m USING(request_key)
			WHERE u.task_id IS NOT NULL GROUP BY u.work_id,u.task_id
		), executions AS (
			SELECT work_id,task_id,task_kind,status,
				row_number() OVER (PARTITION BY work_id,task_id ORDER BY started_at DESC,rowid DESC) AS latest,
				sum(coalesce(finished_at,interrupted_at)-started_at) OVER (PARTITION BY work_id,task_id) AS activeMs
			FROM task_execution WHERE task_kind IS NOT NULL
		) SELECT e.task_kind AS kind,e.status,count(*) AS tasks,
			sum(j.calls) AS calls,sum(j.images) AS images,sum(j.receipts) AS receipts,
			sum(j.timed) AS timed,sum(j.requestMs) AS requestMs,
			sum(e.activeMs) AS taskMs
			FROM executions e JOIN jobs j USING(work_id,task_id)
			WHERE e.latest=1 GROUP BY 1,2 ORDER BY 1,2`)
			.all()
		return {
			requests,
			output,
			turns,
			work,
			tasks,
			expressions: expressions(db),
		}
	} finally {
		db.close()
	}
}

const files = process.argv.slice(2)
if (!files.length)
	throw new Error(
		'Usage: node tools/quality/agent-baseline.ts project.db [...]',
	)
console.log(JSON.stringify(files.map(baseline), null, 2))
