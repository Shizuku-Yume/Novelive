import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { arr, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import {
	defineCrewTool,
	persistUiCard,
	sanitizeCardText,
	type UiCard,
	type UiCardField,
} from '../../agent-runtime'
import type { SourceCitation } from '../../contract/source'
import {
	chapterDisplayLabel,
	createDisplayTextResolver,
} from '../../domain/assets'
import {
	type CrewRole,
	type DomainProject,
	DomainProjectError,
} from '../../domain/project'
import { readSceneScript } from '../../domain/script'
import { hasSource, paragraphCitation } from '../../domain/source'

export interface ReviewToolsContext {
	project: DomainProject
	workId: string
	volumeId: string
	sessionId: string
	role: CrewRole
}

export type ReviewIssueCategory =
	| 'fidelity'
	| 'continuity'
	| 'character_voice'
	| 'terminology'
	| 'pacing'
	| 'formatting'

export type ReviewIssueSeverity = 'critical' | 'major' | 'minor'

export interface ReviewIssue {
	citation?: SourceCitation
	category: ReviewIssueCategory
	severity: ReviewIssueSeverity
	sceneId?: string
	lineId?: string
	sourceParagraphId?: string
	description: string
	suggestion: string
	/** 创作者可见的位置标签（执行时预计算，绝不回退内部编号）。 */
	location?: string
}

export interface ReviewVerdictRecord {
	chapterId: string
	chapterTitle: string
	chapterRevision: number
	verdict: 'pass' | 'revise'
	fidelityScore?: number
	continuityScore?: number
	summary: string
	issues: ReviewIssue[]
	submittedAt: number
}

export interface ReviewRequiredFix {
	sceneId?: string
	lineId?: string
	sourceParagraphId?: string
	issue: string
	guidance: string
	/** 创作者可见的位置标签（执行时预计算，绝不回退内部编号）。 */
	location?: string
}

export interface ReviewSubmitDetails {
	ok: boolean
	chapterId: string
	record?: ReviewVerdictRecord
	persistedEntryId?: string
	persistedEntrySeq?: number
	errorMessage?: string
}

export interface ReviewReturnToWriterDetails {
	ok: boolean
	chapterId: string
	chapterTitle?: string
	chapterRevision?: number
	summary?: string
	requiredFixes?: ReviewRequiredFix[]
	syncEntryIds?: string[]
	errorMessage?: string
}

const CATEGORY_LABELS: Record<ReviewIssueCategory, string> = {
	fidelity: '忠实度',
	continuity: '连贯性',
	character_voice: '角色口吻',
	terminology: '术语译名',
	pacing: '节奏把控',
	formatting: '剧本格式',
}

const SEVERITY_LABELS: Record<ReviewIssueSeverity, string> = {
	critical: '严重',
	major: '主要',
	minor: '轻微',
}

const CJK_CHAR_RE = /[㐀-䶿一-鿿豈-﫿]/u

function translateReviewError(error: unknown, fallback: string): string {
	if (error instanceof DomainProjectError) {
		switch (error.code) {
			case 'not_found':
				return '找不到指定的章节或会话记录，请确认后重试。'
			case 'invalid_document':
				return '审校内容格式不符合规范，请核对后重试。'
			default:
				return fallback
		}
	}
	if (error instanceof Error) {
		const msg = error.message.trim()
		if (
			msg.length > 0 &&
			CJK_CHAR_RE.test(msg) &&
			!/\b(?:ENOENT|EACCES|EPERM|E_[A-Z0-9_]+)\b/.test(msg) &&
			!/^\s+at\s+\S+/m.test(msg) &&
			!msg.startsWith('{')
		) {
			return msg
		}
	}
	return fallback
}

function errorResult<TDetails extends { ok: false; errorMessage?: string }>(
	message: string,
	details: TDetails,
): AgentToolResult<TDetails> {
	return {
		isError: true,
		content: [{ type: 'text', text: message }],
		details,
	}
}

function errorCard(title: string, summary: string): UiCard {
	return {
		kind: 'review',
		status: 'error',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
	}
}

const SCRIPT_LINE_ID_RE = /\s+#([0-9a-f]{4})$/u

/** 渲染预计算的位置标签；缺失时一律省略，绝不回退到内部编号。 */
function formatLocationTag(item: { location?: string }): string {
	return item.location ? `[${item.location}] ` : ''
}

function sourceParagraphLabel(
	chapterDoc: { paragraphIds?: string[] } | undefined,
	paragraphId: string,
): string {
	const direct = /^p(\d+)$/u.exec(paragraphId.trim())
	if (direct) {
		return `原文第 ${Number(direct[1])} 段`
	}
	const index = chapterDoc?.paragraphIds?.indexOf(paragraphId) ?? -1
	return index >= 0 ? `原文第 ${index + 1} 段` : '原文对应段落'
}

async function locateScriptLineIndex(
	ctx: ReviewToolsContext,
	ref: { volumeId: string; workId: string; chapterId: string },
	sceneId: string,
	lineId: string,
): Promise<number> {
	const normalized = lineId.trim().replace(/^#/, '').toLowerCase()
	try {
		const scene = await readSceneScript(ctx.project, ref, sceneId)
		return scene.source
			.replace(/\r\n/g, '\n')
			.split('\n')
			.findIndex((line) => SCRIPT_LINE_ID_RE.exec(line)?.[1] === normalized)
	} catch {
		return -1
	}
}

interface LocationTagInput {
	sceneId?: string
	lineId?: string
	sourceParagraphId?: string
}

/** 把 issue/fix 上的内部定位编号翻译成创作者可读的位置标签。 */
async function attachLocationTags<T extends LocationTagInput>(
	ctx: ReviewToolsContext,
	chapter: { chapterId: string; volumeId: string },
	items: readonly T[],
): Promise<(T & { location?: string })[]> {
	const needsLocation = items.some(
		(item) => item.sceneId ?? item.lineId ?? item.sourceParagraphId,
	)
	if (!needsLocation) {
		return items.map((item) => ({ ...item }))
	}
	const ref = {
		volumeId: chapter.volumeId,
		workId: ctx.workId,
		chapterId: chapter.chapterId,
	}
	const chapterDoc = await ctx.project
		.readOptional(projectFiles.chapter(ref))
		.catch(() => undefined)
	const resolve = async (
		item: LocationTagInput,
	): Promise<string | undefined> => {
		const parts: string[] = []
		if (item.sceneId) {
			const sceneIndex = chapterDoc?.sceneIds?.indexOf(item.sceneId) ?? -1
			parts.push(sceneIndex >= 0 ? `场景 ${sceneIndex + 1}` : '对应场景')
			if (item.lineId) {
				const lineIndex = await locateScriptLineIndex(
					ctx,
					ref,
					item.sceneId,
					item.lineId,
				)
				parts.push(lineIndex >= 0 ? `第 ${lineIndex + 1} 行` : '对应台词')
			}
		} else if (item.lineId) {
			parts.push('对应台词')
		}
		if (item.sourceParagraphId) {
			parts.push(sourceParagraphLabel(chapterDoc, item.sourceParagraphId))
		}
		return parts.length > 0 ? parts.join(' / ') : undefined
	}
	const resolved = await Promise.all(items.map((item) => resolve(item)))
	return items.map((item, index) => ({
		...item,
		...(item.sourceParagraphId && hasSource(ctx.project.database, ctx.workId)
			? {
					citation: paragraphCitation(
						ctx.project.database,
						ctx.workId,
						chapter.chapterId,
						item.sourceParagraphId,
					),
				}
			: {}),
		...(resolved[index] !== undefined ? { location: resolved[index] } : {}),
	}))
}

function buildReviewSubmitCard(record: ReviewVerdictRecord): UiCard {
	const criticalCount = record.issues.filter(
		(i) => i.severity === 'critical',
	).length
	const majorCount = record.issues.filter((i) => i.severity === 'major').length
	const minorCount = record.issues.filter((i) => i.severity === 'minor').length

	const badges: string[] = [record.verdict === 'pass' ? '审校通过' : '建议修改']
	if (criticalCount > 0) badges.push(`严重 ${criticalCount} 项`)
	if (majorCount > 0) badges.push(`主要 ${majorCount} 项`)
	if (minorCount > 0) badges.push(`轻微 ${minorCount} 项`)

	const issueSummary =
		record.issues.length === 0
			? record.verdict === 'pass'
				? '未发现问题'
				: ''
			: `共 ${record.issues.length} 项（严重 ${criticalCount} / 主要 ${majorCount} / 轻微 ${minorCount}）`
	// 结论已由标题展示，只去掉通过评语末尾独立的审批用语，保留正文和引文。
	const comment = sanitizeCardText(record.summary)
	const feedback =
		record.verdict === 'pass'
			? comment.replace(
					/(?:^|[，,；;。])\s*(?:准予|同意|建议)放行[。！!]?$/u,
					'',
				)
			: comment
	const fields: UiCardField[] = []
	if (record.verdict === 'pass' && record.fidelityScore !== undefined) {
		fields.push({
			label: '忠实度评分',
			value: `${Math.round(record.fidelityScore)} / 100`,
		})
	}
	if (record.verdict === 'pass' && record.continuityScore !== undefined) {
		fields.push({
			label: '连贯性评分',
			value: `${Math.round(record.continuityScore)} / 100`,
		})
	}
	for (const [idx, issue] of record.issues.entries()) {
		const loc = issue.location ? `${issue.location} · ` : ''
		fields.push({
			...(issue.citation ? { citation: issue.citation } : {}),
			label: `问题 ${idx + 1}（${CATEGORY_LABELS[issue.category]} · ${SEVERITY_LABELS[issue.severity]}）`,
			value: sanitizeCardText(
				`${loc}${issue.description}；建议：${issue.suggestion}`,
			),
		})
	}

	return {
		kind: 'review',
		status: record.verdict === 'pass' ? 'success' : 'warning',
		title: sanitizeCardText(
			`${record.chapterTitle}审校${record.verdict === 'pass' ? '通过' : '需修改'}`,
		),
		summary:
			issueSummary && feedback
				? `${issueSummary}。审稿评语：${feedback}`
				: feedback || issueSummary,
		fields,
		badges,
	}
}

export function createReviewTools(ctx: ReviewToolsContext) {
	const resolveDisplayText = createDisplayTextResolver(ctx.project, ctx.workId)
	const issueSchema = obj({
		category: oneOf([
			'fidelity',
			'continuity',
			'character_voice',
			'terminology',
			'pacing',
			'formatting',
		]),
		severity: oneOf(['critical', 'major', 'minor']),
		sceneId: opt(str({ minLength: 1 })),
		lineId: opt(str({ minLength: 1 })),
		sourceParagraphId: opt(str({ minLength: 1 })),
		description: str({ minLength: 1 }),
		suggestion: str({ minLength: 1 }),
	})

	const reviewSubmitParams = obj({
		chapterId: str({ minLength: 1 }),
		verdict: oneOf(['pass', 'revise']),
		fidelityScore: opt(num({ minimum: 0, maximum: 100 })),
		continuityScore: opt(num({ minimum: 0, maximum: 100 })),
		summary: str({ minLength: 1 }),
		issues: arr(issueSchema),
	})

	const reviewSubmitTool = defineCrewTool<
		typeof reviewSubmitParams,
		ReviewSubmitDetails
	>({
		name: 'review_submit',
		label: '提交章节审校结论',
		description:
			'提交对指定章节的忠实度与连贯性结构化审校结果并生成审校卡片（仅审校 reviewer 可用，绝不修改剧本文件或章节版本号）。',
		parameters: reviewSubmitParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			if (ctx.role !== 'reviewer') {
				const msg =
					'仅审校（reviewer）可执行审校结论提交操作，当前角色无权执行。'
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: msg,
				})
			}

			try {
				const chapter = ctx.project.store.getChapter(
					ctx.workId,
					params.chapterId,
				)
				if (!chapter) {
					const msg = `找不到章节「${params.chapterId}」，无法提交审校结果。`
					return errorResult(msg, {
						ok: false,
						chapterId: params.chapterId,
						errorMessage: '找不到指定章节，无法提交审校结果。',
					})
				}

				const issues = await attachLocationTags(ctx, chapter, params.issues)

				const record: ReviewVerdictRecord = {
					chapterId: chapter.chapterId,
					chapterTitle: chapter.title,
					chapterRevision: chapter.revision,
					verdict: params.verdict,
					...(params.fidelityScore !== undefined
						? { fidelityScore: params.fidelityScore }
						: {}),
					...(params.continuityScore !== undefined
						? { continuityScore: params.continuityScore }
						: {}),
					summary: params.summary,
					issues,
					submittedAt: Date.now(),
				}

				const card = buildReviewSubmitCard(record)
				let persistedEntry: Pick<
					ReviewSubmitDetails,
					'persistedEntryId' | 'persistedEntrySeq'
				> = {}
				if (ctx.project.store.getSession(ctx.sessionId)) {
					signal?.throwIfAborted()
					const entry = persistUiCard(ctx.project, ctx.sessionId, card, {
						actor: 'reviewer',
						focus: { kind: 'chapter', id: chapter.chapterId },
					})
					persistedEntry = {
						persistedEntryId: entry.entryId,
						persistedEntrySeq: entry.seq,
					}
				}

				const issueSummary =
					params.issues.length === 0
						? '未发现问题'
						: `共记录 ${params.issues.length} 项问题`
				const text = [
					`已提交章节「${chapter.title}」（${chapter.chapterId}，v${chapter.revision}）审校结论：${params.verdict === 'pass' ? '通过' : '需修改'}（${issueSummary}）。`,
					`总评：${params.summary}`,
					...issues.map(
						(item, idx) =>
							`${idx + 1}. [${CATEGORY_LABELS[item.category]}/${SEVERITY_LABELS[item.severity]}] ${formatLocationTag(item)}${item.description} -> 建议：${item.suggestion}`,
					),
				].join('\n')

				return {
					content: [{ type: 'text', text }],
					details: {
						ok: true,
						chapterId: chapter.chapterId,
						record,
						...persistedEntry,
					},
				}
			} catch (error) {
				const msg = translateReviewError(
					error,
					'提交本章审校结论失败，请重试。',
				)
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: resolveDisplayText(msg),
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'review',
					status: 'running',
					title: '提交章节审校结论',
					summary: sanitizeCardText(
						`正在整理${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}的审校结论…`,
					),
				}
			}
			const details = result?.details
			if (
				context.status === 'error' ||
				result?.isError ||
				!details?.ok ||
				!details.record
			) {
				return errorCard(
					'提交审校结论失败',
					details?.errorMessage ??
						`无法提交${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}的审校结论。`,
				)
			}
			return buildReviewSubmitCard(details.record)
		},
	})

	const requiredFixSchema = obj({
		sceneId: opt(str({ minLength: 1 })),
		lineId: opt(str({ minLength: 1 })),
		sourceParagraphId: opt(str({ minLength: 1 })),
		issue: str({ minLength: 1 }),
		guidance: str({ minLength: 1 }),
	})

	const reviewReturnParams = obj({
		chapterId: str({ minLength: 1 }),
		summary: str({ minLength: 1 }),
		requiredFixes: arr(requiredFixSchema, { minItems: 1 }),
		chapterRevision: opt(int({ minimum: 0 })),
	})

	const reviewReturnToWriterTool = defineCrewTool<
		typeof reviewReturnParams,
		ReviewReturnToWriterDetails
	>({
		name: 'review_return_to_writer',
		label: '退回编剧修改',
		description:
			'向本章编剧会话与制片人发送结构化退回修改工单与同步通知（仅审校 reviewer 可用，至少包含 1 条具体修改意见，绝不直接修改剧本）。',
		parameters: reviewReturnParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			if (ctx.role !== 'reviewer') {
				const msg =
					'仅审校（reviewer）可执行退回编剧修改操作，当前角色无权执行。'
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: msg,
				})
			}

			if (params.requiredFixes.length === 0) {
				const msg = '退回修改至少需要提供 1 条具体的修改意见。'
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: msg,
				})
			}

			try {
				const chapter = ctx.project.store.getChapter(
					ctx.workId,
					params.chapterId,
				)
				if (!chapter) {
					const msg = `找不到章节「${params.chapterId}」，无法发送退回修改通知。`
					return errorResult(msg, {
						ok: false,
						chapterId: params.chapterId,
						errorMessage: '找不到指定章节，无法退回修改。',
					})
				}

				const targetRevision = params.chapterRevision ?? chapter.revision
				const cleanSummary = sanitizeCardText(params.summary)
				const cleanFixes = await attachLocationTags(
					ctx,
					chapter,
					params.requiredFixes.map((fix) => ({
						...fix,
						issue: sanitizeCardText(fix.issue),
						guidance: sanitizeCardText(fix.guidance),
					})),
				)
				const syncFixes = cleanFixes.map((fix) => ({
					issue: fix.issue,
					guidance: fix.guidance,
					...(fix.location ? { location: fix.location } : {}),
				}))

				const instructionsText = [
					`「${chapter.title}」需要修改：${cleanSummary}`,
					...cleanFixes.map(
						(fix, idx) =>
							`${idx + 1}. ${formatLocationTag(fix)}问题：${fix.issue}；修改要求：${fix.guidance}`,
					),
				].join('\n')

				signal?.throwIfAborted()
				const syncEntries = ctx.project.store.emitSyncEntry({
					sourceSessionId: ctx.sessionId,
					workId: ctx.workId,
					targetRole: 'writer',
					anchorKind: 'chapter',
					anchorId: chapter.chapterId,
					actor: 'reviewer',
					summary: {
						kind: 'review_return_to_writer',
						chapterTitle: chapter.title,
						chapterRevision: targetRevision,
						summary: cleanSummary,
						instructions: instructionsText,
						requiredFixes: syncFixes,
					},
					focus: { kind: 'chapter', id: chapter.chapterId },
					alsoNotifyProducer: true,
				})

				return {
					content: [{ type: 'text', text: instructionsText }],
					details: {
						ok: true,
						chapterId: chapter.chapterId,
						chapterTitle: chapter.title,
						chapterRevision: targetRevision,
						summary: cleanSummary,
						requiredFixes: cleanFixes,
						syncEntryIds: syncEntries.map((entry) => entry.entryId),
					},
				}
			} catch (error) {
				const msg = translateReviewError(error, '退回编剧修改失败，请重试。')
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: resolveDisplayText(msg),
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'review',
					status: 'running',
					title: '退回编剧修改',
					summary: sanitizeCardText(
						`正在将${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}退回编剧修改…`,
					),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'退回编剧修改失败',
					details?.errorMessage ??
						`无法将${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}退回编剧修改。`,
				)
			}

			const fixes = details.requiredFixes ?? []
			const fields: UiCardField[] = []
			for (const [idx, fix] of fixes.entries()) {
				fields.push({
					label: `修改要求 ${idx + 1}`,
					value: sanitizeCardText(
						`${fix.location ? `${fix.location} · ` : ''}${fix.issue}；要求：${fix.guidance}`,
					),
				})
			}

			return {
				kind: 'review',
				status: 'warning',
				title: sanitizeCardText(
					`${details.chapterTitle ?? '本章'}已退回编剧修改`,
				),
				summary: sanitizeCardText(details.summary ?? args.summary),
				fields,
				badges: ['退回修改', `共 ${fixes.length} 项修改意见`],
			}
		},
	})

	return [reviewSubmitTool, reviewReturnToWriterTool]
}
