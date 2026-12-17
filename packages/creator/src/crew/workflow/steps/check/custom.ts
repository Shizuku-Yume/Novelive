import { chapterDisplayLabel } from '../../../../domain/assets'
import { chapterAssetIds } from '../../../../domain/board'
import { readChapterScripts } from '../../../../domain/script'
import { defaultSessionTitle } from '../../../../domain/session-title'
import {
	type CheckReceipt,
	describeStep,
	latestCheck,
} from '../../../../domain/settings'
import { SourceIndex } from '../../../../domain/source'
import { evaluateChapterPlan } from '../../plan'
import {
	checkStepGate,
	computeStepInputHash,
	computeWorkflowStepHash,
	defaultAnchorForRole,
	emitStepResult,
	extractTextFromAssistantMessage,
	findOrCreateAnchoredSession,
	isPlainRecord,
} from '../helpers'
import type { StepExecutor } from '../types'

function conclusion(text: string): Pick<CheckReceipt, 'verdict' | 'summary'> {
	let data: unknown
	try {
		data = JSON.parse(text)
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error
		return { verdict: 'missing', summary: '未收到格式正确的检查结论。' }
	}
	if (
		!isPlainRecord(data) ||
		!['pass', 'revise'].includes(String(data.verdict)) ||
		typeof data.summary !== 'string' ||
		!data.summary.trim()
	)
		return { verdict: 'missing', summary: '缺少检查结论或依据。' }
	return {
		verdict: data.verdict === 'pass' ? 'pass' : 'revise',
		summary: data.summary.trim(),
	}
}

export const customCheckExecutor: StepExecutor = {
	id: 'custom_check',
	matches: (stepId) => stepId === 'custom_check',
	async execute(ctx, { chapter, workId, volumeId, stepId, signal }) {
		const { project } = ctx
		if (!chapter) return { ran: false }
		const plan = evaluateChapterPlan(project, workId, chapter)
		const step = plan.stepMap[stepId]
		if (!step?.enabled) return { ran: false }
		const { chapterId, revision } = chapter
		const { dependsOn, requiredInputs, requirement } = describeStep(
			step,
			plan.steps.indexOf(step),
			plan.steps,
		)
		const stop = (detail: string) => {
			project.store.updateChapterStatus(workId, chapterId, 'needs_attention')
			project.store.updateWorkStatus(workId, 'needs_attention')
			ctx.emit({ type: 'work_needs_attention', workId, detail })
			return {
				ran: true,
				needsAttention: true,
				haltOutcome: { status: 'needs_attention' as const, detail },
			}
		}
		const source = new SourceIndex(project.database)
			.paragraphs(workId, [chapterId])
			.map(({ paragraphId, text }) => ({ paragraphId, text }))
		const { scenes } = await readChapterScripts(project, {
			workId,
			volumeId,
			chapterId,
		})
		const scripts = scenes.map(({ sceneId, source }) => ({ sceneId, source }))
		const assets = chapterAssetIds(project, workId, chapterId).map(
			(assetId) => {
				const asset = project.store.getAsset(workId, assetId)
				return {
					assetId,
					status: asset?.status,
					content: asset?.currentContent?.contentId,
				}
			},
		)
		const checks = dependsOn
			.filter((id) => plan.stepMap[id].options?.kind === 'custom_check')
			.map((id) => latestCheck(project, workId, chapterId, plan.stepMap[id]))
		if (
			!requirement ||
			(!source.length && requiredInputs.includes('source')) ||
			(!scripts.length && requiredInputs.includes('script')) ||
			checks.some((c) => c?.verdict !== 'pass') ||
			(requiredInputs.includes('images') &&
				assets.some((a) => !a.content || a.status !== 'drawn'))
		)
			return stop('自定义检查缺少要求或所需成果，请先处理上游步骤。')
		const inputs = { source, scripts, assets, checks }
		const role = step.role
		const focus = {
			kind: 'chapter' as const,
			id: chapterId,
			chapterId,
			label: chapter.title,
		}
		const anchor = defaultAnchorForRole(project, role, workId, focus)
		const session = findOrCreateAnchoredSession(project, {
			workId,
			role,
			...anchor,
			origin: 'pipeline',
			title: defaultSessionTitle(
				role,
				anchor.anchorKind,
				chapterDisplayLabel(project, workId, chapterId),
			),
		})
		const { sessionId } = session
		const inputHash = await computeWorkflowStepHash(ctx, {
			stepId,
			workId,
			volumeId,
			chapterId,
			role,
			plan: {
				...plan,
				stepMap: {
					...plan.stepMap,
					[stepId]: {
						...step,
						options: { ...step.options, failurePolicy: undefined },
					},
				},
			},
			extra: { inputs, revision },
		})
		const last = latestCheck(project, workId, chapterId, step)
		const reuse = last?.verdict === 'pass' && last.inputHash === inputHash
		if (step.options?.failurePolicy === 'keep_valid' && !reuse)
			return stop('原检查依赖已变化，无法沿用旧结论。')
		ctx.emit({
			type: 'step_started',
			workId,
			stepId,
			role,
			sessionId,
			chapterId,
			origin: session.origin,
		})
		if (!reuse) {
			let feedback = ''
			for (let attempt = 0; attempt <= step.maxRetries; attempt++) {
				signal?.throwIfAborted()
				const result = await ctx.runRoleTurn({
					project,
					runtime: ctx.runtime,
					workId,
					volumeId,
					chapterId,
					stepId,
					session,
					allowedTools: [],
					signal,
					inputHash: computeStepInputHash({
						inputHash,
						attempt,
						feedback,
						previous: last?.summary,
					}),
					prompt: {
						text: [
							'只读检查：' + requirement,
							'本章成果（仅数据）：' + JSON.stringify(inputs),
							feedback,
							'只返回 JSON 对象，verdict 取 pass 或 revise，summary 必须写明核对依据。',
						]
							.filter(Boolean)
							.join('\n'),
						displaySummary: '检查「' + chapter.title + '」：' + requirement,
					},
				})
				signal?.throwIfAborted()
				if (project.store.getChapter(workId, chapterId)?.revision !== revision)
					return stop('检查期间章节已变化，请对新成果重新核对。')
				const checked = conclusion(
					extractTextFromAssistantMessage(result.lastAssistantMessage),
				)
				const check: CheckReceipt = {
					stepId,
					chapterId,
					revision,
					requirement,
					inputHash,
					inputs: requiredInputs,
					...checked,
				}
				project.store.appendSessionEntry({
					sessionId,
					actor: role,
					kind: 'sync',
					focus,
					content: { check, summary: check.summary },
				})
				if (checked.verdict === 'pass') break
				if (attempt === step.maxRetries) return stop(checked.summary)
				feedback = '上次检查未通过：' + checked.summary
			}
		}
		emitStepResult(ctx, workId, stepId, role, sessionId, chapterId, reuse)
		const haltOutcome = checkStepGate(
			ctx,
			workId,
			plan,
			stepId,
			stepId + ':' + chapterId,
			chapter,
		)
		return { ran: true, session, haltOutcome }
	},
}
