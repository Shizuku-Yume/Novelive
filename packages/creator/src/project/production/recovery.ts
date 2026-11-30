import { readdir } from 'node:fs/promises'
import { recoverOwnerAuditedWrites } from '../../editor/history/storage'
import { recoverChapterWork } from '../../scheduler/chapter'
import { readQueueWork } from '../../scheduler/work-queue'
import { existing } from '../../synthesis/patch'
import { Project } from '../index'
import { recoverProductionCheckpoints } from '../production-checkpoint'
import { directory, identity } from './bindings'
import type { ProductionHost, ResynthesisJob } from './types'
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

type RestoreOutcome =
	| { status: 'restored'; entry: NonNullable<ReturnType<typeof readQueueWork>> }
	| { status: 'skipped' }
	| {
			status: 'unavailable'
			workId: string
			projectDir: string | undefined
			title: string
			error: unknown
	  }

async function restoreOne(
	host: ProductionHost,
	workId: string,
): Promise<RestoreOutcome> {
	// Shape 2 at the startup-recovery boundary: a project that cannot be
	// opened or recovered becomes a visible 'unavailable' queue entry carrying
	// the failure reason instead of vanishing from the production queue. The
	// enrichment context (projectDir, title) is captured as far as the attempt
	// gets — reopening the project afterwards is not an option, because the
	// open itself may be what failed.
	let projectDir: string | undefined
	let title = workId
	try {
		projectDir = await directory(host, workId)
		using project = await Project.open(projectDir)
		const titleRow = project.database
			.prepare('SELECT title FROM work WHERE work_id = ?')
			.get(workId) as { title: string } | undefined
		if (titleRow) title = titleRow.title
		await recoverProject(host, project)
		if (!titleRow) return { status: 'skipped' }
		const entry = readQueueWork(project.database, {
			link: await identity(project, workId),
			projectDir: project.root,
			title: titleRow.title,
		})
		return entry ? { status: 'restored', entry } : { status: 'skipped' }
	} catch (error) {
		console.error(`Production recovery failed for work ${workId}:`, error)
		return { status: 'unavailable', workId, projectDir, title, error }
	}
}

export async function restore(host: ProductionHost) {
	const bindings =
		(await existing(() =>
			readdir(host.bindingsDir, { withFileTypes: true }),
		)) ?? []
	const entries = await Promise.all(
		bindings
			.filter((file) => file.isFile())
			.map(({ name: workId }) => restoreOne(host, workId)),
	)
	for (const entry of entries) {
		if (entry.status === 'restored') host.workQueue.restore(entry.entry)
		if (entry.status !== 'unavailable') continue
		host.workQueue.restore({
			// The series/volume link cannot be resolved without opening the
			// project; the workId is the only identity the entry can honestly
			// carry.
			link: {
				seriesId: entry.workId,
				volumeId: entry.workId,
				workId: entry.workId,
			},
			projectDir: entry.projectDir ?? entry.workId,
			title: entry.title,
			status: 'unavailable',
			reason: 'unreadable',
			detail:
				entry.error instanceof Error
					? entry.error.message
					: String(entry.error),
		})
	}
}

export function ready(host: ProductionHost) {
	host.restored ??= restore(host)
	return host.restored
}
