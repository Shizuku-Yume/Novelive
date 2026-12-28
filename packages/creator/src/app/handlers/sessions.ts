import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ImageContent } from '@earendil-works/pi-ai'
import { projectFiles } from '@novelive/format/model'
import {
	AgentRuntimeError,
	bindQueuedInput,
	forSessionModel,
} from '../../agent-runtime'
import {
	type CommandInput,
	type DraftContent,
	type EffectiveAt,
	formatAttachmentUrl,
} from '../../contract'
import {
	assembleRoleSession,
	childHandoff,
	getRoleDefinition,
	indexInterruptions,
	isAnchorAllowedForRole,
	RoleBoundaryError,
} from '../../crew'
import { bindTurnAuthority } from '../../crew/roles'
import {
	assetSessions,
	type DomainProject,
	DomainProjectError,
	getAssetCandidate,
	intervene,
	type MessageFocus,
	readAttachment,
	type SessionRecord,
	saveAttachment,
} from '../../domain'
import { chapterDisplayLabel } from '../../domain/assets'
import {
	attachToDraft,
	consumeDraft,
	discardDraft,
	getDraft,
	putDraft,
	sessionDraft,
} from '../../domain/drafts'
import { commitDomainWrite, deleteAttachment } from '../../domain/project'
import { publishChapter } from '../../domain/publication'
import { manualSessionTitle, titleForAnchor } from '../../domain/session-title'
import {
	assertParentSession,
	hasMessage,
	isManualSession,
	type ManualTurn,
	manualTurn,
	readAnchorRedirect,
	requireSession,
	resolveSessionAnchor,
	retryableTail,
	successorChapterId,
	type TurnAuthority,
	validateContext,
} from '../../domain/sessions'
import { effectiveWork, preferences } from '../../domain/settings'
import { isFileDeliveryError } from '../../fs-error'
import { refreshAssetPublications } from './assets'
import { adoptCandidate } from './bible-assets'
import { answerCard, tryOralDecision } from './decisions'
import {
	ANCHOR_KIND_LABELS,
	IMAGE_EXT_TO_MIME,
	isPlainRecord,
	toProposalDto,
	toSessionEntryDto,
	toSessionPageEntryDto,
	toSessionSummaryDto,
} from './dto'
import { activityImages } from './tool-activity'
import { checkNarrowing, requestedAuthority } from './turn-authority'
import type {
	CapabilityHandlerModule,
	CrewHandlerContext,
	WorkTurn,
} from './types'
import { continueMovedPictures, refreshReview } from './workflow'

const manualTurns = new WeakMap<AbortController, ManualTurn>()

async function loadAttachmentImages(
	project: DomainProject,
	attachmentPaths: readonly string[] | undefined,
): Promise<ImageContent[]> {
	if (!attachmentPaths || attachmentPaths.length === 0) return []
	const images: ImageContent[] = []
	for (const relPath of attachmentPaths) {
		const ext = extname(relPath).toLowerCase()
		const mimeType = IMAGE_EXT_TO_MIME[ext]
		if (!mimeType) {
			throw new DomainProjectError(
				'invalid_attachment',
				`不支持的附件图片格式：${relPath}`,
				relPath,
			)
		}
		const buf = await readAttachment(project, relPath)
		images.push({
			type: 'image',
			mimeType,
			data: buf.toString('base64'),
		})
	}
	return images
}

export async function retrySessionTail(
	ctx: CrewHandlerContext,
	input: CommandInput<'session.retry'>,
) {
	return ctx.withWorkTurn(input.workId, async (turn) => {
		const { workId, sessionId } = input
		const project = await ctx.openProjectForWork(workId)
		turn.controller.signal.throwIfAborted()
		turn.sessionId = sessionId
		const previous = retryableTail(project, input)
		assertParentSession(sessionId)
		const session = requireSession(project, workId, sessionId)
		const runtime = ctx.getRoleRuntime(workId, project)
		const focus = project.store
			.listSessionEntries(sessionId)
			.find((entry) => entry.entryId === previous.taskId)?.focus
		const start = await prepareSessionTurn(
			ctx,
			project,
			workId,
			session,
			turn,
			{
				focus,
				instruction: input.instruction,
				resumeExecutionId: previous.executionId,
				manual: manualTurn(project, sessionId, previous.taskId) ?? {},
			},
		)
		turn.controller.signal.throwIfAborted()
		if (
			runtime.registry.isRunning(sessionId) ||
			ctx.activeSessionTurns.has(sessionId)
		)
			throw new DomainProjectError('conflict', '本轮已经开始执行。')
		retryableTail(project, input)
		const executionId = randomUUID()
		// An exact tail retry is the user's permission to resend unfinished text.
		project.database
			.prepare(`UPDATE model_request SET retry_approved_at=?
			WHERE execution_id=? AND target_id=? AND state='unknown' AND retry_approved_at IS NULL`)
			.run(Date.now(), previous.executionId, sessionId)
		await start(executionId)
		project.database
			.prepare(`UPDATE crew_item SET status='resolved' WHERE work_id=? AND source_kind='request' AND status='open'
			AND source_id IN (SELECT request_key FROM model_request WHERE execution_id=? AND target_id=? AND retry_approved_at IS NOT NULL)`)
			.run(workId, previous.executionId, sessionId)
		const updated = requireSession(project, workId, sessionId)
		return {
			session: toSessionSummaryDto(project, updated),
			executionId,
			resumesExecutionId: previous.executionId,
			status: updated.status,
		}
	})
}

function turnChapter(
	session: SessionRecord,
	authority?: TurnAuthority,
	focus?: MessageFocus | null,
) {
	return authority?.authority === 'selected_lines'
		? authority.chapterId
		: (focus?.chapterId ??
				(session.anchorKind === 'chapter' ? session.anchorId : undefined))
}

async function prepareSessionTurn(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	session: SessionRecord,
	turn: WorkTurn,
	promptInput: {
		manual: ManualTurn
		focus?: MessageFocus | null
		instruction?: string
		resumeExecutionId?: string
	},
): Promise<(executionId: string) => Promise<void>> {
	const { signal } = turn.controller
	const { manual } = promptInput
	const resolveModel = ctx.deps.resolveModel
	if (!resolveModel) {
		throw new AgentRuntimeError({
			code: 'invalid_state',
			title: '模型配置未就绪',
			message: '当前尚未配置可用的对话模型，请前往设置页完成模型配置。',
			suggestion: '打开设置配置对应角色模型后重试。',
			actions: ['open_settings'],
			retryable: false,
		})
	}
	const work = project.store.getWork(workId)
	const volumeId = work?.volumeId ?? 'vol-1'
	const prefs = preferences(project, workId)
	const config = await ctx.deps.readCrewConfig?.()
	const runtime = ctx.getRoleRuntime(workId, project)
	const scheduler = ctx.ensureScheduler(workId, project)

	const resolveNextModel = () => {
		const current = preferences(project, workId)
		return resolveModel(session.role, {
			workId,
			sessionId: session.sessionId,
			workOverrides: current.memberModelOverrides,
		})
	}
	const resolvedModel = await resolveNextModel()
	signal.throwIfAborted()
	const baseToolCtx = ctx.deps.toolContextFactory
		? await ctx.deps.toolContextFactory({
				project,
				workId,
				volumeId,
				role: session.role,
				sessionId: session.sessionId,
			})
		: { project, workId, volumeId }
	signal.throwIfAborted()
	const workDoc = await project.readOptional(
		projectFiles.work(volumeId, workId),
	)
	signal.throwIfAborted()
	const effective =
		workDoc && effectiveWork(workDoc, prefs, config?.creationDefaults)
	const assembled = assembleRoleSession({
		onChildStarted: childHandoff(project, runtime, session.sessionId),
		role: session.role,
		anchorKind: session.anchorKind,
		anchorId: session.anchorId,
		context: {
			...baseToolCtx,
			manualTurn: manual,
			async adoptCandidate(
				assetId: string,
				candidateId: string,
				targetRevision: number,
				pendingOnly: boolean,
			) {
				const written = await adoptCandidate(
					ctx,
					project,
					{
						workId,
						assetId,
						candidateId,
						targetRevision,
					},
					pendingOnly,
				)
				if (!written.publication) return { changed: false as const }
				return {
					changed: true as const,
					staleDependentAssetIds: written.output.staleDependentAssetIds,
					publication: written.publication,
				}
			},
			imageTurnSignal: () =>
				runtime.registry.get(session.sessionId)?.imageTurn?.signal,
			manualImagePool:
				session.role === 'painter' || session.role === 'producer'
					? scheduler.assetPool
					: undefined,
			project,
			workId,
			volumeId,
			sessionId: session.sessionId,
			controlHooks: {
				...('controlHooks' in baseToolCtx
					? baseToolCtx.controlHooks
					: undefined),
				onPause: (w) => {
					// The tool cannot await settlement of the run it belongs to.
					void scheduler.hardStopWork(w).catch(() => {})
				},
				onResume: async (w) => {
					await scheduler.resumeWork(w)
				},
				onPlanChange: (w) => refreshReview(ctx, project, w),
				onAnswer: (w, answer) =>
					answerCard(ctx, project, w, session.sessionId, answer),
				onPriorityChange: async (w, priority) => {
					scheduler.queue.setPriority(w, priority)
				},
			},
		},
		promptVars: {
			targetLanguage: effective?.language ?? 'zh-CN',
		},
		requirements: effective?.settings.requirements,
		focus: promptInput?.focus,
		config,
	})

	const scopedPrompt = (prompt: string) =>
		session.scopeRefs?.length
			? `${prompt}\n专项讨论范围：${session.scopeRefs.map((ref) => `${ref.kind} ${ref.id}（修订 ${ref.revision}）`).join('、')}`
			: prompt
	let refreshSourceReview: (() => void) | undefined
	let drawing = false
	const republished = new Set<string>()
	const withEffects = (tool: (typeof assembled.tools)[number]) => {
		const source =
			tool.name === 'source_edit_volumes' ||
			tool.name === 'source_screen_illustrations'
		if (
			!source &&
			tool.name !== 'art_paint' &&
			tool.name !== 'art_inspect' &&
			tool.name !== 'assets_adopt' &&
			tool.name !== 'edit_scene' &&
			tool.name !== 'text_replace'
		) {
			return tool
		}
		return {
			...tool,
			execute: async (
				toolCallId: string,
				params: unknown,
				toolSignal?: AbortSignal,
				onUpdate?: Parameters<typeof tool.execute>[3],
			) => {
				toolSignal?.throwIfAborted()
				const review =
					source &&
					!manual.current &&
					!refreshSourceReview &&
					isPlainRecord(params) &&
					params.action !== 'list'
						? scheduler.beforeSourceEdit(workId)
						: undefined
				const before =
					isPlainRecord(params) && typeof params.assetId === 'string'
						? project.store.getAsset(workId, params.assetId)
						: undefined
				if (tool.name === 'art_paint') drawing = true
				const result = await tool.execute(
					toolCallId,
					params,
					toolSignal,
					onUpdate,
				)
				const details = isPlainRecord(result?.details)
					? result.details
					: undefined
				if (review && details?.workRevision !== undefined)
					refreshSourceReview = review
				// 已提交的全书替换必须完成刷新，即使操作者此刻停止会话。
				const replaced = details?.chapterIds
				const committed =
					tool.name === 'text_replace' &&
					typeof details?.proposalId === 'string' &&
					result?.isError !== true
				const pending =
					committed && isPlainRecord(details?.pendingMaterialization)
						? details.pendingMaterialization
						: undefined
				const pendingChapters = Array.isArray(pending?.chapterIds)
					? new Set(pending.chapterIds)
					: undefined
				const refreshSignal = committed ? undefined : toolSignal
				refreshSignal?.throwIfAborted()
				const editedIds =
					result?.isError === true
						? []
						: committed && Array.isArray(replaced)
							? replaced.map(String)
							: tool.name === 'edit_scene'
								? [
										typeof details?.chapterId === 'string'
											? details.chapterId
											: isPlainRecord(params) &&
													typeof params.chapterId === 'string'
												? params.chapterId
												: session.anchorKind === 'chapter'
													? session.anchorId
													: '',
									]
								: []
				const behind: string[] = []
				let live = false
				for (const id of editedIds) {
					// 发布会读取整章及共享设定，不能用未交付的旧文件冒充新修订。
					if (pending?.bible || pendingChapters?.has(id)) continue
					const chapter = project.store.getChapter(workId, id)
					if (!chapter) continue
					let outcome: Awaited<ReturnType<typeof publishChapter>>
					try {
						outcome = await publishChapter(
							project,
							chapter,
							'text',
							chapter.revision,
							refreshSignal,
						)
					} catch (error) {
						if (
							!committed ||
							(!(error instanceof DomainProjectError) &&
								!isFileDeliveryError(error))
						)
							throw error
						behind.push(
							`${chapterDisplayLabel(project, workId, id)}：重新发布失败，请核对最新版本`,
						)
						ctx.publishWorkEvent(workId, {
							type: 'chapter.changed',
							payload: {
								workId,
								chapterId: id,
								chapterRevision: chapter.revision,
								reason: 'edit',
							},
						})
						continue
					}
					const { publication, changed } = outcome
					if (!publication.published || !changed) {
						ctx.publishWorkEvent(workId, {
							type: 'chapter.changed',
							payload: {
								workId,
								chapterId: id,
								chapterRevision: chapter.revision,
								reason: 'edit',
							},
						})
					}
					if (!publication.published) continue
					if (!changed) {
						behind.push(
							`${chapterDisplayLabel(project, workId, id)}：${outcome.problem ?? '还有制作没做完，做完会一起换上'}`,
						)
						continue
					}
					live = true
					republished.add(chapter.chapterId)
					ctx.publishWorkEvent(workId, {
						type: 'chapter.changed',
						payload: {
							workId,
							chapterId: chapter.chapterId,
							revision: String(chapter.revision),
							chapterRevision: chapter.revision,
							publicationId: publication.publicationId,
							reason: 'republish',
						},
					})
				}
				if (committed && details && behind.length)
					details.publicationWarnings = behind
				if (behind.length)
					result.content.push({
						type: 'text',
						text: `剧本已改，但游玩里还是旧版。${behind.join('；')}。`,
					})
				else if (live && !pending)
					result.content.push({
						type: 'text',
						text: '游玩里已经是改后的样子。',
					})
				const assetId =
					typeof details?.assetId === 'string'
						? details.assetId
						: isPlainRecord(params) && typeof params.assetId === 'string'
							? params.assetId
							: undefined
				if (assetId) {
					const asset = project.store.getAsset(workId, assetId)
					if (
						details &&
						result?.isError !== true &&
						(tool.name === 'art_paint'
							? details.checkPassed === true
							: tool.name === 'assets_adopt' && details.outcome === 'discarded')
					) {
						if (!asset)
							throw new DomainProjectError(
								'not_found',
								'绘制结果缺少对应素材。',
							)
						const versionId =
							typeof details.versionId === 'string'
								? details.versionId
								: undefined
						const version = versionId
							? getAssetCandidate(project, versionId)
							: undefined
						if (version)
							ctx.publishWorkEvent(workId, {
								type: 'asset.candidatesChanged',
								payload: {
									workId,
									assetId,
									candidateId: version.candidateId,
									groupId: version.groupId,
									sessionId: session.sessionId,
								},
							})
					} else if (
						tool.name === 'art_inspect' &&
						result?.isError !== true &&
						asset?.currentContent &&
						before?.currentContent?.contentId !== asset.currentContent.contentId
					) {
						const cachePath = await ctx.copyProjectImageToCache(
							project,
							asset.filePath,
						)
						const { affectedChapterIds: chapterIds } =
							await refreshAssetPublications(ctx, project, workId, assetId)
						ctx.publishWorkEvent(workId, {
							type: 'asset.changed',
							payload: {
								workId,
								assetId,
								kind: asset.kind,
								revision: asset.revision,
								reason: details?.verdict === 'pass' ? 'adopted' : 'placeholder',
								activeRef: asset.currentContent,
								chapterIds,
								cachePath,
							},
						})
					}
				}
				return result
			},
		}
	}

	const wrapTool = (tool: (typeof assembled.tools)[number]) =>
		bindTurnAuthority(withEffects(tool), manual)

	return async (executionId) => {
		const started = Promise.withResolvers<void>()
		signal.throwIfAborted()
		ctx.activeSessionTurns.set(session.sessionId, turn.controller)
		manualTurns.set(turn.controller, manual)
		ctx.deps.onActiveChange?.(workId, true)
		turn.run = runtime
			.runSession({
				sessionId: session.sessionId,
				resolveNextModel,
				model: resolvedModel.model,
				apiKey: resolvedModel.apiKey,
				systemPrompt: scopedPrompt(assembled.systemPrompt),
				tools: assembled.tools.map(wrapTool),
				refreshRole: async () => {
					const role = await assembled.refresh()
					if (role)
						return {
							systemPrompt: scopedPrompt(role.systemPrompt),
							tools: role.tools.map(wrapTool),
						}
				},
				executionId,
				onStarted: started.resolve,
				resumeExecutionId: promptInput.resumeExecutionId,
				...(promptInput.instruction
					? {
							prompt: {
								text: promptInput.instruction,
								focus: promptInput.focus,
							},
						}
					: {}),
				streamFn: ctx.deps.streamFn,
				fetch: ctx.deps.fetch,
				get chapterId() {
					return turnChapter(session, manual.current, promptInput.focus)
				},
				signal,
			})
			.then(() => undefined)
			// 工具已落盘的修改不依赖最后一句回复是否成功。同一轮只核对一次。
			.finally(() => {
				if (manual.current) return
				refreshSourceReview?.()
				for (const id of republished) scheduler.reviewPublication(workId, id)
			})
			.finally(() => {
				ctx.activeSessionTurns.delete(session.sessionId)
				const anyRunning = runtime.registry.listActive(workId).length > 0
				if (!anyRunning) ctx.deps.onActiveChange?.(workId, false)
				if (drawing && !ctx.isClosed() && project.database.isOpen) {
					indexInterruptions(project, workId)
					scheduler.queue.restore(workId)
					scheduler.queue.publish()
				}
				// 作品正在释放时库已经关了，下次打开再接。
				if (!signal.aborted && !manual.current)
					continueMovedPictures(ctx, project, workId)
			})
		await Promise.race([turn.run, started.promise])
	}
}

/**
 * A session send records the user message and execution together, before any
 * model request. Only that never-started execution can be dispatched here.
 */
export async function recoverUndispatchedSessionTurns(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
) {
	if (!ctx.deps.resolveModel) return
	const rows = project.database
		.prepare(`SELECT e.execution_id,e.session_id,e.tail_entry_id
			FROM task_execution e JOIN session_entry m
			ON m.entry_id=e.tail_entry_id AND m.session_id=e.session_id
			WHERE e.work_id=? AND e.status='queued' AND e.task_kind IS NULL
			AND e.task_id=e.tail_entry_id AND m.execution_id=e.execution_id
			AND m.kind='message' AND m.actor='user'
			AND NOT EXISTS(SELECT 1 FROM model_request r WHERE r.execution_id=e.execution_id)
			ORDER BY e.rowid`)
		.all(workId)
	for (const row of rows) {
		const executionId = String(row.execution_id)
		const sessionId = String(row.session_id)
		try {
			await ctx.withWorkTurn(workId, async (turn) => {
				turn.sessionId = sessionId
				const session = requireSession(project, workId, sessionId)
				const entry = project.store
					.listSessionEntries(sessionId)
					.find((value) => value.entryId === row.tail_entry_id)
				if (!entry || ctx.activeSessionTurns.has(sessionId)) return
				const start = await prepareSessionTurn(
					ctx,
					project,
					workId,
					session,
					turn,
					{
						focus: entry.focus,
						manual: manualTurn(project, sessionId, entry.entryId) ?? {},
					},
				)
				await start(executionId)
			})
		} catch (error) {
			// Keep the durable row queued if we cannot prepare this turn. Other
			// sessions and the library must remain available without a model.
			console.warn(
				'Could not recover an undispatched session turn',
				executionId,
				error instanceof Error ? error.name : 'UnknownError',
			)
		}
	}
}

function assertScope(input: CommandInput<'session.open'>) {
	if (input.role === 'producer' || input.anchorKind !== 'rule_topic') return
	const kinds = getRoleDefinition(input.role).supportedFocusKinds
	if (
		input.scopeRefs?.some(
			(ref) =>
				!kinds.some((kind) => kind === ref.kind) &&
				!getRoleDefinition(input.role).anchors.some(
					(kind) => kind === ref.kind,
				),
		)
	) {
		throw new DomainProjectError(
			'invalid_document',
			'该职务不支持所选专项范围。',
		)
	}
}

function contentForStorage(
	input: DraftContent,
	requestedMode: CommandInput<'session.send'>['mode'] = 'auto',
	turnAuthority?: TurnAuthority,
) {
	return {
		format: 'pi-message-v1',
		requestedMode,
		turnAuthority,
		context: {
			authority: input.authority,
			page: input.page,
			citations: input.citations,
			attachmentPaths: input.attachmentPaths,
		},
		message: {
			role: 'user',
			timestamp: Date.now(),
			content: [
				...(input.text?.trim() ? [{ type: 'text', text: input.text }] : []),
				...(input.attachmentPaths ?? []).map((attachmentPath) => ({
					type: 'attachment_ref',
					attachmentPath,
					mimeType: IMAGE_EXT_TO_MIME[extname(attachmentPath).toLowerCase()],
				})),
			],
		},
	}
}

export const sessionsHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'sessions',
		register(registry, ctx) {
			registry.register('session.list', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const page = project.store.sessions.page(input)
					return {
						...page,
						sessions: page.sessions.map((session) =>
							toSessionSummaryDto(project, session),
						),
					}
				}),
			)

			registry.register('session.create', async ({ workId, role }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					const session = project.store.createSession({
						sessionId: `manual:${randomUUID()}`,
						workId,
						role,
						anchorKind: 'work',
						anchorId: workId,
						title: '新会话',
						origin: 'user',
					})
					return { session: toSessionSummaryDto(project, session) }
				}),
			)

			registry.register('session.get', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const session = project.store.getSession(input.sessionId)
					if (!session || session.workId !== input.workId) {
						throw new DomainProjectError(
							'not_found',
							'找不到会话',
							input.sessionId,
						)
					}
					const page = project.store.sessions.timeline(input)
					const images = activityImages(
						project,
						input.workId,
						ctx.copyProjectImageToCache,
					)
					const entries = await Promise.all(
						page.entries.map((entry) =>
							toSessionPageEntryDto(project, input.workId, entry, images.add),
						),
					)
					await images.load()
					const proposals = project.store
						.listProposals(input.workId, {
							proposalIds: page.proposalIds,
						})
						.map((proposal) => toProposalDto(project, proposal))
					return {
						session: toSessionSummaryDto(project, session),
						entries,
						proposals,
						relatedProposals: proposals,
						nextBeforeSeq: page.nextBeforeSeq,
					}
				}),
			)

			registry.register('crew.draft.get', async (input) =>
				ctx.runWrapped(async () => ({
					draft: getDraft(await ctx.openProjectForWork(input.workId), input),
				})),
			)
			registry.register('crew.draft.put', async (input) =>
				ctx.runWrapped(async () => ({
					draft: putDraft(await ctx.openProjectForWork(input.workId), input),
				})),
			)
			registry.register('crew.draft.discard', async (input) =>
				ctx.runWrapped(async () => ({
					discarded: discardDraft(
						await ctx.openProjectForWork(input.workId),
						input,
					),
				})),
			)

			registry.register('session.open', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					assertScope(input)
					const { workId, role } = input
					const { anchorKind, anchorId, assetId } = await resolveSessionAnchor(
						project,
						input,
					)
					if (!isAnchorAllowedForRole(role, anchorKind)) {
						const def = getRoleDefinition(role)
						const err = new RoleBoundaryError(
							role,
							'write_domain',
							`anchor:${anchorKind}`,
						)
						err.message = `角色「${def.title}」不支持锚点类型「${ANCHOR_KIND_LABELS[anchorKind]}」`
						throw err
					}
					if (input.linkedSessionId)
						requireSession(project, workId, input.linkedSessionId)
					const title =
						input.title ??
						(await titleForAnchor(
							project,
							workId,
							role,
							anchorKind,
							anchorId,
							input.focus?.label,
						))
					const focus =
						input.focus ??
						(role === 'producer' &&
						['character', 'location', 'chapter', 'style', 'cg'].includes(
							input.anchorKind,
						)
							? {
									kind: input.anchorKind as MessageFocus['kind'],
									id: input.anchorId,
								}
							: undefined)
					return project.store.runInTransaction(() => {
						const pair = assetId
							? assetSessions(project, workId, assetId, anchorKind, anchorId)
							: undefined
						const existing =
							pair && (role === 'painter' || role === 'art_supervisor')
								? pair[role]
								: project.store.findSessionByAnchor(
										workId,
										role,
										anchorKind,
										anchorId,
									)
						const redirect =
							!existing &&
							readAnchorRedirect(project, workId, anchorKind, anchorId)
						if (
							redirect &&
							!(
								anchorKind === 'chapter' &&
								redirect.successorIds.includes(anchorId)
							)
						)
							throw new DomainProjectError(
								'not_found',
								'原对象已变更，请从后继对象进入。',
							)
						const scopeRefs =
							anchorKind === 'rule_topic' ? input.scopeRefs : undefined
						if (
							existing &&
							scopeRefs &&
							JSON.stringify(existing.scopeRefs) !== JSON.stringify(scopeRefs)
						)
							throw new DomainProjectError(
								'conflict',
								'专项会话已绑定其他范围。',
							)
						const session =
							existing ??
							project.store.createSession({
								workId,
								role,
								anchorKind,
								anchorId,
								title,
								scopeRefs,
								linkedSessionId:
									role === 'art_supervisor'
										? (pair?.painter?.sessionId ?? input.linkedSessionId)
										: input.linkedSessionId,
								origin: input.origin ?? 'user',
							})
						const summary = toSessionSummaryDto(project, session)
						if (summary.anchorKind === 'chapter' && summary.redirect)
							summary.anchorId = successorChapterId(
								project,
								workId,
								summary.redirect.successorIds,
								focus?.chapterId,
							)
						return {
							session: summary,
							created: !existing,
							...(focus ? { focus } : {}),
						}
					})
				}),
			)

			registry.register('session.send', async (input) =>
				ctx.withWorkTurn(input.workId, async (turn) => {
					const { signal } = turn.controller
					const { workId, sessionId } = input
					const project = await ctx.openProjectForWork(workId)
					signal.throwIfAborted()
					assertParentSession(sessionId)
					const session = requireSession(project, workId, sessionId)
					turn.sessionId = sessionId
					const draft = input.draft
						? sessionDraft(project, { workId, sessionId, ref: input.draft })
						: undefined
					const content = draft?.content ?? input
					if (draft && input.authority && input.authority !== content.authority)
						throw new DomainProjectError(
							'conflict',
							'请先保存本次委托范围再发送。',
						)
					if (!hasMessage(content))
						throw new DomainProjectError(
							'invalid_document',
							'请填写正文、添加附件或引用。',
						)
					validateContext(project, workId, sessionId, content)
					const { text, focus, attachmentPaths, replyToEntryId } = content
					const decisionRef = content.decisionRef ?? focus?.decisionRef
					const entryId = randomUUID()
					const runtime = ctx.getRoleRuntime(workId, project)
					const active = ctx.activeSessionTurns.get(sessionId)
					const checkExpectedTurn = () => {
						if (!input.expectedExecutionId) return
						if (
							runtime.registry.get(sessionId)?.executionId !==
							input.expectedExecutionId
						)
							throw new DomainProjectError(
								'conflict',
								'原来的委托已结束，请检查范围后重新发送。',
							)
					}
					checkExpectedTurn()
					if (
						content.authority &&
						!active &&
						runtime.registry.isRunning(sessionId)
					)
						throw new DomainProjectError(
							'conflict',
							'自动制作期间不能改变委托范围，请在本轮结束后发送。',
						)
					const requested = content.authority
						? await requestedAuthority(project, session, content, entryId)
						: undefined
					signal.throwIfAborted()
					const recordContent = (inherited?: DraftContent['authority']) => {
						checkExpectedTurn()
						if (draft) consumeDraft(project, draft)
						if (!session.lastEntryId && isManualSession(sessionId))
							project.store.sessions.nameFromFirstMessage(
								sessionId,
								manualSessionTitle(content),
							)
						return contentForStorage(
							inherited && !requested
								? { ...content, authority: inherited }
								: content,
							input.mode,
							requested,
						)
					}
					if (input.assetAttemptId || input.imageTiming) {
						if (
							!input.assetAttemptId ||
							!input.imageTiming ||
							decisionRef ||
							requested ||
							(active && manualTurns.get(active)?.current)
						)
							throw new DomainProjectError(
								'invalid_document',
								'请选择这次绘制和生效时机。',
							)
						const effectiveAt =
							input.imageTiming === 'interrupt_one'
								? ('now' as const)
								: ('next_turn' as const)
						const mode =
							input.imageTiming === 'interrupt_one'
								? ('steered' as const)
								: ('queued' as const)
						const id = input.assetAttemptId
						const entry = intervene(
							project,
							workId,
							sessionId,
							id,
							input.imageTiming,
							text ?? '',
							() => {
								const saved = project.store.appendSessionEntry({
									sessionId,
									kind: 'sync',
									actor: 'user',
									origin: 'user',
									focus,
									replyToEntryId,
									effectiveAt,
									content: {
										...recordContent(),
										kind: 'image_instruction',
										assetAttemptId: id,
										summary: text ?? '单图意见',
									},
								})
								return toSessionEntryDto(project, workId, saved)
							},
						)
						return {
							sessionId,
							entry,
							mode,
							effectiveAt,
							affectedAttemptId: id,
						}
					}
					if (
						decisionRef &&
						!requested &&
						!(active && manualTurns.get(active)?.current)
					) {
						const local = await tryOralDecision(
							ctx,
							project,
							workId,
							sessionId,
							content,
							decisionRef,
							() => {
								signal.throwIfAborted()
								return recordContent()
							},
						)
						if (local) return local
					}
					const images = await loadAttachmentImages(project, attachmentPaths)
					signal.throwIfAborted()
					// 连着发两句时，上一句可能还在启动：等它开跑，这句接着插进去。
					for (
						let waited = 0;
						waited < 15_000 &&
						!runtime.registry.isRunning(sessionId) &&
						ctx.activeSessionTurns.has(sessionId);
						waited += 50
					)
						await delay(50, undefined, { signal })
					checkExpectedTurn()
					const live = runtime.registry.get(sessionId)
					const controller = ctx.activeSessionTurns.get(sessionId)
					if (active && active !== controller)
						throw new DomainProjectError('conflict', '本轮已结束，请重新发送。')
					const manual = controller && manualTurns.get(controller)
					if (live && requested && !manual)
						throw new DomainProjectError(
							'conflict',
							'自动制作期间不能改变委托范围，请在本轮结束后发送。',
						)
					if (live && requested && input.mode === 'follow_up')
						throw new DomainProjectError(
							'conflict',
							'之后再做会沿用本轮范围。要收窄范围，请改用本轮纠正。',
						)
					const start =
						!live && ctx.deps.resolveModel
							? await prepareSessionTurn(ctx, project, workId, session, turn, {
									focus,
									manual: { current: requested },
								})
							: undefined
					signal.throwIfAborted()
					if (
						!live &&
						(ctx.activeSessionTurns.has(sessionId) ||
							runtime.registry.isRunning(sessionId))
					)
						throw new DomainProjectError(
							'conflict',
							'会话正在启动，请稍后插话。',
						)
					// pi 在当前轮（含工具）结束后取 steering 队列，耗尽后才处理 follow-up。
					const mode = live
						? input.mode === 'follow_up'
							? ('follow_up' as const)
							: ('steered' as const)
						: start
							? ('started' as const)
							: ('queued' as const)
					const effectiveAt: EffectiveAt = live
						? mode === 'follow_up'
							? 'after_turn'
							: 'next_turn'
						: start
							? 'now'
							: 'queued'
					const executionId = start ? randomUUID() : undefined
					const chapterId = turnChapter(session, requested, focus)
					const record = () => {
						checkNarrowing(project, workId, manual?.current, requested)
						if (live) project.store.markSessionSteered(sessionId, true)
						return project.store.appendSessionEntry({
							entryId,
							sessionId,
							kind: 'message',
							actor: 'user',
							origin: 'user',
							focus,
							decisionRef,
							replyToEntryId,
							effectiveAt,
							executionId: live?.executionId ?? executionId,
							taskId: live?.taskId ?? entryId,
							content: recordContent(manual?.current?.authority),
						})
					}
					// 插话没有文件或新任务。提交成功后同步入队，中间不让另一个回合接手。
					const entry = live
						? project.store.runInTransaction(record)
						: await commitDomainWrite(project, {
								files: [],
								executions: executionId
									? [
											{
												executionId,
												workId,
												sessionId,
												tailEntryId: entryId,
												taskId: entryId,
												inputRef: {
													chapterId,
													inputChapterRevision: chapterId
														? project.store.getChapter(workId, chapterId)
																?.revision
														: undefined,
													assetId: focus?.assetId,
													upstreamResultRefs: focus?.contentRef
														? [focus.contentRef]
														: [],
												},
											},
										]
									: undefined,
								record,
								dispatch: start,
							})
					if (live) {
						const message = forSessionModel(
							{
								role: 'user',
								timestamp: entry.createdAt,
								content: [
									...(text?.trim() ? [{ type: 'text' as const, text }] : []),
									...images,
								],
							},
							content,
						)
						bindQueuedInput(message, entry.entryId)
						const delivered =
							runtime.registry.get(sessionId) === live &&
							(mode === 'follow_up'
								? runtime.registry.followUp(sessionId, message)
								: runtime.registry.steer(sessionId, message))
						if (delivered && requested && manual) manual.current = requested
						if (!delivered)
							throw new DomainProjectError(
								'conflict',
								'本轮已结束，请重新发送。',
							)
						runtime.streamBus.publishSessionDelta({
							sessionId,
							workId,
							role: session.role,
							entrySeq: entry.seq,
							updatedAt: entry.createdAt,
						})
					}
					runtime.publishWorkRoleSummary(workId)
					return {
						sessionId,
						mode,
						effectiveAt,
						entry: toSessionEntryDto(project, workId, entry),
					}
				}),
			)

			registry.register('session.retry', (input) =>
				retrySessionTail(ctx, input),
			)

			registry.register('session.resend', async ({ workId, sessionId }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					return {
						resent: ctx.getRoleRuntime(workId, project).resend(sessionId),
					}
				}),
			)

			registry.register('session.abort', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const session = project.store.getSession(input.sessionId)
					if (!session || session.workId !== input.workId) {
						throw new DomainProjectError(
							'not_found',
							'找不到会话',
							input.sessionId,
						)
					}
					const turnController = ctx.activeSessionTurns.get(input.sessionId)
					turnController?.abort()
					const runtime = ctx.getRoleRuntime(input.workId, project)
					const aborted = runtime.abort(input.sessionId)
					if (!aborted && session.status === 'running') {
						project.store.updateSessionStatus(input.sessionId, 'interrupted')
					}
					runtime.publishWorkRoleSummary(input.workId)
					const updated = project.store.getSession(input.sessionId) ?? session
					return {
						aborted: aborted || turnController !== undefined,
						session: toSessionSummaryDto(project, updated),
					}
				}),
			)

			registry.register('session.subscribe', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const session = project.store.getSession(input.sessionId)
					if (!session || session.workId !== input.workId) {
						throw new DomainProjectError(
							'not_found',
							'找不到会话',
							input.sessionId,
						)
					}
					// Only one active stream subscription per sessionId; unsubscribe previous if re-subscribing
					const existing = ctx.subscribedSessions.get(input.sessionId)
					if (existing) {
						existing.unsubscribe()
						ctx.sessionDeltaTail.delete(input.sessionId)
					}
					const unsubscribe = ctx.streamBus.subscribeSession(
						input.sessionId,
						(delta) => ctx.publishSessionDeltaEvent(delta),
					)
					ctx.subscribedSessions.set(input.sessionId, {
						workId: input.workId,
						unsubscribe,
					})
					return {
						subscribed: true as const,
						sessionId: input.sessionId,
					}
				}),
			)

			registry.register('session.unsubscribe', async (input) =>
				ctx.runWrapped(async () => {
					const existing = ctx.subscribedSessions.get(input.sessionId)
					if (existing) {
						existing.unsubscribe()
						ctx.subscribedSessions.delete(input.sessionId)
						// 退订即丢弃未拼完的尾部，重订阅后的新文本不得接上旧片段
						ctx.sessionDeltaTail.delete(input.sessionId)
					}
					return {
						unsubscribed: true as const,
						sessionId: input.sessionId,
					}
				}),
			)

			registry.register('session.attachment.upload', async (input) =>
				ctx.runWrapped(async () => {
					const workId = input.draft?.workId ?? input.workId
					const project = await ctx.openProjectForWork(workId)
					const original = input.draft
						? sessionDraft(project, input.draft)
						: undefined
					const bytes = Buffer.from(input.dataBase64, 'base64')
					const saved = await saveAttachment(project, {
						data: bytes,
						filename: input.filename,
						...(input.mimeType ? { mimeType: input.mimeType } : {}),
					})
					if (input.draft && original) {
						try {
							attachToDraft(project, input.draft, saved.relativePath, original)
						} catch (error) {
							await deleteAttachment(project, saved.relativePath)
							throw error
						}
					}
					return {
						attachmentId: saved.attachmentId,
						relativePath: saved.relativePath,
						url: formatAttachmentUrl(workId, saved.relativePath),
						bytes: saved.bytes,
						mimeType: saved.mimeType,
					}
				}),
			)
		},
	}
