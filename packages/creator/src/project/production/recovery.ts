import { readdir } from 'node:fs/promises'
import { recoverOwnerAuditedWrites } from '../../editor/history/storage'
import { recoverChapterWork } from '../../scheduler/chapter'
import { readQueueWork } from '../../scheduler/work-queue'
import { existing } from '../../synthesis/patch'
import { Project } from '../index'
import { recoverProductionCheckpoints } from '../production-checkpoint'
import { directory, identity } from './bindings'
import type { ProductionHost, ResynthesisJob } from './host'
import { startResynthesis } from './resynthesis'

/**
 * Startup recovery: production checkpoints, audited writes, interrupted
 * chapter tasks and queued resynthesis jobs, followed by rebuilding the work
 * queue snapshot from every bound project.
 */
export function recoverProject(
	host: ProductionHost,
	project: Project,
): Promise<void> {
	const prior = host.recoveredProjects.get(project.root)
	if (prior) return prior
	const recovery = (async () => {
		await recoverProductionCheckpoints(project)
		await recoverOwnerAuditedWrites(project)
		recoverChapterWork(project.database)
		project.database
			.prepare(
				`UPDATE work AS pending SET status = 'paused', pause_reason = 'crashed'
			WHERE status = 'queued'
			AND NOT EXISTS (SELECT 1 FROM chapter WHERE work_id = pending.work_id)
			AND EXISTS (SELECT 1 FROM work AS interrupted
				WHERE status = 'paused' AND pause_reason = 'crashed'
				AND EXISTS (SELECT 1 FROM chapter WHERE work_id = interrupted.work_id))`,
			)
			.run()
		const queued = project.database
			.prepare(
				"SELECT proposal_id AS proposalId, work_id AS workId, volume_id AS volumeId FROM resynthesis_job WHERE status = 'queued' ORDER BY rowid",
			)
			.all() as ResynthesisJob[]
		for (const job of queued)
			if (!host.shutdown.signal.aborted)
				startResynthesis(host, project.root, job)
	})().catch((error) => {
		// Cleanup path: the recovery failure itself propagates via the rethrow
		// below to every caller awaiting this promise; this only evicts the
		// rejected recovery so a retry runs the recovery steps again.
		host.recoveredProjects.delete(project.root)
		throw error
	})
	host.recoveredProjects.set(project.root, recovery)
	return recovery
}

export async function restore(host: ProductionHost) {
	const bindings =
		(await existing(() =>
			readdir(host.bindingsDir, { withFileTypes: true }),
		)) ?? []
	const entries = await Promise.allSettled(
		bindings
			.filter((file) => file.isFile())
			.map(async ({ name: workId }) => {
				using project = await Project.open(await directory(host, workId))
				await recoverProject(host, project)
				const row = project.database
					.prepare('SELECT title FROM work WHERE work_id = ?')
					.get(workId) as { title: string } | undefined
				if (!row) return null
				return readQueueWork(project.database, {
					link: await identity(project, workId),
					projectDir: project.root,
					title: row.title,
				})
			}),
	)
	for (const entry of entries) {
		// Unavailable projects still report their open error when selected directly.
		if (entry.status === 'fulfilled' && entry.value)
			host.workQueue.restore(entry.value)
	}
}

export function ready(host: ProductionHost) {
	host.restored ??= restore(host)
	return host.restored
}
