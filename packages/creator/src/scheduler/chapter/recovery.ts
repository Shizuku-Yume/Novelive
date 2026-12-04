import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type SchedulerHost, transaction } from './host'
import { type ChapterStep, roles, type TaskRow } from './types'

/**
 * 崩溃补偿行的步骤身份（IPC-09）：崩溃时正跑着的步骤尝试在 journal 里
 * 留下一行或多行 status='running' 的 agent_run，它们共享这次尝试穿透的
 * workflow_id——它就是活路径终态 run_step.step_id / chapterRecord 事件
 * runId 的同一份身份。补偿的 cancelled run_step 行若能用上同一个 id，
 * 重启后 runLog 重放产生的事件卡与 journal 聚合卡 runId 相等，抽屉里
 * 去重成一张卡；查不出来（旧形状 run 级 workflow、并发同阶段调用撞了
 * 多条 workflow、或 journal 还没落地就死了）退回随机主键——行为与
 * 改动前一致，代价只是抽屉里同一尝试两张卡的装饰性重复。
 *
 * 恰好一条 DISTINCT workflow 才敢用：多于一条说明这个阶段的并发调用
 * 穿透了不同身份（或旧形状与新形状混排），无法判断补偿的是哪一次尝试，
 * 张冠李戴比不去重更糟。
 */
function crashedStepIdentity(
	db: DatabaseSync,
	task: TaskRow,
	stage: string,
): string | undefined {
	const rows = db
		.prepare(
			`SELECT DISTINCT workflow_id FROM agent_run
			WHERE work_id = ? AND chapter_id = ? AND stage = ? AND status = 'running'
			AND workflow_id IS NOT NULL`,
		)
		.all(task.work_id, task.ref_id, stage) as { workflow_id: string }[]
	return rows.length === 1 ? rows[0]?.workflow_id : undefined
}

export function interruptTask(db: DatabaseSync, task: TaskRow, at: number) {
	db.prepare("UPDATE task SET status = 'interrupted' WHERE task_id = ?").run(
		task.task_id,
	)
	if (task.run_id) {
		db.prepare(
			`UPDATE run SET status = 'interrupted', ended_at = ?, error_type = NULL, error_message = NULL
			WHERE run_id = ? AND status = 'running'`,
		).run(at, task.run_id)
		const stage = task.kind === 'image' ? 'draw' : task.phase
		// OR IGNORE 与 state.ts 的终态落行同一语义：step_id 取回崩溃尝试的
		// workflow 身份时，若同一行已被活路径落下（崩溃发生在落行之后、
		// 状态翻转之前的窄缝），补偿行让位——已落盘的终态是更诚实的事实。
		db.prepare(
			`INSERT OR IGNORE INTO run_step (step_id, run_id, seq, operation_name, role, purpose, status, started_at, ended_at)
			SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, 'cancelled', ?, ? FROM run_step WHERE run_id = ?`,
		).run(
			(task.kind === 'image'
				? undefined
				: crashedStepIdentity(db, task, stage)) ?? randomUUID(),
			task.run_id,
			task.kind === 'image' ? 'generate_content' : 'chat',
			task.kind === 'image'
				? roles.draw
				: (roles[task.phase as ChapterStep] ?? roles.write),
			stage,
			at,
			at,
			task.run_id,
		)
	}
	if (task.kind === 'image') {
		db.prepare(
			"UPDATE asset SET status = 'pending' WHERE work_id = ? AND asset_key = ? AND status = 'drawing'",
		).run(task.work_id, task.ref_id)
	}
}

export function interrupt(host: SchedulerHost, task: TaskRow) {
	host.inflight.get(task.task_id)?.controller.abort()
	host.inflight.delete(task.task_id)
	interruptTask(host.db, task, host.now())
}

export function recoverChapterWork(
	db: DatabaseSync,
	workId: string | null = null,
	now = Date.now,
) {
	transaction(db, () => {
		const tasks = db
			.prepare(
				`SELECT * FROM task WHERE status = 'running' AND kind IN ('chapter', 'image')
			AND (? IS NULL OR work_id = ?)`,
			)
			.all(workId, workId) as TaskRow[]
		for (const task of tasks) interruptTask(db, task, now())
		db.prepare(
			`UPDATE asset SET status = 'pending' WHERE status = 'drawing' AND (? IS NULL OR work_id = ?)
			AND NOT EXISTS (SELECT 1 FROM task t WHERE t.work_id = asset.work_id AND t.kind = 'image'
				AND t.ref_id = asset.asset_key AND t.status = 'running')`,
		).run(workId, workId)
		db.prepare(
			`UPDATE work SET status = 'paused', pause_reason = 'crashed'
			WHERE status IN ('active', 'queued') AND (? IS NULL OR work_id = ?)
			AND EXISTS (SELECT 1 FROM task t WHERE t.work_id = work.work_id AND t.kind = 'chapter')`,
		).run(workId, workId)
	})
}
