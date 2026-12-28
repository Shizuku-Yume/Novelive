import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { entityId, lineId, projectFiles, sceneId } from '@novelive/format/model'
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
import { resolveInheritedBible } from '../../domain/bible'
import {
	type CrewRole,
	type DomainProject,
	DomainProjectError,
} from '../../domain/project'
import {
	type Narration,
	type VisibleChange,
	visibleLineKeys,
} from '../../domain/screening'
import { readSceneScript } from '../../domain/script'
import { hasSource, paragraphCitation } from '../../domain/source'
import {
	checkLineFixes,
	type EditSceneOperation,
	lineEditFields,
	type SceneLineFix,
	writableLineFixes,
} from './script-edit'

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
	/** 逐句改法：程序直接写入剧本，不再退给编剧。 */
	fix?: Omit<EditSceneOperation, 'lineId'>
	/** 创作者可见的位置标签（执行时预计算，绝不回退内部编号）。 */
	location?: string
}

/** 审稿结论里可以直接写入的逐句改法。 */
export function reviewLineFixes(issues: readonly ReviewIssue[]) {
	return issues.flatMap(({ sceneId, lineId, fix }): SceneLineFix[] =>
		fix && sceneId && lineId ? [{ ...fix, sceneId, lineId }] : [],
	)
}

export interface ReviewVerdictRecord {
	chapterId: string
	chapterTitle: string
	chapterRevision: number
	verdict: 'pass' | 'revise'
	summary: string
	issues: ReviewIssue[]
	visibleChanges?: (VisibleChange & { lineKey: string })[]
	narration?: (Narration & { lineKey: string })[]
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
	// 段号写错不影响意见本身：认得出就纠正，认不出就去掉出处。
	items = items.map((item) => ({
		...item,
		sourceParagraphId: item.sourceParagraphId
			?.match(/p\d+/gu)
			?.find((id) => chapterDoc?.paragraphIds.includes(id)),
	}))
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
	for (const [idx, issue] of record.issues.entries()) {
		const loc = issue.location ? `${issue.location} · ` : ''
		fields.push({
			...(issue.citation ? { citation: issue.citation } : {}),
			label: `问题 ${idx + 1}（${CATEGORY_LABELS[issue.category]} · ${SEVERITY_LABELS[issue.severity]}）`,
			value: sanitizeCardText(
				`${loc}${issue.description}；${issue.fix ? '已附改法' : '建议'}：${issue.suggestion}`,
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
		fix: opt(obj(lineEditFields)),
	})

	const reviewSubmitParams = obj({
		chapterId: str({ minLength: 1 }),
		verdict: oneOf(['pass', 'revise']),
		summary: str({ minLength: 1 }),
		issues: arr(issueSchema),
		narration: opt(
			arr(
				obj({
					sceneId,
					lineId,
					subjects: arr(entityId, {
						minItems: 1,
						uniqueItems: true,
						description: '本句旁白正在介绍、描写的角色编号，不是所有提到的人。',
					}),
					unseen: opt(
						arr(entityId, {
							uniqueItems: true,
							description:
								'上述对象中依原文此刻不能入画的人，不因尚未登场就一律填入。',
						}),
					),
				}),
			),
		),
		visibleChanges: opt(
			arr(
				obj({
					sceneId,
					lineId,
					change: str({
						minLength: 1,
						description:
							'本句明确发生的可见变化，保留画外或暂不揭示身份的语境。',
					}),
					entrants: opt(arr(entityId, { uniqueItems: true })),
				}),
			),
		),
	})

	const reviewSubmitTool = defineCrewTool<
		typeof reviewSubmitParams,
		ReviewSubmitDetails
	>({
		name: 'review_submit',
		label: '提交章节审校结论',
		description:
			'提交本章审稿结论。能改到句子的问题都附 fix（同时填 sceneId、lineId）：newLine 写改后的整行（含说话人，不写行尾编号），insertAfter 是要插在本句后的整行，remove 删除本句；程序会直接写入剧本。只有需要重新编写的问题才不附 fix，留给编剧。同一句只能出现在一条 fix 里。',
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

				const ref = {
					workId: ctx.workId,
					volumeId: chapter.volumeId,
					chapterId: chapter.chapterId,
				}
				const lineFixes = reviewLineFixes(params.issues)
				const unlocated = params.issues.findIndex(
					(issue) => issue.fix && !(issue.sceneId && issue.lineId),
				)
				const { errors: fixErrors, scenes } = await checkLineFixes(
					ctx.project,
					ref,
					lineFixes,
				)
				// 只绑定审稿实际看到的原句，不能把旧事实套在随后写入的改法上。
				const visibleChanges: ReviewVerdictRecord['visibleChanges'] = []
				for (const [id, facts] of Map.groupBy(
					params.visibleChanges ?? [],
					(fact) => fact.sceneId,
				)) {
					const scene = scenes.find((item) => item.sceneId === id)
					const keys = scene && visibleLineKeys(scene.parsed)
					const seen = new Set<string>()
					for (const fact of facts) {
						const lineKey = keys?.[fact.lineId]
						const change = fact.change.trim()
						if (!lineKey || !change || seen.has(fact.lineId)) {
							const message = `visibleChanges 中 ${id}/${fact.lineId} 无效。请核对本章场号和正文行号，同句合为一条非空变化，重新提交完整结论。`
							return errorResult(message, {
								ok: false,
								chapterId: params.chapterId,
								errorMessage: '请核对画面变化对应的原句。',
							})
						}
						seen.add(fact.lineId)
						visibleChanges.push({ ...fact, change, lineKey })
					}
				}
				const narration: ReviewVerdictRecord['narration'] = []
				if (params.narration?.length) {
					const bible = await resolveInheritedBible(ctx.project, {
						level: 'work',
						volumeId: ref.volumeId,
						workId: ref.workId,
					})
					const actors = new Set(bible.character.map((c) => c.id))
					for (const { parsed } of scenes)
						for (const scene of parsed)
							for (const line of scene.lines)
								if (line.type === 'text' && line.speaker)
									actors.add(line.speaker)
					for (const { entrants } of visibleChanges)
						for (const id of entrants ?? []) actors.add(id)
					for (const [id, facts] of Map.groupBy(
						params.narration,
						(fact) => fact.sceneId,
					)) {
						const scene = scenes.find((item) => item.sceneId === id)
						const keys = scene && visibleLineKeys(scene.parsed)
						const lines = new Set(
							scene?.parsed.flatMap((s) =>
								s.lines.flatMap((l) =>
									l.type === 'text' && l.kind === 'narration' ? [l.id] : [],
								),
							),
						)
						for (const fact of facts) {
							const { lineId, subjects, unseen } = fact
							const lineKey = keys?.[lineId]
							if (
								!lineKey ||
								!lines.delete(lineId) ||
								!subjects.length ||
								!subjects.every((actor) => actors.has(actor)) ||
								unseen?.some((actor) => !subjects.includes(actor))
							) {
								const message = `narration 中 ${id}/${lineId} 无效。每句旁白只交一项，subjects 填设定、剧本或明确登场的角色编号，unseen 只能从其中选。请重新提交完整结论。`
								return errorResult(message, {
									ok: false,
									chapterId: params.chapterId,
									errorMessage: message,
								})
							}
							narration.push({ ...fact, lineKey })
						}
					}
				}
				if (unlocated >= 0)
					fixErrors.push(
						`第 ${unlocated + 1} 项附了 fix，但缺少 sceneId 或 lineId。`,
					)
				let reported: ReviewIssue[] = params.issues
				if (fixErrors.length) {
					// 编剧反正要改这一章：写不进去的改法一并交给他，不为几条打回整份结论。
					if (
						params.verdict === 'pass' ||
						params.issues.every((issue) => issue.fix)
					)
						return errorResult(
							`结论未提交，以下改法无法写入，请修正后重新提交：\n${fixErrors.join('\n')}`,
							{
								ok: false,
								chapterId: params.chapterId,
								errorMessage: '部分改法无法写入剧本，正在修正。',
							},
						)
					const writable = new Set(
						(await writableLineFixes(ctx.project, ref, lineFixes)).map((fix) =>
							lineFixes.indexOf(fix),
						),
					)
					let index = 0
					reported = params.issues.map((issue) => {
						const { fix, ...rest } = issue
						if (!fix) return issue
						if (issue.sceneId && issue.lineId && writable.has(index++))
							return issue
						const wording = [
							fix.newLine,
							...(fix.insertBefore ?? []),
							...(fix.insertAfter ?? []),
						]
							.filter(Boolean)
							.join('\n')
						return wording
							? {
									...rest,
									suggestion: `${rest.suggestion}\n参考改法：${wording}`,
								}
							: rest
					})
				}

				const issues = await attachLocationTags(ctx, chapter, reported)

				const record: ReviewVerdictRecord = {
					chapterId: chapter.chapterId,
					chapterTitle: chapter.title,
					chapterRevision: chapter.revision,
					verdict: params.verdict,
					summary: params.summary,
					issues,
					visibleChanges,
					narration,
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
							`${idx + 1}. [${CATEGORY_LABELS[item.category]}/${SEVERITY_LABELS[item.severity]}] ${formatLocationTag(item)}${item.description} -> ${item.fix ? `已核对可写入：${[...(item.fix.insertBefore ?? []), item.fix.remove ? '（删去本句）' : item.fix.newLine, ...(item.fix.insertAfter ?? [])].filter(Boolean).join(' / ')}` : `交编剧改：${item.suggestion}`}`,
					),
					issues.some((item) => item.fix) && '以上改法在本轮结束后写入剧本。',
				]
					.filter(Boolean)
					.join('\n')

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
