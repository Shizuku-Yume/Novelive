import { readdir } from 'node:fs/promises'
import { recoverOwnerAuditedWrites } from '../../editor/history/storage'
import { recoverChapterWork } from '../../scheduler/chapter'
import { type QueueEntry, readQueueWork } from '../../scheduler/work-queue'
import { existing } from '../../synthesis/patch'
import { Project } from '../index'
import { recoverProductionCheckpoints } from '../production-checkpoint'
import { directory, identity } from './bindings'
import { startResynthesis } from './resynthesis'
import { crashInterruptedPreparations } from './state'
import type { ProductionHost, ResynthesisJob } from './types'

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
		crashInterruptedPreparations(project)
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
	| { status: 'restored'; entry: QueueEntry }
	| { status: 'skipped' }
	| {
			status: 'unavailable'
			bindingKey: string
			projectDir: string | undefined
			title: string
			error: unknown
	  }

/**
 * Non-empty failure detail: error message, else error name, else the
 * stringified error — an Error with both empty carries no text at all,
 * so the last resort is a fixed label rather than an empty disclosure.
 */
export function failureDetail(error: unknown): string {
	if (error instanceof Error)
		return error.message || error.name || String(error) || '未知错误'
	return String(error) || '未知错误'
}

async function restoreOne(
	host: ProductionHost,
	bindingKey: string,
): Promise<RestoreOutcome> {
	// Shape 2 at the startup-recovery boundary: a project that cannot be
	// opened or recovered becomes a visible 'unavailable' queue entry carrying
	// the failure reason instead of vanishing from the production queue. The
	// enrichment context (projectDir, title) is captured as far as the attempt
	// gets — reopening the project afterwards is not an option, because the
	// open itself may be what failed.
	let projectDir: string | undefined
	let title = bindingKey
	try {
		projectDir = await directory(host, bindingKey)
		using project = await Project.open(projectDir)
		const titleRow = project.database
			.prepare('SELECT title FROM work WHERE work_id = ?')
			.get(bindingKey) as { title: string } | undefined
		if (titleRow) title = titleRow.title
		await recoverProject(host, project)
		if (!titleRow) return { status: 'skipped' }
		const entry = readQueueWork(project.database, {
			link: await identity(project, bindingKey),
			projectDir: project.root,
			title: titleRow.title,
		})
		return entry ? { status: 'restored', entry } : { status: 'skipped' }
	} catch (error) {
		console.error(
			`Production recovery failed for binding ${bindingKey}:`,
			error,
		)
		return { status: 'unavailable', bindingKey, projectDir, title, error }
	}
}

function register(host: ProductionHost, entry: RestoreOutcome) {
	if (entry.status === 'restored') host.workQueue.restore(entry.entry)
	if (entry.status !== 'unavailable') return
	host.workQueue.restore({
		// The series/volume/work link cannot be resolved without opening the
		// project; the only honest identity is the binding file name under
		// projects/, which is not constrained to the work-id shape.
		bindingKey: entry.bindingKey,
		...(entry.projectDir !== undefined ? { projectDir: entry.projectDir } : {}),
		title: entry.title,
		status: 'unavailable',
		reason: 'unreadable',
		detail: failureDetail(entry.error),
	})
}

export async function restore(host: ProductionHost) {
	const bindings =
		(await existing(() =>
			readdir(host.bindingsDir, { withFileTypes: true }),
		)) ?? []
	const entries = await Promise.all(
		bindings
			.filter((file) => file.isFile())
			.map(({ name: bindingKey }) => restoreOne(host, bindingKey)),
	)
	for (const entry of entries) register(host, entry)
}

/** Re-registers one binding after it moved (library.relocate): the queue row
 * the startup restore made for the old folder was evicted with the session. */
export async function restoreBinding(host: ProductionHost, bindingKey: string) {
	await ready(host)
	register(host, await restoreOne(host, bindingKey))
	host.workQueue.changed()
}

export function ready(host: ProductionHost) {
	host.restored ??= restore(host)
	return host.restored
}
