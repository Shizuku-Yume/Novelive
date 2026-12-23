import { chapterHeading } from '../../domain/assets'
import { latestGates } from '../../domain/gates'
import type {
	ChapterRecord,
	CrewRole,
	DomainProject,
	WorkflowGate,
	WorkflowPlanRecord,
	WorkflowScopeKind,
	WorkflowStep,
} from '../../domain/project'
import {
	createPresetWorkflowSteps,
	DEFAULT_MAX_RETRIES,
	DEFAULT_MAX_REVIEW_ROUNDS,
	type EffectiveWorkflowPlan,
	evaluateWorkflowPlan,
	type ResolvedWorkflowStep,
	type WorkflowBatchingMode,
	type WorkflowPresetName,
} from '../../domain/settings'

export {
	assertPresetDefinition,
	CHAPTER_PIPELINE_STEP_IDS,
	createPresetWorkflowSteps,
	DEFAULT_ASSET_CONCURRENCY,
	DEFAULT_MAX_RETRIES,
	DEFAULT_MAX_REVIEW_ROUNDS,
	type EffectiveWorkflowPlan,
	evaluateWorkflowPlan,
	presetCatalog,
	presetStepsByName,
	type ResolvedWorkflowStep,
	STANDARD_WORKFLOW_STEP_IDS,
	type StandardWorkflowStepId,
	saveCheckedPlan,
	type WorkflowBatchingMode,
} from '../../domain/settings'
export { manualChecks } from './plan/policy'
export function ensureDefaultWorkflowPlan(
	project: DomainProject,
	workId: string,
	options?: {
		preset?: WorkflowPresetName
		batchingMode?: WorkflowBatchingMode
		updatedBy?: string
	},
): WorkflowPlanRecord {
	const existing = project.store.getWorkflowPlan(workId, 'work', workId)
	if (existing) {
		return existing
	}
	return project.store.upsertWorkflowPlan({
		workId,
		scopeKind: 'work',
		scopeId: workId,
		steps: createPresetWorkflowSteps(options?.preset ?? 'default', {
			batchingMode: options?.batchingMode,
		}),
		updatedBy: options?.updatedBy ?? 'producer',
	})
}

export function applyWorkflowPreset(
	project: DomainProject,
	workId: string,
	preset: WorkflowPresetName,
	options?: {
		scopeKind?: WorkflowScopeKind
		scopeId?: string
		batchingMode?: WorkflowBatchingMode
		updatedBy?: string
	},
): WorkflowPlanRecord {
	const scopeKind = options?.scopeKind ?? 'work'
	const scopeId = options?.scopeId ?? workId
	return project.store.upsertWorkflowPlan({
		workId,
		scopeKind,
		scopeId,
		steps: createPresetWorkflowSteps(preset, {
			batchingMode: options?.batchingMode,
		}),
		updatedBy: options?.updatedBy ?? 'producer',
	})
}

export function saveWorkflowPlanOverride(
	project: DomainProject,
	input: {
		workId: string
		scopeKind: WorkflowScopeKind
		scopeId: string
		steps: WorkflowStep[]
		updatedBy: string
	},
): WorkflowPlanRecord {
	return project.store.upsertWorkflowPlan({
		workId: input.workId,
		scopeKind: input.scopeKind,
		scopeId: input.scopeId,
		steps: input.steps,
		updatedBy: input.updatedBy,
	})
}

export interface WorkflowStepPatch {
	enabled?: boolean
	gate?: WorkflowGate
	maxRetries?: number
	maxReviewRounds?: number
	pauseAfter?: boolean
	batchingMode?: WorkflowBatchingMode
	label?: string
	role?: CrewRole
	options?: Record<string, unknown>
}

function applyPatchToStep(
	step: WorkflowStep,
	patch: WorkflowStepPatch,
): WorkflowStep {
	const nextOptions: Record<string, unknown> = { ...step.options }
	if (patch.label !== undefined) {
		nextOptions.label = patch.label
	}
	if (patch.maxReviewRounds !== undefined) {
		nextOptions.maxReviewRounds = patch.maxReviewRounds
	}
	if (patch.pauseAfter !== undefined) {
		nextOptions.pauseAfter = patch.pauseAfter
	}
	if (patch.batchingMode !== undefined) {
		nextOptions.batchingMode = patch.batchingMode
	}
	if (patch.options) {
		Object.assign(nextOptions, patch.options)
	}
	return {
		stepId: step.stepId,
		role: patch.role ?? step.role,
		enabled: patch.enabled ?? step.enabled,
		gate: patch.gate ?? step.gate,
		...(patch.maxRetries !== undefined
			? { maxRetries: patch.maxRetries }
			: step.maxRetries !== undefined
				? { maxRetries: step.maxRetries }
				: {}),
		options: nextOptions,
	}
}

export function patchWorkflowPlanStep(
	project: DomainProject,
	input: {
		workId: string
		scopeKind: WorkflowScopeKind
		scopeId: string
		stepId: string
		patch: WorkflowStepPatch
		updatedBy: string
		volumeId?: string
		chapterId?: string
	},
): WorkflowPlanRecord {
	const existing = project.store.getWorkflowPlan(
		input.workId,
		input.scopeKind,
		input.scopeId,
	)
	const scopeSteps: WorkflowStep[] = existing
		? existing.steps.map((step) => ({
				...step,
				options: step.options ? { ...step.options } : undefined,
			}))
		: []

	const index = scopeSteps.findIndex((step) => step.stepId === input.stepId)
	if (index >= 0) {
		scopeSteps[index] = applyPatchToStep(scopeSteps[index], input.patch)
	} else {
		const lowerPlan = evaluateWorkflowPlan(project, {
			workId: input.workId,
			volumeId: input.volumeId,
			chapterId: input.chapterId,
		})
		const inherited = lowerPlan.stepMap[input.stepId]
		if (!inherited) {
			throw new Error(
				`无法为未知工作流步骤「${input.stepId}」打补丁：下层流程中不存在该步骤，请先通过完整覆盖写入定义。`,
			)
		}
		const minimal: WorkflowStep = {
			stepId: inherited.stepId,
			role: inherited.role,
			enabled: inherited.enabled,
			gate: inherited.gate,
			...(inherited.maxRetries !== undefined
				? { maxRetries: inherited.maxRetries }
				: {}),
			options: { label: inherited.label },
		}
		scopeSteps.push(applyPatchToStep(minimal, input.patch))
	}

	return project.store.upsertWorkflowPlan({
		workId: input.workId,
		scopeKind: input.scopeKind,
		scopeId: input.scopeId,
		steps: scopeSteps,
		updatedBy: input.updatedBy,
	})
}

export function setWorkflowBatchingMode(
	project: DomainProject,
	input: {
		workId: string
		scopeKind?: WorkflowScopeKind
		scopeId?: string
		batchingMode: WorkflowBatchingMode
		updatedBy: string
	},
): WorkflowPlanRecord {
	const scopeKind = input.scopeKind ?? 'work'
	const scopeId = input.scopeId ?? input.workId
	const existing = project.store.getWorkflowPlan(
		input.workId,
		scopeKind,
		scopeId,
	)
	let steps: WorkflowStep[]
	if (existing) {
		steps = existing.steps.map((step) => ({
			...step,
			options: { ...step.options, batchingMode: input.batchingMode },
		}))
	} else {
		const resolved = evaluateWorkflowPlan(project, { workId: input.workId })
		steps = resolved.steps.map((step) => ({
			stepId: step.stepId,
			role: step.role,
			enabled: step.enabled,
			gate: step.gate,
			...(step.maxRetries !== undefined ? { maxRetries: step.maxRetries } : {}),
			options: {
				...step.options,
				batchingMode: input.batchingMode,
			},
		}))
	}
	return project.store.upsertWorkflowPlan({
		workId: input.workId,
		scopeKind,
		scopeId,
		steps,
		updatedBy: input.updatedBy,
	})
}

export function insertPauseCheckpoint(
	project: DomainProject,
	input: {
		workId: string
		scopeKind: WorkflowScopeKind
		scopeId: string
		afterStepId: string
		label?: string
		updatedBy: string
		volumeId?: string
		chapterId?: string
	},
): WorkflowPlanRecord {
	const patch: WorkflowStepPatch = {
		gate: 'manual',
		pauseAfter: true,
		options: {
			pauseCheckpoint: true,
			...(input.label !== undefined
				? { pauseNote: input.label }
				: { pauseNote: '流程将在此步骤完成后暂停，等待创作者确认。' }),
		},
	}
	if (input.label !== undefined) {
		patch.label = input.label
	}
	return patchWorkflowPlanStep(project, {
		workId: input.workId,
		scopeKind: input.scopeKind,
		scopeId: input.scopeId,
		stepId: input.afterStepId,
		patch,
		updatedBy: input.updatedBy,
		...(input.volumeId !== undefined ? { volumeId: input.volumeId } : {}),
		...(input.chapterId !== undefined ? { chapterId: input.chapterId } : {}),
	})
}

export function getResolvedStep(
	plan: EffectiveWorkflowPlan,
	stepId: string,
): ResolvedWorkflowStep | undefined {
	return plan.stepMap[stepId]
}

export function isStepEnabled(
	plan: EffectiveWorkflowPlan,
	stepId: string,
): boolean {
	return plan.stepMap[stepId]?.enabled === true
}

export function shouldPauseAfterStep(
	plan: EffectiveWorkflowPlan,
	stepId: string,
): boolean {
	const step = plan.stepMap[stepId]
	if (!step?.enabled) {
		return false
	}
	return step.gate === 'manual' || step.pauseAfter === true
}

export function getStepRetryCap(
	plan: EffectiveWorkflowPlan,
	stepId: string,
): number {
	return plan.stepMap[stepId]?.maxRetries ?? DEFAULT_MAX_RETRIES
}

export function getStepReviewCap(
	plan: EffectiveWorkflowPlan,
	stepId: string,
): number {
	return plan.stepMap[stepId]?.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS
}

export function shouldPauseAfterChapter1(
	plan: EffectiveWorkflowPlan,
	chapterSeq: number,
): boolean {
	return (
		chapterSeq === 1 &&
		isStepEnabled(plan, 'ch1_playtest') &&
		shouldPauseAfterStep(plan, 'ch1_playtest')
	)
}

export function evaluateChapterPlan(
	project: DomainProject,
	workId: string,
	chapter: ChapterRecord,
): EffectiveWorkflowPlan {
	return evaluateWorkflowPlan(project, {
		workId,
		volumeId: chapter.volumeId,
		chapterId: chapter.chapterId,
		chapterSeq: chapter.seq,
	})
}

export function groupChaptersByVolume(
	chapters: readonly ChapterRecord[],
): ChapterRecord[][] {
	const groups: ChapterRecord[][] = []
	const byVolume = new Map<string, ChapterRecord[]>()
	for (const chapter of chapters) {
		let list = byVolume.get(chapter.volumeId)
		if (!list) {
			list = []
			byVolume.set(chapter.volumeId, list)
			groups.push(list)
		}
		list.push(chapter)
	}
	return groups
}

// 仅供现有步骤面板展示；调度从实例、输入和成果修订独立求值。
export function listClearedGates(
	project: DomainProject,
	workId: string,
): Set<string> {
	const steps = new Set<string>()
	for (const gate of latestGates(project, workId)) {
		if (gate.status !== 'completed') continue
		const target = JSON.parse(gate.inputRef) as { revision: number }
		const revision =
			gate.scopeKind === 'chapter'
				? project.store.getChapter(workId, gate.scopeId)?.revision
				: project.store.getWork(workId)?.revision
		if (revision !== target.revision) continue
		steps.add(
			gate.scopeKind === 'chapter' && gate.stepId !== 'ch1_playtest'
				? `${gate.stepId}:${gate.scopeId}`
				: gate.stepId,
		)
	}
	return steps
}
const GATE_DISPLAY_LABELS: Record<string, string> = {
	outline: '分卷与章节大纲',
	illustrations: '原书插图筛选',
	first_chapter_visual: '首章视觉与画风定稿',
	ch1_playtest: '第 1 章试玩验收',
	bible: '设定集核对',
	chapter_write: '章节剧本撰写',
	chapter_review: '章节忠实度审校',
	chapter_direct: '章节舞台分镜调度',
	chapter_paint: '章节美术绘制',
	chapter_inspect: '章节美术验收',
}

/**
 * 内部门禁键（`outline`、`chapter_write:ch0001` …）→ 卡片展示名。
 * 原始 gateKey 只留在 payload 里供机器路由，卡片标题／摘要／字段
 * 一律显示中文名；未收录的章节级门禁回退到步骤中文名。
 */
export function gateDisplayLabel(gateKey: string, stepLabel?: string): string {
	const base = gateKey.split(':')[0]
	return GATE_DISPLAY_LABELS[base] ?? stepLabel ?? '制作流程'
}

export function buildGateLabel(
	stepId: string,
	chapter?: ChapterRecord,
): string {
	switch (stepId) {
		case 'outline':
			return '卷大纲与资料整理'
		case 'first_chapter_visual':
			return '首章视觉与画风定调'
		case 'ch1_playtest':
			return '第一章试玩验收'
		case 'chapter_write':
			return chapter ? `章节「${chapter.title}」剧本撰写` : '章节剧本撰写'
		case 'chapter_review':
			return chapter ? `章节「${chapter.title}」忠实度审校` : '章节忠实度审校'
		case 'chapter_direct':
			return chapter
				? `章节「${chapter.title}」舞台分镜调度`
				: '章节舞台分镜调度'
		case 'chapter_paint':
			return chapter ? `章节「${chapter.title}」美术绘制` : '章节美术绘制'
		case 'chapter_inspect':
			return chapter ? `章节「${chapter.title}」美术验收` : '章节美术验收'
		default:
			return '制作步骤'
	}
}

/**
 * 确认卡摘要：面向创作者的一句话说明「这一步谁交付了什么、请去哪里
 * 确认什么」。按步骤名直接写成品文案，不出现门禁/步骤表/调度器等
 * 内部流程术语，也不出现任何内部编号。
 */
export function buildGateSummary(input: {
	stepId: string
	workTitle: string
	volumeLabel: string
	stepLabel: string
	chapter?: ChapterRecord
}): string {
	const { stepId, workTitle, volumeLabel, stepLabel, chapter } = input
	const chapterPart = chapter ? chapterHeading(chapter) : '本章'
	switch (stepId) {
		case 'outline':
			return `资料员已整理好「${workTitle}」${volumeLabel}的分卷与章节大纲，请核对后继续。`
		case 'illustrations':
			return `「${workTitle}」的原书插图已筛选完毕，请确认选用后继续。`
		case 'first_chapter_visual':
			return `画师已完成「${workTitle}」首章视觉与画风基准候选，请选定后继续。`
		case 'bible':
			return `「${workTitle}」的设定集已整理更新，请核对后继续。`
		case 'ch1_playtest':
			return chapter
				? `${chapterPart}已制作完成并可以试玩，请验收后继续。`
				: `「${workTitle}」第一章已制作完成并可以试玩，请验收后继续。`
		case 'chapter_write':
			return `编剧已完成${chapterPart}剧本，请审阅后继续。`
		case 'chapter_review':
			return `审稿已完成${chapterPart}忠实度审校，请确认后继续。`
		case 'chapter_direct':
			return `导演已编排好${chapterPart}的舞台分镜与插图清单，请确认后继续。`
		case 'chapter_paint':
			return `画师已完成${chapterPart}的美术绘制，请验收后继续。`
		case 'chapter_inspect':
			return `美术监修已验收${chapterPart}的美术资产，请确认后继续。`
		default:
			return `「${workTitle}」的「${stepLabel}」已完成，请确认后继续。`
	}
}
