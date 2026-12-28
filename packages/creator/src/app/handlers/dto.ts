import type { ImageContent } from '@earendil-works/pi-ai'
import { compile } from '@earendil-works/pi-schema'
import {
	looksLikeScriptText,
	sanitizeCardText,
	type UiCard,
} from '../../agent-runtime'
import type { DraftContent } from '../../contract'
import {
	type CrewQueueSnapshotDto,
	formatAttachmentUrl,
	type ProposalDto,
	type RoleModelBinding,
	type RoleRuleDto,
	type SessionEntryDto,
	type SessionSummaryDto,
} from '../../contract'
import { handoffSchema } from '../../contract/sessions'
import { roleModelBindingSchema } from '../../contract/settings'
import {
	CREW_ROLE_MODEL_DEFAULTS,
	type CrewProductionRoleKey,
	type CrewRoleModelBinding,
	type EffectiveWorkflowPlan,
	listClearedGates,
	manualChecks,
	PAINTER_VARIANT_DEFAULT_SLOT,
	type ProductionQueueSnapshot,
	type WorkRoleModelOverrides,
} from '../../crew'
import {
	type AnchorKind,
	type AssetRecord,
	actionKindDisplayLabel,
	CREW_ROLES,
	createDisplayTextResolver,
	type DomainProject,
	type ProposalRecord,
	type RoleRuleRecord,
	readAttachment,
	type SessionEntryRecord,
	type SessionRecord,
} from '../../domain'
import { chapterAssetIds } from '../../domain/board'
import { resolveAssetAnchor } from '../../domain/sessions'
import {
	CREW_TOOL_DISPLAY_OPTIONS,
	resolveCardDisplayText,
	sanitizeFocus,
	sessionActivity,
	stripRawErrorFromCard,
} from '../services'
import { toolActivity } from './tool-activity'
import type { CrewHandlerContext } from './types'

export { CREW_TOOL_DISPLAY_OPTIONS }

export const IMAGE_EXT_TO_MIME: Record<string, ImageContent['mimeType']> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
}

export const ALL_MEMBER_MODEL_ROLES: readonly CrewProductionRoleKey[] = [
	...CREW_ROLES,
	'painterVariant',
]

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function defaultBindingForMemberRole(
	role: CrewProductionRoleKey,
): RoleModelBinding {
	if (role === 'painterVariant') {
		return PAINTER_VARIANT_DEFAULT_SLOT
	}
	return CREW_ROLE_MODEL_DEFAULTS[role]
}

const handoff = compile(handoffSchema)
const modelBinding = compile(roleModelBindingSchema)

export function readWorkMemberOverrides(
	metadata: Record<string, unknown> | undefined,
): WorkRoleModelOverrides {
	if (!metadata || !isPlainRecord(metadata.memberModelOverrides)) {
		return {}
	}
	const raw = metadata.memberModelOverrides
	const out: WorkRoleModelOverrides = {}
	for (const role of ALL_MEMBER_MODEL_ROLES) {
		const val = raw[role]
		if (modelBinding.check(val)) out[role] = val
	}
	return out
}

export function toMemberModelBindingDto(
	role: CrewProductionRoleKey,
	workOverrides: WorkRoleModelOverrides,
	globalRoleModels?: Partial<
		Record<CrewProductionRoleKey, CrewRoleModelBinding>
	>,
) {
	const workOverride = workOverrides[role] ?? null
	const globalBinding = globalRoleModels?.[role]
	const effectiveBinding =
		workOverride ?? globalBinding ?? defaultBindingForMemberRole(role)
	return {
		role,
		binding: workOverride as RoleModelBinding | null,
		effectiveBinding: effectiveBinding as RoleModelBinding,
		overridden: workOverride !== null,
	}
}

// Pi 的流式 thinking_delta 不区分来源。收尾及重开时按这条消息自身的协议、
// 通道标记读取，不下发回放签名，也不把通用 thinking 当作摘要。
function thinkingSummary(
	message: Record<string, unknown>,
	resolve: (text: string) => string,
): string | undefined {
	const { api, content } = message
	const responses = api === 'openai-responses'
	if (
		message.role !== 'assistant' ||
		(!responses && api !== 'openai-completions') ||
		!Array.isArray(content)
	)
		return

	const visible = (part: unknown): part is Record<string, unknown> =>
		isPlainRecord(part) &&
		!part.redacted &&
		!part.private &&
		!part.encrypted &&
		(part.visibility === undefined || part.visibility === 'public')
	const parts: string[] = []
	function add(value: unknown) {
		if (typeof value !== 'string') return
		const text = resolve(value).trim()
		if (!text || sanitizeCardText(text) !== text || looksLikeScriptText(text))
			return
		// 一条摘要可能跨多个自然段。只隐藏未解析的标识，不丢掉整段说明。
		if (
			/[{}\\]|(?:^|\s|[「（(])\/\S+|:\/\//u.test(text) ||
			/\b(?:bearer\s+|sk-|authorization|api[-_ ]?key\b|(?:key|secret|password|token)\s*[:=])|(?:密钥|令牌)\s*[:：=]/iu.test(
				text,
			)
		)
			return
		parts.push(text.replace(/\b(?:\w+_\w+|[a-zA-Z]+Id)\b/gu, '…'))
	}
	for (const block of content) {
		if (!visible(block) || block.type !== 'thinking') continue
		const signature = block.thinkingSignature
		if (!responses && signature === 'reasoning_content') {
			add(block.thinking)
			continue
		}
		if (
			typeof signature !== 'string' ||
			!signature.startsWith(responses ? '{' : '[')
		)
			continue
		let item: unknown
		try {
			item = JSON.parse(signature)
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error
			continue // 不透明签名没有可读摘要。
		}
		if (responses) {
			if (!visible(item) || item.type !== 'reasoning') continue
			item = item.summary
		}
		if (!Array.isArray(item)) continue
		for (const part of item) {
			if (
				!visible(part) ||
				part.type !== (responses ? 'summary_text' : 'reasoning.summary')
			)
				continue
			add(responses ? part.text : part.summary)
		}
	}
	return parts.join('\n\n') || undefined
}

type MessageTextPart = { text: string; attachmentPath?: string }

function messageTextParts(messageContent: unknown): MessageTextPart[] {
	if (typeof messageContent === 'string') return [{ text: messageContent }]
	const blocks = Array.isArray(messageContent)
		? messageContent
		: [messageContent]
	const parts: MessageTextPart[] = []
	for (const block of blocks) {
		if (!isPlainRecord(block)) continue
		if (block.type === 'text' && typeof block.text === 'string')
			parts.push({ text: block.text })
		else if (block.type === 'text_ref' && typeof block.preview === 'string')
			parts.push({
				text: block.preview,
				attachmentPath:
					typeof block.attachmentPath === 'string'
						? block.attachmentPath
						: undefined,
			})
	}
	return parts
}

function extractTextFromPiMessage(
	workId: string,
	rawMessage: Record<string, unknown>,
): {
	messageRole?: 'user' | 'assistant' | 'toolResult' | 'system'
	text?: string
	attachments?: SessionEntryDto['attachments']
	isError?: boolean
} {
	const role =
		rawMessage.role === 'user' ||
		rawMessage.role === 'assistant' ||
		rawMessage.role === 'toolResult' ||
		rawMessage.role === 'system'
			? rawMessage.role
			: undefined

	const textParts = messageTextParts(rawMessage.content)
	const attachments: NonNullable<SessionEntryDto['attachments']> = []

	if (Array.isArray(rawMessage.content)) {
		for (const block of rawMessage.content) {
			if (
				isPlainRecord(block) &&
				block.type === 'attachment_ref' &&
				typeof (block.attachmentPath ?? block.relativePath) === 'string'
			) {
				const relPath =
					typeof block.attachmentPath === 'string'
						? block.attachmentPath
						: (block.relativePath as string)
				attachments.push({
					relativePath: relPath,
					url: formatAttachmentUrl(workId, relPath),
					mimeType:
						typeof block.mimeType === 'string' ? block.mimeType : 'image/png',
				})
			}
		}
	}

	return {
		...(role ? { messageRole: role } : {}),
		...(textParts.length > 0
			? { text: textParts.map(({ text }) => text).join('\n') }
			: {}),
		...(attachments.length > 0 ? { attachments } : {}),
		...(typeof rawMessage.isError === 'boolean'
			? { isError: rawMessage.isError }
			: {}),
	}
}

export function toSessionEntryDto(
	project: DomainProject,
	workId: string,
	entry: SessionEntryRecord,
	image?: Parameters<typeof toolActivity>[5],
): SessionEntryDto {
	const focus = sanitizeFocus(entry.focus)
	const resolveDisplay = createDisplayTextResolver(
		project,
		workId,
		CREW_TOOL_DISPLAY_OPTIONS,
	)
	if (focus?.label !== undefined) {
		focus.label = resolveDisplay(focus.label)
	}
	const context = entry.content.context as DraftContent | undefined
	const requested = entry.content.requestedMode
	const base: SessionEntryDto = {
		...(requested === 'auto' ||
		requested === 'steer' ||
		requested === 'follow_up'
			? { requestedMode: requested }
			: {}),
		// 旧记录的回复会带上通读过的整章，只留前几条。
		...(context?.citations
			? {
					citations:
						entry.actor === 'user'
							? context.citations
							: context.citations.slice(0, 6),
				}
			: {}),
		...(context?.page ? { page: context.page } : {}),
		...(context?.authority ? { authority: context.authority } : {}),
		...(entry.decisionRef ? { decisionRef: entry.decisionRef } : {}),
		...(entry.replyToEntryId ? { replyToEntryId: entry.replyToEntryId } : {}),
		origin: entry.origin,
		executorRole: entry.executorRole,
		taskId: entry.taskId,
		executionId: entry.executionId,
		effectiveAt: entry.effectiveAt,
		entryId: entry.entryId,
		sessionId: entry.sessionId,
		seq: entry.seq,
		kind: entry.kind,
		actor: entry.actor,
		focus,
		createdAt: entry.createdAt,
	}

	if (entry.kind === 'card' && isPlainRecord(entry.content.card)) {
		return {
			...base,
			card: resolveCardDisplayText(
				stripRawErrorFromCard(entry.content.card as unknown as UiCard, {
					project,
					workId,
					sessionId: entry.sessionId,
					executionId: entry.executionId,
					taskId: entry.taskId,
				}),
				resolveDisplay,
			),
		}
	}

	if (entry.kind === 'compaction') {
		return {
			...base,
			compactionSummary: resolveDisplay(
				typeof entry.content.summary === 'string' ? entry.content.summary : '',
			),
			...(typeof entry.content.droppedCount === 'number'
				? { droppedCount: entry.content.droppedCount }
				: {}),
		}
	}

	if (entry.kind === 'sync') {
		const link = entry.content.handoff
		if (handoff.check(link)) {
			base.handoff = { ...link, summary: resolveDisplay(link.summary) }
		}
		const syncKind =
			typeof entry.content.kind === 'string' ? entry.content.kind : 'sync'
		const syncTitle =
			typeof entry.content.title === 'string'
				? resolveDisplay(entry.content.title)
				: syncKind === 'review_return_to_writer' &&
						typeof entry.content.chapterTitle === 'string'
					? `审稿退回编剧 · ${resolveDisplay(entry.content.chapterTitle)}`
					: undefined
		const syncSummary =
			syncKind === 'review_return_to_writer' &&
			typeof entry.content.instructions === 'string'
				? entry.content.instructions
				: typeof entry.content.summary === 'string'
					? entry.content.summary
					: typeof entry.content.reason === 'string'
						? entry.content.reason
						: typeof entry.content.message === 'string'
							? entry.content.message
							: '同步更新'
		if (syncKind === 'image_instruction' && entry.actor === 'user') {
			const text = resolveDisplay(syncSummary)
			return {
				...base,
				syncKind,
				messageRole: 'user',
				text,
				syncSummary: text,
			}
		}
		return {
			...base,
			syncKind,
			...(syncTitle ? { syncTitle } : {}),
			syncSummary: resolveDisplay(syncSummary),
		}
	}

	if (
		(entry.kind === 'message' || entry.kind === 'tool') &&
		isPlainRecord(entry.content.message)
	) {
		const message = entry.content.message
		if (entry.kind === 'tool' || message.role === 'toolResult') {
			const isError = message.isError === true
			const activity =
				!isError &&
				typeof message.toolName === 'string' &&
				isPlainRecord(message.details)
					? toolActivity(
							project,
							workId,
							message.toolName,
							message.details,
							resolveDisplay,
							image,
						)
					: undefined
			return { ...base, messageRole: 'toolResult', isError, activity }
		}
		if (entry.content.silent === true) return { ...base, messageRole: 'user' }
		const dto: SessionEntryDto = {
			...base,
			...extractTextFromPiMessage(workId, message),
		}
		const displaySummary =
			typeof entry.content.displaySummary === 'string'
				? resolveDisplay(entry.content.displaySummary.trim())
				: ''
		if (displaySummary.length > 0) {
			// 派发条目只把创作者摘要下发给界面，模型指令原文留在持久层。
			dto.displaySummary = displaySummary
			dto.text = displaySummary
		} else if (dto.text !== undefined) {
			if (message.role === 'assistant' && looksLikeScriptText(dto.text)) {
				dto.scriptDraft = dto.text
				dto.text = '剧本草稿已提交，等待校验与落盘。'
			} else dto.text = resolveDisplay(dto.text)
		}
		if (message.role === 'assistant' && message.stopReason === 'error')
			dto.isError = true
		const summary = thinkingSummary(message, resolveDisplay)
		if (summary) dto.thinkingSummary = summary
		const thinkingDurationMs = entry.content.thinkingDurationMs
		if (typeof thinkingDurationMs === 'number' && thinkingDurationMs > 0) {
			dto.thinkingDurationMs = thinkingDurationMs
		}
		return dto
	}

	return base
}

export async function toSessionPageEntryDto(
	project: DomainProject,
	workId: string,
	entry: SessionEntryRecord,
	image: Parameters<typeof toolActivity>[5],
): Promise<SessionEntryDto> {
	const dto = toSessionEntryDto(project, workId, entry, image)
	const message = entry.content.message
	if (dto.scriptDraft === undefined || !isPlainRecord(message)) return dto
	const parts = messageTextParts(message.content)
	// 预览负责识别剧本；仅在会话当前页读取其完整正文。
	dto.scriptDraft = (
		await Promise.all(
			parts.map(async ({ text, attachmentPath }) =>
				attachmentPath
					? (await readAttachment(project, attachmentPath)).toString('utf8')
					: text,
			),
		)
	).join('\n')
	return dto
}

export function toProposalDto(
	project: DomainProject,
	proposal: ProposalRecord,
): ProposalDto {
	const resolveDisplay = createDisplayTextResolver(
		project,
		proposal.workId,
		CREW_TOOL_DISPLAY_OPTIONS,
	)
	const rawTitle =
		typeof proposal.summary.title === 'string'
			? proposal.summary.title.trim()
			: ''
	const title =
		rawTitle.length > 0
			? resolveDisplay(rawTitle)
			: actionKindDisplayLabel(proposal.actionKind)
	const rawSummary =
		typeof proposal.summary.summary === 'string'
			? proposal.summary.summary.trim()
			: ''
	const summary = rawSummary.length > 0 ? resolveDisplay(rawSummary) : title
	const fields = Array.isArray(proposal.summary.fields)
		? proposal.summary.fields
				.filter(
					(f): f is { label: string; value: string } =>
						isPlainRecord(f) &&
						typeof f.label === 'string' &&
						typeof f.value === 'string',
				)
				// 建议卡里的正文就是采纳时写入的内容，不把词语替换成工具或章节名称。
				.map((f) =>
					proposal.actionKind === 'rules.write'
						? f
						: { ...f, value: resolveDisplay(f.value) },
				)
		: undefined
	const payload = isPlainRecord(proposal.summary.payload)
		? proposal.summary.payload
		: undefined
	const batchId =
		payload && typeof payload.batchId === 'string' && payload.batchId
			? payload.batchId
			: proposal.actionKind === 'downstream_chapter_rework'
				? proposal.proposalId
				: undefined
	return {
		proposalId: proposal.proposalId,
		workId: proposal.workId,
		sessionId: proposal.sessionId,
		entryId: proposal.entryId,
		actionKind: proposal.actionKind,
		status: proposal.status,
		targetKind: proposal.targetKind,
		targetId: proposal.targetId,
		targetRevision: proposal.targetRevision,
		...(batchId ? { batchId } : {}),
		title,
		summary,
		...(fields && fields.length > 0 ? { fields } : {}),
		createdAt: proposal.createdAt,
		resolvedAt: proposal.resolvedAt,
	}
}

export function toRoleRuleDto(rule: RoleRuleRecord): RoleRuleDto {
	return {
		ruleId: rule.ruleId,
		workId: rule.workId,
		role: rule.role,
		scopeChapterId: rule.scopeChapterId,
		text: rule.text,
		enabled: rule.enabled,
		sourceSessionId: rule.sourceSessionId,
		...(rule.firstChapterEdit && { firstChapterEdit: rule.firstChapterEdit }),
		createdAt: rule.createdAt,
	}
}

export function toSessionSummaryDto(
	project: DomainProject,
	session: SessionRecord,
	pendingBySession?: Map<string, number>,
): SessionSummaryDto {
	const pendingCount =
		pendingBySession?.get(session.sessionId) ??
		Number(
			project.database
				.prepare(
					"SELECT count(*) n FROM proposal WHERE session_id=? AND status='pending'",
				)
				.get(session.sessionId)?.n,
		)
	const entry = project.store.sessions.preview(session.sessionId)
	const resolveDisplay = createDisplayTextResolver(
		project,
		session.workId,
		CREW_TOOL_DISPLAY_OPTIONS,
	)
	const dto = entry
		? toSessionEntryDto(project, session.workId, entry)
		: undefined
	const candidate =
		dto?.text ??
		dto?.card?.summary ??
		dto?.syncSummary ??
		dto?.compactionSummary
	const lastTextPreview =
		candidate && resolveDisplay(candidate.trim()).slice(0, 140)
	return {
		...sessionActivity(project, session, resolveDisplay),
		...(lastTextPreview ? { lastTextPreview } : {}),
		pendingConfirmCount: pendingCount,
	}
}

export function toCrewQueueSnapshotDto(
	snapshot: ProductionQueueSnapshot,
): CrewQueueSnapshotDto {
	return {
		slotState: snapshot.slotState,
		activeWorkId: snapshot.activeWorkId,
		entries: snapshot.entries,
	}
}

import { describeStep, hasValidInput, latestCheck } from '../../domain/settings'
export function toWorkflowPlanDto(
	project: DomainProject,
	workId: string,
	volumeId: string,
	plan: EffectiveWorkflowPlan,
	chapterId?: string,
) {
	return {
		workId,
		volumeId,
		...(chapterId ? { chapterId } : {}),
		preset: plan.preset,
		planRevision: plan.planRevision,
		sourceRevisions: plan.sourceRevisions,
		manualChecks: manualChecks(plan),
		batchingMode: plan.batchingMode,
		steps: plan.steps.map((step, order) => ({
			...describeStep(
				step,
				order,
				plan.steps,
				chapterId ? hasValidInput(project, workId, chapterId, step) : false,
			),
			...(chapterId && step.options?.kind === 'custom_check'
				? { check: latestCheck(project, workId, chapterId, step) }
				: {}),
			stepId: step.stepId,
			role: step.role,
			enabled: step.enabled,
			gate: step.gate,
			maxRetries: step.maxRetries,
			maxReviewRounds: step.maxReviewRounds,
			batchingMode: step.batchingMode,
			sourceScope: step.sourceScope,
			pauseAfter: step.pauseAfter,
			...(typeof step.options?.pauseNote === 'string'
				? { pauseNote: step.options.pauseNote }
				: {}),
		})),
		clearedGates: [...listClearedGates(project, workId)],
	}
}

export const ANCHOR_KIND_LABELS: Record<AnchorKind, string> = {
	work: '作品',
	import: '原文导入',
	volume: '分卷',
	bible: '设定集',
	chapter: '章节',
	style: '画风',
	character: '角色',
	location: '场景',
	cg: '插画',
	rule_topic: '规则主题',
}

export function collectChapterRelatedAssetIds(
	project: DomainProject,
	workId: string,
	chapterId: string,
): string[] {
	const ids = new Set<string>()
	for (const id of chapterAssetIds(project, workId, chapterId)) {
		const asset = project.store.getAsset(workId, id)
		if (!asset) continue
		ids.add(asset.assetId)
		if (
			asset.kind === 'character' ||
			asset.kind === 'expression' ||
			asset.kind === 'location' ||
			asset.kind === 'variant'
		) {
			ids.add(resolveAssetAnchor(workId, asset).anchorId)
		}
	}
	return Array.from(ids)
}

export async function toBibleAssetDto(
	ctx: CrewHandlerContext,
	project: DomainProject,
	asset: AssetRecord,
	provenance?: 'series' | 'volume' | 'work',
) {
	const cachePath = await ctx.copyProjectImageToCache(project, asset.filePath)
	const name = asset.metadata?.name
	return {
		...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
		assetId: asset.assetId,
		workId: asset.workId,
		kind: asset.kind,
		scopeLevel: asset.scopeLevel,
		scopeId: asset.scopeId,
		baseAssetId: asset.baseAssetId,
		filePath: asset.filePath,
		...(cachePath ? { cachePath } : {}),
		status: asset.status,
		currentContent: asset.currentContent,
		revision: asset.revision,
		...(provenance ? { provenance } : {}),
		...(asset.depicts !== undefined ? { depicts: asset.depicts } : {}),
		updatedAt: asset.updatedAt,
	}
}
