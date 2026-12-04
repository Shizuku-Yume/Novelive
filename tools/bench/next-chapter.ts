import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	openProjectDatabase,
	ProjectTasks,
} from '../../packages/creator/src/project/database'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import { ScriptedWorker } from '../../tests/fixtures/scheduler/m1b/worker'

function setup(chapters: number, worst: boolean) {
	const dir = mkdtempSync(join(tmpdir(), 'nl-nc-'))
	try {
		const db = openProjectDatabase(join(dir, 'p.db'), true)
		try {
			const workId = randomUUID()
			new ProjectTasks(db).registerWork({ workId, title: 'b' })
			const s = new ChapterScheduler(db, new ScriptedWorker())
			const ids = Array.from({ length: chapters }, (_, i) => `ch${i + 1}`)
			s.start(workId, ids)
			s.dispose()
			db.exec(`UPDATE work SET status = 'active', pause_reason = NULL`)
			db.prepare(
				`UPDATE chapter SET user_state = 'published' WHERE ord = 1`,
			).run()
			db.prepare(
				`UPDATE task SET status = 'done', phase = 'await_draw' WHERE ref_id = 'ch1'`,
			).run()
			if (worst) {
				// every candidate but the last waits on an undrawn image
				const img = randomUUID()
				db.prepare(
					`INSERT INTO task (task_id, work_id, kind, ref_id, created_at, seq) VALUES (?, ?, 'image', 'x', 0, 9999)`,
				).run(img, workId)
				db.prepare(
					`INSERT INTO task_dep (task_id, depends_on, soft) SELECT task_id, ?, 0 FROM task WHERE kind = 'chapter' AND ref_id NOT IN ('ch1', ?)`,
				).run(img, `ch${chapters}`)
				db.prepare(
					`UPDATE chapter SET prioritized = 1 WHERE chapter_id = ?`,
				).run(`ch${chapters}`)
				db.prepare(
					`UPDATE task SET priority = 2 WHERE kind = 'chapter' AND ref_id NOT IN ('ch1', ?)`,
				).run(`ch${chapters}`)
			}
			const next = (
				s as unknown as { nextChapter(w: string): unknown }
			).nextChapter.bind(s)
			const run = () => next(workId)
			run.done = () => {
				db.close()
				rmSync(dir, { recursive: true, force: true })
			}
			return run
		} catch (error) {
			db.close()
			throw error
		}
	} catch (error) {
		rmSync(dir, { recursive: true, force: true })
		throw error
	}
}
for (const [label, worst] of [
	['common (first candidate ready)', false],
	['worst (only last ready)', true],
] as const) {
	for (const n of [20, 80]) {
		const run = setup(n, worst)
		try {
			if (!run()) throw new Error('no candidate')
			for (let i = 0; i < 2000; i++) run()
			const samples: number[] = []
			for (let r = 0; r < 9; r++) {
				const t = performance.now()
				for (let i = 0; i < 2000; i++) run()
				samples.push(((performance.now() - t) / 2000) * 1000)
			}
			samples.sort((a, b) => a - b)
			console.log(`| ${label} | ${n} | ${samples[4].toFixed(1)} µs |`)
		} finally {
			run.done()
		}
	}
}
