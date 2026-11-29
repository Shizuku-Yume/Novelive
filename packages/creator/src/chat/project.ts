import { projectFiles } from '@novelive/format/model'
import type { ProviderLimiter } from '../agent/index.js'
import {
	applyBibleProposal,
	bibleRevision,
	readCommittedBible,
} from '../bible/editing'
import type { createConfigStore } from '../config'
import type { CreativeRevisions } from '../editor/revisions'
import type { Project } from '../project'
import { prepareVolume } from '../project-pipeline'
import { createReplayFetch, type ReplayOptions } from '../replay'
import { SourceIndex } from '../source-index'
import { readBible, validatePatch } from '../synthesis/patch'
import { type TaskBudgetLimits, usageMethods, withUsage } from '../usage'
import {
	type ChatEvent,
	ChatService,
	type ProposalActions,
	type SubagentLimits,
} from './index'
import { draftRulesTool } from './organizer'
import { readTools } from './read-tools'
import { createReadBible } from './read-tools-bible'
import {
	appendRules,
	requirementsRevision,
	rulesRevision,
	writeRequirements,
} from './settings'
import type { JobOutcome, ProposalJob } from './tools'

const isStale = (error: unknown) =>
	!!error &&
	typeof error === 'object' &&
	'code' in error &&
	error.code === 'stale_revision'

export type ProposalWorkflows = {
	/**
	 * Start volume re-synthesis (preview + synthesis) for an approved proposal.
	 * Returns the job handle whose `watch` settles at completion.
	 */
	resynthesizeVolume(
		volumeId: string,
		signal: AbortSignal,
	): Promise<ProposalJob>
	/**
	 * Observe a queued chapter redo to its terminal state. The redo itself is
	 * enqueued by `CreativeRevisions.redoChapter` inside `applyIfCurrent`; this
	 * watch only reports the outcome.
	 */
	watchChapterRedo(
		chapterId: string,
		signal: AbortSignal,
		startedAt?: number,
	): Promise<JobOutcome>
}

export function projectProposals(
	project: Project,
	workId: string,
	revisions?: CreativeRevisions,
	workflows?: ProposalWorkflows,
): ProposalActions {
	async function prepareBibleOrGlossary(
		intent: Extract<
			Parameters<ProposalActions['prepare']>[0],
			{ kind: 'bible' | 'glossary' }
		>,
		signal: AbortSignal,
	) {
		const volume = await project.read(projectFiles.volume(intent.volumeId))
		if (!volume.workIds.includes(workId))
			throw { code: 'not_found', message: '工程中找不到这部作品或卷' }
		const bible = await readCommittedBible(project)
		const chapters = new Set<string>()
		const series = await project.read(projectFiles.series)
		for (const volumeId of series.volumeIds) {
			const volume = await project.read(projectFiles.volume(volumeId))
			for (const id of volume.workIds) {
				const work = await project.read(projectFiles.work(volumeId, id))
				for (const chapter of work.chapterIds) chapters.add(chapter)
			}
		}
		validatePatch(
			bible,
			intent.kind === 'bible' ? intent.changes : [],
			intent.kind === 'glossary' ? intent.changes : [],
			chapters,
			chapters,
			false,
		)
		signal.throwIfAborted()
		const { reason, ...payload } = intent
		return {
			prompt: reason,
			chapterIds: (
				await project.read(projectFiles.work(intent.volumeId, workId))
			).chapterIds,
			payload: {
				...payload,
				expectedRevision: bibleRevision(bible),
			},
		}
	}

	return {
		async prepare(intent, signal) {
			signal.throwIfAborted()
			if (
				revisions &&
				(intent.kind === 'rewriteScene' ||
					intent.kind === 'redrawImage' ||
					intent.kind === 'redoChapter')
			) {
				if (intent.kind === 'redrawImage')
					return {
						prompt: intent.reason,
						chapterIds: [],
						payload: {
							kind: 'redrawImage',
							assetId: intent.assetId,
							expectedRevision: await revisions.imageRevision(intent.assetId),
							...(intent.instruction
								? { instruction: intent.instruction }
								: {}),
						},
					}
				const expectedRevision = await (intent.kind === 'redoChapter'
					? revisions.redoChapterRevision(intent.chapterId)
					: revisions.chapterRevision(intent.chapterId))
				return {
					prompt: intent.reason,
					chapterIds: [intent.chapterId],
					payload:
						intent.kind === 'redoChapter'
							? {
									kind: 'redoChapter',
									chapterId: intent.chapterId,
									expectedRevision,
								}
							: {
									kind: 'rewriteScene',
									request: {
										workId,
										chapterId: intent.chapterId,
										sceneId: intent.sceneId,
										instruction: intent.instruction,
										expectedRevision,
									},
								},
				}
			}
			if (intent.kind === 'requirements') {
				const current = await requirementsRevision(project, workId)
				return {
					prompt: intent.reason,
					chapterIds: current.chapterIds,
					payload: {
						kind: 'requirements',
						expectedRevision: current.revision,
						previous: current.current,
						next: intent.text,
					},
				}
			}
			if (intent.kind === 'rule') {
				if (intent.scope === 'chapter' && intent.chapterId === undefined)
					throw {
						code: 'invalid_config',
						message: '章节级规则必须指定章节。',
					}
				const current = await rulesRevision(
					project,
					workId,
					intent.scope === 'chapter' ? intent.chapterId : undefined,
				)
				const rule = intent.rule.trim()
				if (!rule)
					throw { code: 'invalid_config', message: '规则内容不能为空。' }
				const existing =
					intent.scope === 'chapter' ? current.chapterRules : current.workRules
				if (existing.some((present) => present.trim() === rule))
					throw {
						code: 'invalid_config',
						message: '这条规则已存在，无需重复添加。',
					}
				return {
					prompt: intent.reason,
					chapterIds:
						intent.scope === 'chapter' && intent.chapterId !== undefined
							? [intent.chapterId]
							: current.chapterIds,
					payload: {
						kind: 'rule',
						expectedRevision: current.revision,
						scope: intent.scope,
						...(intent.scope === 'chapter' && intent.chapterId !== undefined
							? { chapterId: intent.chapterId }
							: {}),
						rule,
						rules: [rule],
					},
				}
			}
			if (intent.kind === 'resynthesizeVolume') {
				const readFiles = async () => {
					try {
						return {
							volume: await project.read(projectFiles.volume(intent.volumeId)),
							work: await project.read(
								projectFiles.work(intent.volumeId, workId),
							),
						}
					} catch (error) {
						if (
							error &&
							typeof error === 'object' &&
							'code' in error &&
							error.code === 'ENOENT'
						)
							throw { code: 'not_found', message: '工程中找不到这部作品或卷' }
						throw error
					}
				}
				const { volume, work } = await readFiles()
				if (!volume.workIds.includes(workId))
					throw { code: 'not_found', message: '工程中找不到这部作品或卷' }
				const bible = await readBible(project)
				return {
					prompt: intent.reason,
					chapterIds: work.chapterIds,
					payload: {
						kind: 'resynthesizeVolume',
						volumeId: intent.volumeId,
						expectedRevision: bibleRevision(bible),
					},
				}
			}
			if (intent.kind !== 'bible' && intent.kind !== 'glossary')
				throw { code: 'unsupported', message: '未知的提议种类' }
			return prepareBibleOrGlossary(intent, signal)
		},
		async applyIfCurrent(proposal, signal, commitApproval) {
			signal.throwIfAborted()
			if (proposal.workId !== workId)
				throw { code: 'not_found', message: '提议不属于当前作品' }
			const { payload } = proposal
			if (
				revisions &&
				(payload.kind === 'rewriteScene' ||
					payload.kind === 'redrawImage' ||
					payload.kind === 'redoChapter')
			) {
				try {
					if (payload.kind === 'rewriteScene')
						return {
							status: 'applied' as const,
							rewrite: await revisions.rewriteScene(
								payload.request,
								signal,
								commitApproval,
							),
						}
					if (payload.kind === 'redrawImage') {
						await revisions.regenerateImage(
							{
								workId,
								assetId: payload.assetId,
								expectedRevision: payload.expectedRevision,
								count: 1,
								...(payload.instruction
									? { instruction: payload.instruction }
									: {}),
							},
							signal,
						)
						return { status: 'applied' as const }
					}
					await revisions.redoChapter(
						{
							workId,
							chapterId: payload.chapterId,
							expectedRevision: payload.expectedRevision,
						},
						commitApproval,
					)
					if (!workflows) return { status: 'applied' as const }
					return {
						status: 'applied' as const,
						job: {
							jobId: `redoChapter:${payload.chapterId}`,
							summary: `重做章节已排入制作队列`,
							watch: (watchSignal: AbortSignal) =>
								workflows.watchChapterRedo(payload.chapterId, watchSignal),
						},
					}
				} catch (error) {
					if (isStale(error)) return { status: 'stale' as const }
					throw error
				}
			}
			if (payload.kind === 'requirements') {
				try {
					await writeRequirements(
						project,
						workId,
						payload.expectedRevision,
						payload.next,
						commitApproval,
					)
					return { status: 'applied' as const }
				} catch (error) {
					if (isStale(error)) return { status: 'stale' as const }
					throw error
				}
			}
			if (payload.kind === 'rule') {
				try {
					await appendRules(
						project,
						workId,
						payload.expectedRevision,
						{
							scope: payload.scope,
							...(payload.chapterId !== undefined
								? { chapterId: payload.chapterId }
								: {}),
							rules: payload.rules ?? [payload.rule],
							replaces: [],
						},
						commitApproval,
					)
					return { status: 'applied' as const }
				} catch (error) {
					if (isStale(error)) return { status: 'stale' as const }
					throw error
				}
			}
			if (payload.kind === 'resynthesizeVolume') {
				if (!workflows)
					throw {
						code: 'invalid_config',
						message: '重新综合的执行器未配置',
					}
				const bible = await readBible(project)
				if (bibleRevision(bible) !== payload.expectedRevision)
					return { status: 'stale' as const }
				const job = await workflows.resynthesizeVolume(payload.volumeId, signal)
				return {
					status: 'applied' as const,
					job,
				}
			}
			if (payload.kind !== 'bible' && payload.kind !== 'glossary')
				throw { code: 'unsupported', message: '未知的提议种类' }
			return applyBibleProposal(project, proposal, commitApproval)
		},
		async recoverJob(proposal, startedAt, signal) {
			if (proposal.payload.kind === 'redoChapter')
				return workflows?.watchChapterRedo(
					proposal.payload.chapterId,
					signal,
					startedAt,
				)
		},
	}
}

export type ProjectChatOptions = {
	limiter?: ProviderLimiter
	subagentLimits?: SubagentLimits
	taskBudget?: TaskBudgetLimits
}

export async function projectChat(
	project: Project,
	workId: string,
	config: ReturnType<typeof createConfigStore>,
	cacheDir: string,
	replay: ReplayOptions | undefined,
	emit: (event: ChatEvent) => void,
	revisions?: CreativeRevisions,
	options?: ProjectChatOptions,
) {
	const series = await project.read(projectFiles.series)
	let title: string | undefined
	let language: string | undefined
	let ownVolumeId: string | undefined
	for (const volumeId of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(volumeId))
		if (!volume.workIds.includes(workId)) continue
		ownVolumeId = volumeId
		const work = await project.read(projectFiles.work(volumeId, workId))
		title = work.title
		language = work.language
		break
	}
	if (title === undefined || ownVolumeId === undefined)
		throw { code: 'not_found', message: '工程中找不到这部作品' }
	project.database
		.prepare(
			'INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, ?)',
		)
		.run(workId, title, Date.now())

	/**
	 * Volume re-synthesis behind `propose_resynthesize_volume`: runs the same
	 * public prepare pipeline (preview + synthesis) the initial import uses, on
	 * the organizer/director role connections. Completion is reported back into
	 * the session as a `<job-result>` message by the chat service.
	 */
	const workflows: ProposalWorkflows = {
		async resynthesizeVolume(volumeId, signal) {
			const volume = await project.read(projectFiles.volume(volumeId))
			if (!volume.workIds.includes(workId))
				throw { code: 'not_found', message: '工程中找不到这部作品或卷' }
			const work = await project.read(projectFiles.work(volumeId, workId))
			const [organizer, director, concurrency] = await Promise.all([
				config.resolveRoleModel('organizer'),
				config.resolveRoleModel('director'),
				config.resolveTextConcurrency(),
			])
			const baseFetch = createReplayFetch(replay)
			const fetch = options?.limiter
				? options.limiter.wrapFetch(baseFetch, { priority: 'background' })
				: baseFetch
			const run = async () => {
				const result = await withUsage(project, workId, 'synthesize', () =>
					prepareVolume(project, volumeId, {
						previewConnection: organizer,
						synthesisConnection: director,
						language: work.language,
						requirements: work.settings.requirements || undefined,
						fetch,
						signal,
						concurrency,
					}),
				)
				return result
			}
			const running = run()
			return {
				jobId: `resynthesizeVolume:${volumeId}`,
				summary: `重新综合卷「${volume.title}」已开始（预览与综合重跑）`,
				async watch(watchSignal) {
					watchSignal.throwIfAborted()
					try {
						const result = await running
						return {
							status: 'done' as const,
							summary: `卷「${volume.title}」重新综合完成：${result.previews.length} 章预览、${result.synthesis.chapters.length} 章骨架、设定补丁 ${result.synthesis.biblePatch.length} 条、术语补丁 ${result.synthesis.glossaryPatch.length} 条`,
						}
					} catch (error) {
						if (signal.aborted || watchSignal.aborted)
							return { status: 'cancelled' as const, summary: '重新综合已取消' }
						return {
							status: 'failed' as const,
							summary: `重新综合失败：${error instanceof Error ? error.message : String(error)}`,
						}
					}
				},
			}
		},
		async watchChapterRedo(chapterId, signal, started = Date.now()) {
			// Poll the shared project database: the chapter task row is the single
			// source of truth for the redo outcome, and polling survives event
			// ordering because the scheduler writes the terminal state atomically.
			while (true) {
				signal.throwIfAborted()
				const row = project.database
					.prepare(
						`SELECT task.status, task.error_type, work.pause_reason
						FROM task JOIN work USING (work_id)
						WHERE work_id = ? AND task.kind = 'chapter' AND task.ref_id = ?`,
					)
					.get(workId, chapterId) as
					| {
							status: string
							error_type: string | null
							pause_reason: string | null
					  }
					| undefined
				if (!row)
					return {
						status: 'failed' as const,
						summary: '制作队列中找不到这一章的任务',
					}
				if (row.status === 'done')
					return {
						status: 'done' as const,
						summary: `章节重做完成，可以查看新的章节内容`,
					}
				if (row.status === 'needs_attention')
					return {
						status: 'failed' as const,
						summary: `章节重做失败${row.error_type ? `（${row.error_type}）` : ''}，已标记为需要处理`,
					}
				if (
					row.status === 'cancelled' ||
					(row.status === 'interrupted' && row.pause_reason === 'stopped')
				)
					return { status: 'cancelled' as const, summary: '章节重做已取消' }
				if (Date.now() - started > 1000 * 60 * 60 * 12)
					return {
						status: 'cancelled' as const,
						summary: '章节重做等待超时，不再继续关注',
					}
				// Abort-aware pause: the wait ends as soon as the watcher is
				// cancelled, and each iteration's listener removes itself.
				const pause = Promise.withResolvers<void>()
				const done = () => {
					clearTimeout(timer)
					signal.removeEventListener('abort', done)
					pause.resolve()
				}
				const timer = setTimeout(done, 3000)
				signal.addEventListener('abort', done, { once: true })
				await pause.promise
			}
		},
	}
	return usageMethods(
		new ChatService({
			database: project.database,
			workId,
			cacheDir,
			mainModel: () => config.resolveTextModel('main'),
			summaryModel: () => config.resolveTextModel('fast'),
			titleModel: () => config.resolveRoleModel('organizer'),
			language,
			organizerTools: ({ fetch }) => [
				draftRulesTool({
					workId,
					db: project.database,
					fetch,
					model: () => config.resolveRoleModel('organizer'),
					source: async ({ chapterId }) => {
						const work = await project.read(
							projectFiles.work(ownVolumeId, workId),
						)
						if (chapterId !== undefined && !work.chapterIds.includes(chapterId))
							throw new Error(
								`Unknown chapterId ${chapterId}; the work has ${work.chapterIds.length} chapters — pick one of their ids from get_work_overview.`,
							)
						const rows = project.database
							.prepare(
								`SELECT chapter_id AS chapterId, scene_id AS sceneId, line_id AS lineId,
									previous, next FROM history
								 WHERE work_id = ? AND origin = 'creator' AND kind IN ('text', 'expression')
								 ${chapterId === undefined ? '' : 'AND chapter_id = ?'}
								 ORDER BY at DESC, rowid DESC LIMIT 200`,
							)
							.all(
								...(chapterId === undefined ? [workId] : [workId, chapterId]),
							) as unknown as {
							chapterId: string | null
							sceneId: string | null
							lineId: string | null
							previous: string | null
							next: string | null
						}[]
						const decode = (raw: string | null): string | null => {
							if (raw === null) return null
							try {
								const value: unknown = JSON.parse(raw)
								return typeof value === 'string' ? value : raw
							} catch {
								return raw
							}
						}
						return {
							language: work.language,
							edits: rows.map((row) => ({
								...(row.chapterId !== null ? { chapterId: row.chapterId } : {}),
								...(row.sceneId !== null ? { sceneId: row.sceneId } : {}),
								...(row.lineId !== null ? { lineId: row.lineId } : {}),
								previous: decode(row.previous),
								next: decode(row.next),
							})),
							workRules: [...work.settings.rules],
							chapterRules: Object.fromEntries(
								Object.entries(work.settings.chapterRules).map(
									([id, rules]) => [id, [...rules]],
								),
							),
							chapterIds: [...work.chapterIds],
						}
					},
				}),
			],
			readTools: readTools({
				project,
				workId,
				volumeId: ownVolumeId,
				sourceIndex: new SourceIndex(project.database),
				bible: createReadBible(),
				vision: async () => {
					const connection = await config.resolveTextModel('main')
					return connection.vision === true
				},
			}),
			proposals: projectProposals(project, workId, revisions, workflows),
			// Specialist sub-agents resolved from the configured production roles
			// (spec §4.7): investigator and bible auditor run on the director slot,
			// the continuity checker on the script-reviewer's slot.
			children: {
				investigator: () => config.resolveRoleModel('director'),
				continuity_checker: () => config.resolveRoleModel('reviewer-script'),
				bible_auditor: () => config.resolveRoleModel('director'),
			},
			...(options?.limiter ? { limiter: options.limiter } : {}),
			...(options?.subagentLimits
				? { subagentLimits: options.subagentLimits }
				: {}),
			...(options?.taskBudget ? { taskBudget: options.taskBudget } : {}),
			replay,
			emit,
		}),
		project,
		workId,
		'chat',
	)
}
