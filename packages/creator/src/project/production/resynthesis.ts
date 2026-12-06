import { addAbortListener } from 'node:events'
import { projectFiles } from '@novelive/format/model'
import { bibleRevision } from '../../bible/editing'
import type { CommitApproval, JobOutcome } from '../../chat/tools'
import {
	withResourceLock,
	writeAuditedFiles,
} from '../../editor/history/storage'
import { prepareVolume } from '../../project-pipeline'
import { createReplayFetch } from '../../replay'
import { readCommittedBible } from '../../synthesis/patch'
import { withUsage } from '../../usage'
import { Project } from '../index'
import { resolveScreeningTolerant } from './preparation'
import type { ProductionHost, ResynthesisJob } from './types'

/**
 * Volume resynthesis jobs: queued in the project database, executed in the
 * background, and watched by chat proposals. Startup recovery restarts queued
 * rows.
 */
async function watchResynthesis(
	running: Promise<JobOutcome>,
	signal: AbortSignal,
) {
	signal.throwIfAborted()
	const aborted = Promise.withResolvers<never>()
	using _listener = addAbortListener(signal, () =>
		aborted.reject(signal.reason),
	)
	return await Promise.race([running, aborted.promise])
}

export async function watchVolumeResynthesis(
	host: ProductionHost,
	project: Project,
	workId: string,
	volumeId: string,
	proposalId: string,
	signal: AbortSignal,
): Promise<JobOutcome | undefined> {
	await host.ready()
	signal.throwIfAborted()
	host.checkOpen()
	const running = host.resyntheses.get(`${project.root}:${proposalId}`)
	if (running) return watchResynthesis(running, signal)
	const row = project.database
		.prepare(`SELECT status FROM resynthesis_job
			WHERE proposal_id = ? AND work_id = ? AND volume_id = ?`)
		.get(proposalId, workId, volumeId)
	// The owner may have reached a terminal state while startup was awaited.
	if (row?.status === 'done')
		return { status: 'done', summary: '卷重新综合完成' }
	if (row?.status === 'failed')
		return { status: 'failed', summary: '卷重新综合失败' }
	if (row?.status === 'queued')
		return watchResynthesis(
			startResynthesis(host, project.root, { proposalId, workId, volumeId }),
			signal,
		)
}

export function startResynthesis(
	host: ProductionHost,
	root: string,
	job: ResynthesisJob,
): Promise<JobOutcome> {
	const { proposalId, workId, volumeId } = job
	const key = `${root}:${proposalId}`
	const prior = host.resyntheses.get(key)
	if (prior) return prior
	const running = host
		.runJob(async (): Promise<JobOutcome> => {
			using project = await Project.open(root)
			return await withResourceLock(
				project,
				`resynthesis:${volumeId}`,
				async () => {
					const signal = host.shutdown.signal
					const update = project.database.prepare(
						"UPDATE resynthesis_job SET status = ? WHERE proposal_id = ? AND status = 'queued'",
					)
					try {
						signal.throwIfAborted()
						const [volume, work, organizer, director, screening, concurrency] =
							await Promise.all([
								project.read(projectFiles.volume(volumeId)),
								project.read(projectFiles.work(volumeId, workId)),
								host.config.resolveRoleModel('organizer'),
								host.config.resolveRoleModel('director'),
								// Crop-bearing entity cards re-author on the same
								// vision-validated role the crop pass uses (spec
								// 「插图人物参考」), resolved with the same tolerance as
								// preparation: a vision-less visual slot degrades the
								// crop-bearing units instead of failing the resynthesis.
								resolveScreeningTolerant(host),
								host.config.resolveTextConcurrency(),
							])
						signal.throwIfAborted()
						const transport = createReplayFetch({
							...host.resynthesisReplay,
							spend: host.productionReplay(project).spend,
						})
						const fetch = host.limiter
							? host.limiter.wrapFetch(transport, { priority: 'background' })
							: transport
						const result = await withUsage(project, workId, 'synthesize', () =>
							prepareVolume(project, volumeId, {
								previewConnection: organizer,
								synthesisConnection: director,
								visionConnection: screening,
								language: work.language,
								requirements: work.settings.requirements || undefined,
								fetch,
								signal,
								concurrency,
								commitPublication: () => {
									update.run('done', proposalId)
								},
								notifyPublication: (publishedVolume) =>
									host.notify?.bibleChanged(
										workId,
										publishedVolume,
										'synthesis',
									),
							}),
						)
						return {
							status: 'done',
							summary: `卷「${volume.title}」重新综合完成：${result.previews.length} 章预览、${result.synthesis.chapters.length} 章骨架、设定补丁 ${result.synthesis.biblePatch.length} 条、术语补丁 ${result.synthesis.glossaryPatch.length} 条`,
						}
					} catch (error) {
						if (signal.aborted)
							return { status: 'cancelled', summary: '重新综合已取消' }
						update.run('failed', proposalId)
						return {
							status: 'failed',
							summary: `重新综合失败：${error instanceof Error ? error.message : String(error)}`,
						}
					}
				},
			)
		})
		.finally(() => host.resyntheses.delete(key))
	// The job outcome (including failures converted to a `failed` result above)
	// is consumed through the promise returned to watchResynthesis callers and
	// through host.jobs during service close; a rejection escaping the job
	// wrapper itself (database teardown, abort race) is logged here so it
	// cannot die as an unhandled rejection.
	running.catch((error: unknown) => {
		console.error(`Resynthesis job ${key} escaped with an error`, error)
	})
	host.resyntheses.set(key, running)
	return running
}

export async function resynthesizeVolume(
	host: ProductionHost,
	project: Project,
	workId: string,
	volumeId: string,
	signal: AbortSignal,
	proposalId: string,
	expectedRevision: string,
	commitApproval?: CommitApproval,
) {
	await host.ready()
	host.checkOpen()
	signal.throwIfAborted()
	const volume = await project.read(projectFiles.volume(volumeId))
	if (!volume.workIds.includes(workId))
		throw { code: 'not_found', message: '工程中找不到这部作品或卷' }
	signal.throwIfAborted()
	if (!commitApproval)
		throw { code: 'invalid_config', message: '重新综合需要已确认的提议' }
	// The revision check and the job insert share the `bible` resource lock
	// with applyBibleProposal and sit inside one audited transaction, so a
	// concurrent bible approval can never slip in between the two: the
	// proposal either approves against the revision it was prepared for or
	// comes back stale with no job row at all.
	const inserted = await withResourceLock(project, 'bible', async () => {
		const bible = await readCommittedBible(project)
		if (bibleRevision(bible) !== expectedRevision) return false
		await writeAuditedFiles(project, [], () => {
			const db = project.database
			db.prepare(
				'INSERT INTO resynthesis_job (proposal_id, work_id, volume_id) VALUES (?, ?, ?)',
			).run(proposalId, workId, volumeId)
			commitApproval(db)
		})
		return true
	})
	if (!inserted) return { status: 'stale' as const }
	const running = startResynthesis(host, project.root, {
		proposalId,
		workId,
		volumeId,
	})
	return {
		status: 'applied' as const,
		job: {
			jobId: `resynthesizeVolume:${volumeId}`,
			summary: `重新综合卷「${volume.title}」已开始（预览与综合重跑）`,
			watch: (watchSignal: AbortSignal) =>
				watchResynthesis(running, watchSignal),
		},
	}
}
