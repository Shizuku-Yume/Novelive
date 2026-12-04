import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ImageQueueItem } from '@novelive/format/model'
import { withResourceLock } from '../editor/history/storage'
import { writeMarkSuggestions } from '../editor/marks'
import { isFsError } from '../fs-error'
import type { ProposedMark } from '../pipeline/writing/marks'
import { finishChapterStage } from '../scheduler/chapter/staging'
import type { Project } from './index'

export type ProductionAttempt = {
	taskId: string
	runId: string
	startedAt: number
	/** 步骤级运行身份（IPC-09）：checkpoint 直接落终态 run_step 行时以它为
	 *  step_id，与 journal workflow_id / chapterRecord 事件 runId 同值。 */
	stepId?: string
}
type Outcome =
	| { stage: 'write'; marks: readonly ProposedMark[] }
	| { stage: 'review' }
	| { stage: 'stage'; dependencies: readonly ImageQueueItem[] }
	| { stage: 'pick'; candidateId: string; assetPath: string }

type ManifestEntry = {
	path: string
	digest: string | null
	previous: string | null
}
type PendingRow = {
	task_id: string
	run_id: string
	stage: Outcome['stage']
	input_revision: string
	manifest: string
	outcome: string
	started_at: number
}
type FileRow = {
	path: string
	content: Uint8Array | null
	previous: Uint8Array | null
}
const lock = 'production-checkpoint'

export const productionDraftPath = (chapterId: string) =>
	`source/production/${chapterId}/draft.nvs`

export function artifactDigest(value: string | Uint8Array) {
	return createHash('sha256').update(value).digest('hex')
}

const digestOf = (value: Uint8Array | null) =>
	value === null ? null : artifactDigest(value)

async function readOptional(project: Project, path: string) {
	try {
		return await project.readFile(path)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return null
		throw error
	}
}

function transaction(db: DatabaseSync, operation: () => void) {
	db.exec('BEGIN IMMEDIATE')
	try {
		operation()
		db.exec('COMMIT')
	} catch (error) {
		// Cleanup path: the operation failure itself propagates via the rethrow
		// below; this only rolls back the partial transaction.
		db.exec('ROLLBACK')
		throw error
	}
}

export function productionCheckpointCommitted(
	db: DatabaseSync,
	taskId: string,
	runId: string | null,
	stage: string,
) {
	return !!db
		.prepare(`SELECT 1 FROM production_checkpoint
		WHERE task_id = ? AND run_id = ? AND stage = ? AND status = 'committed'`)
		.get(taskId, runId, stage)
}

export function requeuePickedAsset(db: DatabaseSync, taskId: string) {
	db.prepare(`UPDATE asset SET status = 'pending' WHERE (work_id, asset_key) =
		(SELECT work_id, ref_id FROM task WHERE task_id = ?)`).run(taskId)
	db.prepare(`UPDATE task SET status = 'queued', attempts = 0, error_type = NULL, run_id = NULL
		WHERE task_id = ?`).run(taskId)
}

function target(db: DatabaseSync, row: PendingRow) {
	return db
		.prepare(`SELECT work_id, ref_id FROM task WHERE task_id = ? AND run_id = ?
		AND CASE WHEN ? = 'pick' THEN status = 'needs_attention'
			ELSE status = 'running' AND phase = ? END`)
		.get(row.task_id, row.run_id, row.stage, row.stage) as
		| { work_id: string; ref_id: string }
		| undefined
}

function finish(
	db: DatabaseSync,
	row: PendingRow,
	outcome: Outcome,
	at: number,
	stepId?: string,
	// 崩溃恢复路径（recoverProductionCheckpoints）：活路径穿透的随机 stepId
	// 已随进程蒸发，但崩溃尝试在 journal 里留下了 status='running' 的
	// agent_run 行，共享该次尝试的 workflow_id——同一份身份。恰好一条
	// DISTINCT 时取回它落终态行，runLog 重放的事件卡与 journal 聚合卡
	// 才能去重成一张（与 scheduler/chapter/recovery.ts 的补偿同一规则：
	// 多条说明并发同阶段调用穿透了不同身份，无法判断这次是哪次，退回随机）。
	recoverIdentity?: boolean,
) {
	const task = target(db, row)
	if (!task)
		throw new Error(
			'Production checkpoint no longer targets the current attempt',
		)
	if (outcome.stage === 'pick') {
		requeuePickedAsset(db, row.task_id)
		return
	}
	if (outcome.stage === 'write')
		writeMarkSuggestions(
			db,
			{ workId: task.work_id, chapterId: task.ref_id },
			outcome.marks,
		)
	if (outcome.stage === 'stage')
		finishChapterStage(
			db,
			{ ...task, task_id: row.task_id, run_id: row.run_id },
			outcome.dependencies,
			at,
		)
	else
		db.prepare(
			'UPDATE task SET phase = ?, attempts = 0, error_type = NULL WHERE task_id = ?',
		).run(outcome.stage === 'write' ? 'review' : 'stage', row.task_id)
	const recovered =
		stepId === undefined && recoverIdentity === true
			? (() => {
					const rows = db
						.prepare(
							`SELECT DISTINCT workflow_id FROM agent_run
							WHERE work_id = ? AND chapter_id = ? AND stage = ?
							AND status = 'running' AND workflow_id IS NOT NULL`,
						)
						.all(task.work_id, task.ref_id, outcome.stage) as {
						workflow_id: string
					}[]
					return rows.length === 1 ? rows[0]?.workflow_id : undefined
				})()
			: undefined
	db.prepare(`INSERT INTO run_step (step_id, run_id, seq, operation_name, role, purpose, status, started_at, ended_at)
		SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, 'chat', ?, ?, 'completed', ?, ? FROM run_step WHERE run_id = ?`).run(
		stepId ?? recovered ?? randomUUID(),
		row.run_id,
		outcome.stage === 'write'
			? 'writer'
			: outcome.stage === 'review'
				? 'reviewer'
				: 'art_director',
		outcome.stage,
		row.started_at,
		at,
		row.run_id,
	)
	db.prepare(`UPDATE chapter SET flagged = 1 WHERE work_id = ? AND chapter_id = ?
		AND EXISTS (SELECT 1 FROM run WHERE run_id = ? AND json_array_length(json_extract(meta, '$.stepIssues.' || ?)) > 0)`).run(
		task.work_id,
		task.ref_id,
		row.run_id,
		outcome.stage,
	)
}

async function materialize(
	project: Project,
	row: PendingRow,
	discard = false,
	stepId?: string,
	recoverIdentity?: boolean,
) {
	const db = project.database
	const key = [row.task_id, row.run_id, row.stage] as const
	const manifest = JSON.parse(row.manifest) as ManifestEntry[]
	const outcome = JSON.parse(row.outcome) as Outcome
	const stored = db
		.prepare(`SELECT path, content, previous FROM production_checkpoint_file
		WHERE task_id = ? AND run_id = ? AND stage = ?`)
		.all(...key) as FileRow[]
	const files = new Map(stored.map((file) => [file.path, file]))
	const current = await Promise.all(
		manifest.map(async (entry) => ({
			...entry,
			file: files.get(entry.path),
			installed: digestOf(await readOptional(project, entry.path)),
		})),
	)
	const task = target(db, row)
	const complete =
		!discard &&
		manifest.length > 0 &&
		files.size === manifest.length &&
		outcome.stage === row.stage &&
		(outcome.stage !== 'pick' ||
			manifest.some(
				({ path, digest }) =>
					path === outcome.assetPath && digest === row.input_revision,
			)) &&
		!!task &&
		current.every(
			({ file, digest, previous, installed }) =>
				file &&
				digestOf(file.content) === digest &&
				digestOf(file.previous) === previous &&
				(installed === previous || installed === digest),
		)
	if (!complete) {
		for (const entry of current) {
			const reviewDraft =
				row.stage === 'review' &&
				task &&
				entry.path === productionDraftPath(task.ref_id)
			if (
				entry.installed === entry.previous ||
				(!reviewDraft &&
					entry.installed !== entry.digest &&
					(!entry.file || entry.installed !== digestOf(entry.file.content)))
			)
				continue
			if (entry.previous === null) await project.removeFile(entry.path)
			else if (
				entry.file?.previous &&
				digestOf(entry.file.previous) === entry.previous
			)
				await project.writeFile(entry.path, entry.file.previous)
			else
				throw new Error(`Missing production checkpoint backup: ${entry.path}`)
		}
		db.prepare(
			`DELETE FROM production_checkpoint WHERE task_id = ? AND run_id = ? AND stage = ?`,
		).run(...key)
		return false
	}
	for (const entry of current) {
		if (!entry.file || entry.installed === entry.digest) continue
		if (entry.file.content === null) await project.removeFile(entry.path)
		else await project.writeFile(entry.path, entry.file.content)
	}
	transaction(db, () => {
		finish(db, row, outcome, Date.now(), stepId, recoverIdentity)
		db.prepare(`UPDATE production_checkpoint SET status = 'committed'
			WHERE task_id = ? AND run_id = ? AND stage = ?`).run(...key)
		db.prepare(
			`DELETE FROM production_checkpoint_file WHERE task_id = ? AND run_id = ? AND stage = ?`,
		).run(...key)
	})
	return true
}

export function commitProductionCheckpoint(
	project: Project,
	attempt: ProductionAttempt,
	inputRevision: string,
	files: ReadonlyMap<string, string | Uint8Array | null>,
	outcome: Outcome,
	signal?: AbortSignal,
) {
	return withResourceLock(project, lock, async () => {
		const db = project.database
		const entries = await Promise.all(
			[...files].map(async ([path, value]) => ({
				path,
				content:
					value === null
						? null
						: typeof value === 'string'
							? Buffer.from(value)
							: value,
				previous: await readOptional(project, path),
			})),
		)
		signal?.throwIfAborted()
		const key = [attempt.taskId, attempt.runId, outcome.stage] as const
		const row: PendingRow = {
			task_id: attempt.taskId,
			run_id: attempt.runId,
			stage: outcome.stage,
			input_revision: inputRevision,
			manifest: JSON.stringify(
				entries.map(({ path, content, previous }) => ({
					path,
					digest: digestOf(content),
					previous: digestOf(previous),
				})),
			),
			outcome: JSON.stringify(outcome),
			started_at: attempt.startedAt,
		}
		if (!target(db, row))
			throw new Error(
				'Production checkpoint no longer targets the current attempt',
			)
		transaction(db, () => {
			db.prepare(`INSERT INTO production_checkpoint (task_id, run_id, stage, input_revision, manifest, outcome, status, started_at)
				VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
				...key,
				inputRevision,
				row.manifest,
				row.outcome,
				row.started_at,
			)
			const insert =
				db.prepare(`INSERT INTO production_checkpoint_file (task_id, run_id, stage, path, previous, content)
				VALUES (?, ?, ?, ?, ?, ?)`)
			for (const { path, previous, content } of entries)
				insert.run(...key, path, previous, content)
		})
		let applied: boolean
		try {
			// 活路径带步骤级身份（IPC-09）：终态 run_step 行以它为 step_id，
			// 与 journal workflow_id / chapterRecord 事件 runId 同值。
			// 崩溃恢复路径（recoverProductionCheckpoints）的活路径随机身份已
			// 随进程蒸发，改由 finish() 从 journal 里 status='running' 的行
			// 取回同一身份——详见那里的注释。
			applied = await materialize(project, row, false, attempt.stepId)
		} catch (error) {
			// Cleanup path: the commit failure itself propagates via the rethrow
			// below; this only restores the checkpointed files to their prior bytes.
			if (db.isOpen) await materialize(project, row, true)
			throw error
		}
		if (!applied) throw new Error('Invalid production checkpoint')
	})
}

export function recoverProductionCheckpoints(project: Project) {
	return withResourceLock(project, lock, async () => {
		const pending = project.database
			.prepare(`SELECT task_id, run_id, stage, input_revision, manifest, outcome, started_at
			FROM production_checkpoint WHERE status = 'pending' ORDER BY rowid`)
			.all() as PendingRow[]
		for (const row of pending) {
			try {
				// 崩溃恢复：活路径的随机 stepId 已随进程蒸发，让 finish()
				// 从 journal 里 status='running' 的行取回崩溃尝试的 workflow
				// 身份——终态 run_step 行与 journal 聚合卡同 runId，抽屉去重。
				await materialize(project, row, false, undefined, true)
			} catch (error) {
				// Recovery discards a pending checkpoint that fails to commit; the
				// failure is made visible here instead of being retried silently.
				console.error('Production checkpoint recovery failed; discarding', {
					taskId: row.task_id,
					runId: row.run_id,
					stage: row.stage,
					error,
				})
				await materialize(project, row, true)
			}
		}
	})
}
