import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ImageJobResult, ImageQueueItem } from '@novelive/format/model'

const assetKind = {
	character: 'base',
	location: 'base',
	expression: 'variant',
	variant: 'variant',
	cg: 'cg',
} as const

export function insertTask(
	db: DatabaseSync,
	workId: string,
	kind: 'chapter' | 'image',
	refId: string,
	at: number,
	priority = 0,
) {
	const taskId = randomUUID()
	db.prepare(`INSERT INTO task (task_id, work_id, kind, ref_id, priority, created_at, seq)
		SELECT ?, ?, ?, ?, ?, ?, COALESCE(MAX(seq), 0) + 1 FROM task`).run(
		taskId,
		workId,
		kind,
		refId,
		priority,
		at,
	)
	return taskId
}

export function addDependency(
	db: DatabaseSync,
	taskId: string,
	dependsOn: string,
	soft: boolean,
) {
	db.prepare(
		'INSERT INTO task_dep (task_id, depends_on, soft) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
	).run(taskId, dependsOn, soft ? 1 : 0)
}

/**
 * 素材的人物记录（视觉设定工作台的角色级放行）：CG 从登记计划
 * （planArt，director 出图清单）带 depicts.characters；角色立绘/表情
 * 差分本身就是角色素材，键首段即角色 id，不重复记。地点与变体不带
 * 人物记录，序列化进 asset.depicts 供派发门禁现读。
 */
function depictsOf(item: ImageQueueItem): string | null {
	const depicts =
		'depicts' in item
			? (item.depicts as { characters?: readonly string[] } | undefined)
			: undefined
	return depicts?.characters?.length
		? JSON.stringify({ characters: [...depicts.characters] })
		: null
}

export function ensureImageTask(
	db: DatabaseSync,
	workId: string,
	item: ImageQueueItem,
	at: number,
	chapterId?: string,
) {
	db.prepare(`INSERT INTO asset (work_id, asset_key, kind, base_key, chapter_id, depicts)
		VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(
		workId,
		item.assetId,
		assetKind[item.kind],
		'baseAssetId' in item ? item.baseAssetId : null,
		chapterId ?? null,
		depictsOf(item),
	)
	const existing = db
		.prepare(
			"SELECT task_id FROM task WHERE work_id = ? AND kind = 'image' AND ref_id = ?",
		)
		.get(workId, item.assetId)
	if (existing) return String(existing.task_id)
	const taskId = insertTask(db, workId, 'image', item.assetId, at)
	const previous = db
		.prepare(
			"SELECT error_type FROM run WHERE work_id = ? AND kind = 'image' AND ref = ? ORDER BY rowid DESC LIMIT 1",
		)
		.get(workId, item.assetId)
	if (previous?.error_type === 'budget_paused')
		db.prepare(
			"UPDATE task SET error_type = 'budget_paused' WHERE task_id = ?",
		).run(taskId)
	return taskId
}

export function flagFromImage(
	db: DatabaseSync,
	chapterTaskId: string,
	workId: string,
	outcome: ImageJobResult['status'],
) {
	if (outcome === 'drawn') return
	db.prepare(`UPDATE chapter SET flagged = 1, placeholder = CASE WHEN ? = 'placeholder' THEN 1 ELSE placeholder END
		WHERE work_id = ? AND chapter_id = (SELECT ref_id FROM task WHERE task_id = ?)`).run(
		outcome,
		workId,
		chapterTaskId,
	)
}

export function finishChapterStage(
	db: DatabaseSync,
	task: {
		task_id: string
		run_id: string | null
		work_id: string
		ref_id: string
	},
	items: readonly ImageQueueItem[],
	at: number,
) {
	for (const item of items) {
		const imageTask = ensureImageTask(db, task.work_id, item, at, task.ref_id)
		addDependency(db, task.task_id, imageTask, false)
		const settled = db
			.prepare(`SELECT t.status, a.status AS asset FROM task t
			JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id WHERE t.task_id = ?`)
			.get(imageTask)
		if (settled?.asset === 'placeholder')
			flagFromImage(db, task.task_id, task.work_id, 'placeholder')
		else if (settled?.status === 'needs_attention')
			flagFromImage(db, task.task_id, task.work_id, 'unsupported')
	}
	db.prepare(`UPDATE task SET status = 'queued', phase = 'await_draw', attempts = 0,
		error_type = NULL, run_id = NULL WHERE task_id = ?`).run(task.task_id)
	db.prepare(`UPDATE run SET status = 'done', ended_at = ?, error_type = NULL, error_message = NULL
		WHERE run_id = ? AND status = 'running'`).run(at, task.run_id)
}
