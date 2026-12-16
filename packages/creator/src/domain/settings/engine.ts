import { createHash } from 'node:crypto'
import type { WorkflowStepDto } from '../../contract/settings'
import type { DomainProject, WorkflowScopeKind, WorkflowStep } from '../project'
import {
	defaultFailurePolicy,
	editableStep,
	normalizePlanInput,
	persistPlan,
	stepKind,
	validateStepOrder,
} from './plan'
import { inheritedDuty } from './preferences'
import {
	WORKFLOW_PRESETS,
	type WorkflowPresetName,
	type WorkflowPresetStepDefinition,
} from './presets'

const revisionOf = (input: unknown) =>
	createHash('sha256').update(JSON.stringify(input)).digest('hex')
export type WorkflowBatchingMode =
	| 'chapter_by_chapter'
	| 'write_volume_then_paint'

export type StandardWorkflowStepId =
	| 'outline'
	| 'first_chapter_visual'
	| 'ch1_playtest'
	| 'chapter_write'
	| 'chapter_review'
	| 'chapter_direct'
	| 'chapter_paint'
	| 'chapter_inspect'

export const STANDARD_WORKFLOW_STEP_IDS: readonly StandardWorkflowStepId[] = [
	'outline',
	'first_chapter_visual',
	'ch1_playtest',
	'chapter_write',
	'chapter_review',
	'chapter_direct',
	'chapter_paint',
	'chapter_inspect',
]

export const CHAPTER_PIPELINE_STEP_IDS: readonly StandardWorkflowStepId[] = [
	'chapter_write',
	'chapter_review',
	'chapter_direct',
	'chapter_paint',
	'chapter_inspect',
]

export const DEFAULT_MAX_RETRIES = 3
export const DEFAULT_MAX_REVIEW_ROUNDS = 3
export const DEFAULT_ASSET_CONCURRENCY = 8

const BATCHING_MODES: readonly WorkflowBatchingMode[] = [
	'chapter_by_chapter',
	'write_volume_then_paint',
]

export interface ResolvedWorkflowStep extends WorkflowStep {
	label: string
	maxRetries: number
	maxReviewRounds: number
	batchingMode: WorkflowBatchingMode
	pauseAfter: boolean
	sourceScope: WorkflowScopeKind | 'preset'
}

export interface EffectiveWorkflowPlan {
	planRevision: string
	sourceRevisions: { scope: string; revision: string }[]
	workId: string
	volumeId?: string
	chapterId?: string
	chapterSeq?: number
	preset: WorkflowPresetName | 'custom'
	batchingMode: WorkflowBatchingMode
	steps: ResolvedWorkflowStep[]
	stepMap: Record<string, ResolvedWorkflowStep>
}

function isBatchingMode(value: unknown): value is WorkflowBatchingMode {
	return (
		typeof value === 'string' &&
		(BATCHING_MODES as readonly string[]).includes(value)
	)
}

function readNumberOption(
	options: Record<string, unknown> | undefined,
	key: string,
): number | undefined {
	const value = options?.[key]
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readStringOption(
	options: Record<string, unknown> | undefined,
	key: string,
): string | undefined {
	const value = options?.[key]
	return typeof value === 'string' && value.length > 0 ? value : undefined
}

function stepDefinitionToWorkflowStep(
	item: WorkflowPresetStepDefinition,
	batchingMode?: WorkflowBatchingMode,
): WorkflowStep {
	return {
		stepId: item.id,
		role: item.role,
		enabled: item.enabled,
		gate: item.gate,
		...(item.maxRetries !== undefined ? { maxRetries: item.maxRetries } : {}),
		options: {
			label: item.label,
			...(item.maxReviewRounds !== undefined
				? { maxReviewRounds: item.maxReviewRounds }
				: {}),
			...(batchingMode !== undefined ? { batchingMode } : {}),
		},
	}
}

export function createPresetWorkflowSteps(
	preset: string,
	options?: { batchingMode?: WorkflowBatchingMode },
): WorkflowStep[] {
	if (preset !== 'default' && preset !== 'full_auto' && preset !== 'refined')
		throw { code: 'validation', message: '找不到指定的流程预设。' }
	const steps = WORKFLOW_PRESETS[preset === 'refined' ? 'default' : preset].map(
		(item) => {
			const step = stepDefinitionToWorkflowStep(item, options?.batchingMode)
			if (preset === 'refined' && item.id === 'chapter_review') {
				step.maxRetries = 4
				step.options = { ...step.options, maxReviewRounds: 5 }
			}
			return step
		},
	)
	if (preset === 'refined') {
		steps.push({
			stepId: 'chapter_publish',
			role: 'producer',
			enabled: true,
			gate: 'auto',
			options: { pauseAfter: true, pauseNote: '复核本章', label: '章末复核' },
		})
	}
	return steps
}
// A preset is a definition, not a sparse edit. Persist its effective defaults
// explicitly so a lower layer's options cannot reappear on this save or the next.
export function withPresetDefaults(step: WorkflowStep): WorkflowStep {
	const options = step.options ?? {}
	const { maxRetries, maxReviewRounds, batchingMode, pauseAfter } = resolveStep(
		step,
		'preset',
		'chapter_by_chapter',
	)
	const manual = step.gate === 'manual'
	return {
		...step,
		maxRetries,
		options: {
			...options,
			autoAccept: !manual,
			modelBinding: options.modelBinding ?? null,
			failurePolicy:
				options.failurePolicy ?? defaultFailurePolicy(stepKind(step)),
			pauseAfter,
			pauseNote: options.pauseNote ?? '',
			dependsOn: options.dependsOn ?? [],
			maxReviewRounds,
			batchingMode,
			...(step.stepId === 'outline'
				? { confirmIllustrations: options.confirmIllustrations ?? manual }
				: {}),
			...(step.stepId === 'first_chapter_visual'
				? { confirmCharacters: options.confirmCharacters ?? manual }
				: {}),
		},
	}
}

export function presetCatalog(
	saved: { name: string; steps: WorkflowStepDto[] }[] = [],
) {
	return [
		...['default', 'full_auto', 'refined'].map((name) => ({
			name,
			steps: createPresetWorkflowSteps(name)
				.map(withPresetDefaults)
				.map(editableStep),
		})),
		...saved.map(({ name, steps }) => ({
			name,
			steps: normalizePlanInput(steps).map((step) =>
				editableStep(withPresetDefaults(step)),
			),
		})),
	]
}
export function presetStepsByName(
	preset: string,
	saved: { name: string; steps: WorkflowStepDto[] }[] = [],
	batchingMode?: WorkflowBatchingMode,
) {
	const found = saved.find((item) => item.name === preset)
	if (!found) return createPresetWorkflowSteps(preset, { batchingMode })
	return normalizePlanInput(found.steps).map((s) => ({
		...s,
		options: { ...s.options, ...(batchingMode ? { batchingMode } : {}) },
	}))
}

interface PlanLayer {
	scope: WorkflowScopeKind | 'preset'
	steps: WorkflowStep[]
}

function collectPlanLayers(
	project: DomainProject,
	input: {
		workId: string
		volumeId?: string
		chapterId?: string
		fallbackPreset?: WorkflowPresetName
	},
): PlanLayer[] {
	const preset = input.fallbackPreset ?? 'default'
	const layers: PlanLayer[] = [
		{ scope: 'preset', steps: createPresetWorkflowSteps(preset) },
	]
	const workPlan = project.store.getWorkflowPlan(
		input.workId,
		'work',
		input.workId,
	)
	if (workPlan) {
		layers.push({ scope: 'work', steps: workPlan.steps })
	}
	if (input.volumeId) {
		const volumePlan = project.store.getWorkflowPlan(
			input.workId,
			'volume',
			input.volumeId,
		)
		if (volumePlan) {
			layers.push({ scope: 'volume', steps: volumePlan.steps })
		}
	}
	if (input.chapterId) {
		const chapterPlan = project.store.getWorkflowPlan(
			input.workId,
			'chapter',
			input.chapterId,
		)
		if (chapterPlan) {
			layers.push({ scope: 'chapter', steps: chapterPlan.steps })
		}
	}
	return layers
}

function mergeLayerSteps(layers: PlanLayer[]): {
	stepId: string
	step: WorkflowStep
	sourceScope: WorkflowScopeKind | 'preset'
}[] {
	const merged: {
		stepId: string
		step: WorkflowStep
		sourceScope: WorkflowScopeKind | 'preset'
	}[] = []
	for (const layer of layers) {
		const indexById = new Map(merged.map((row, i) => [row.stepId, i]))
		const layerSlots = layer.steps.map((step) => {
			const existingIndex = indexById.get(step.stepId)
			if (existingIndex === undefined) {
				indexById.set(step.stepId, merged.length)
				const index =
					merged.push({ stepId: step.stepId, step, sourceScope: layer.scope }) -
					1
				return { source: step, index, inserted: true }
			}
			const base = merged[existingIndex]
			const mergedStep: WorkflowStep = {
				stepId: step.stepId,
				role: step.role ?? base.step.role,
				enabled: step.enabled ?? base.step.enabled,
				gate: step.gate ?? base.step.gate,
				...(step.maxRetries !== undefined
					? { maxRetries: step.maxRetries }
					: base.step.maxRetries !== undefined
						? { maxRetries: base.step.maxRetries }
						: {}),
				options: { ...base.step.options, ...step.options },
			}
			merged[existingIndex] = {
				stepId: step.stepId,
				step: mergedStep,
				sourceScope: layer.scope,
			}
			return { source: step, index: existingIndex, inserted: false }
		})
		if (layer.scope === 'preset') continue
		// Relative order of standard steps is explicit; a sparse override cannot
		// displace unmentioned dependencies. Insert checks next to their own anchors.
		const list = layerSlots
			.filter(
				({ source }) =>
					source.stepId.startsWith('chapter_') ||
					source.options?.kind === 'custom_check',
			)
			.map(({ source, index, inserted }) => ({
				source,
				row: merged[index],
				inserted,
			}))
		const ids = new Set(list.map(({ row }) => row.stepId))
		if (CHAPTER_PIPELINE_STEP_IDS.every((id) => ids.has(id))) {
			const rest = merged.filter(
				(m) =>
					!ids.has(m.stepId) &&
					m.step.options?.kind !== 'custom_check' &&
					m.stepId !== 'chapter_publish',
			)
			merged.splice(0, merged.length, ...rest, ...list.map(({ row }) => row))
			continue
		}
		const standards = list.filter(
			({ source }) => source.options?.kind !== 'custom_check',
		)
		let i = 0
		for (const [index, row] of merged.entries())
			if (ids.has(row.stepId) && row.step.options?.kind !== 'custom_check')
				merged[index] = standards[i++].row
		// Existing checks keep their inherited position in a sparse layer.
		// A complete chain above is the explicit ordering operation.
		for (const [index, { source: s, row, inserted }] of list.entries()) {
			if (!inserted || s.options?.kind !== 'custom_check') continue
			const at = merged.findIndex((row) => row.stepId === s.stepId)
			const previous = list[index - 1]
			const next = list
				.slice(index + 1)
				.find(({ source }) => source.options?.kind !== 'custom_check')
			if (!previous && !next) continue
			if (at >= 0) merged.splice(at, 1)
			const target = merged.findIndex(
				(row) => row.stepId === (previous ?? next).row.stepId,
			)
			merged.splice(target + (previous ? 1 : 0), 0, row)
		}
	}
	return merged
}
export function saveCheckedPlan(
	project: DomainProject,
	input: {
		workId: string
		scopeKind: WorkflowScopeKind
		scopeId: string
		steps: WorkflowStep[]
		updatedBy: string
		planRevision?: string
	},
) {
	const work = project.store.getWork(input.workId)
	const scope = {
		workId: input.workId,
		volumeId: work?.volumeId,
		chapterId: input.scopeKind === 'chapter' ? input.scopeId : undefined,
	}
	const current = evaluateWorkflowPlan(project, scope)
	if (
		input.planRevision !== undefined &&
		input.planRevision !== current.planRevision
	)
		throw { code: 'stale_revision', message: '流程已有更新，请刷新后重试。' }
	const layers = collectPlanLayers(project, scope)
	const rank = ['preset', 'work', 'volume', 'chapter']
	const next = [
		...layers.filter(
			(l) => rank.indexOf(l.scope) < rank.indexOf(input.scopeKind),
		),
		{ scope: input.scopeKind, steps: input.steps },
	]
	const effective = mergeLayerSteps(next).map((entry) => entry.step)
	return persistPlan(project, input, effective)
}
export function assertPresetDefinition(steps: WorkflowStepDto[]) {
	const normalized = normalizePlanInput(steps)
	if (steps.some((s) => s.failurePolicy === 'keep_valid'))
		throw {
			code: 'validation',
			message: '命名预设不能依赖某一章已经交付的成果。',
		}
	validateStepOrder(
		mergeLayerSteps([
			{ scope: 'preset', steps: createPresetWorkflowSteps('default') },
			{ scope: 'work', steps: normalized },
		]).map((m) => m.step),
	)
}

function resolveStep(
	step: WorkflowStep,
	sourceScope: WorkflowScopeKind | 'preset',
	planBatchingMode: WorkflowBatchingMode,
): ResolvedWorkflowStep {
	const label = readStringOption(step.options, 'label') ?? '制作步骤'
	const stepBatching = step.options?.batchingMode
	return {
		...step,
		label,
		maxRetries:
			step.stepId === 'chapter_review'
				? (step.maxRetries ??
					(readNumberOption(step.options, 'maxReviewRounds') ??
						DEFAULT_MAX_REVIEW_ROUNDS) - 1)
				: (step.maxRetries ?? DEFAULT_MAX_RETRIES),
		maxReviewRounds:
			step.stepId === 'chapter_review'
				? (step.maxRetries ??
						(readNumberOption(step.options, 'maxReviewRounds') ??
							DEFAULT_MAX_REVIEW_ROUNDS) - 1) + 1
				: (readNumberOption(step.options, 'maxReviewRounds') ??
					DEFAULT_MAX_REVIEW_ROUNDS),
		batchingMode: isBatchingMode(stepBatching)
			? stepBatching
			: planBatchingMode,
		pauseAfter: step.options?.pauseAfter === true,
		sourceScope,
	}
}

function detectPreset(
	steps: ResolvedWorkflowStep[],
): WorkflowPresetName | 'custom' {
	for (const presetName of ['default', 'full_auto'] as const) {
		const presetSteps = WORKFLOW_PRESETS[presetName]
		if (presetSteps.length !== steps.length) {
			continue
		}
		let matches = true
		for (let index = 0; index < presetSteps.length; index += 1) {
			const presetStep = presetSteps[index]
			const step = steps[index]
			if (
				step.stepId !== presetStep.id ||
				step.enabled !== presetStep.enabled ||
				step.gate !== presetStep.gate ||
				step.role !== presetStep.role ||
				step.pauseAfter ||
				step.options?.modelBinding ||
				(step.options?.failurePolicy &&
					step.options.failurePolicy !==
						(step.stepId === 'chapter_paint'
							? 'use_placeholder'
							: 'stop_and_wait')) ||
				step.maxRetries !== (presetStep.maxRetries ?? DEFAULT_MAX_RETRIES) ||
				step.batchingMode !== 'chapter_by_chapter' ||
				(step.options?.confirmIllustrations !== undefined &&
					step.options.confirmIllustrations !== (step.gate === 'manual')) ||
				(step.options?.confirmCharacters !== undefined &&
					step.options.confirmCharacters !== (step.gate === 'manual'))
			) {
				matches = false
				break
			}
		}
		if (matches) {
			return presetName
		}
	}
	return 'custom'
}

function resolvePlanBatchingMode(layers: PlanLayer[]): WorkflowBatchingMode {
	for (const layer of [...layers].reverse()) {
		for (const step of layer.steps) {
			const value = step.options?.batchingMode
			if (isBatchingMode(value)) {
				return value
			}
		}
	}
	return 'chapter_by_chapter'
}

export function evaluateWorkflowPlan(
	project: DomainProject,
	input: {
		workId: string
		volumeId?: string
		chapterId?: string
		chapterSeq?: number
		fallbackPreset?: WorkflowPresetName
	},
): EffectiveWorkflowPlan {
	const layers = collectPlanLayers(project, input)
	const merged = mergeLayerSteps(layers)
	const batchingMode = resolvePlanBatchingMode(layers)
	const steps = merged.map(({ step, sourceScope }) => {
		const duty = inheritedDuty(project, step.role, step.stepId)
		if (
			!duty ||
			sourceScope === 'chapter' ||
			sourceScope === 'volume' ||
			step.options?.explicitDuty === true
		)
			return resolveStep(step, sourceScope, batchingMode)
		const gate =
			duty.autoAccept === undefined
				? step.gate
				: duty.autoAccept
					? 'auto'
					: 'manual'
		return resolveStep(
			{
				...step,
				enabled: duty.enabled ?? step.enabled,
				gate,
				maxRetries:
					duty.maxReviewRounds !== undefined
						? duty.maxReviewRounds - 1
						: step.maxRetries,
				options: { ...step.options, autoAccept: gate === 'auto' },
			},
			sourceScope,
			batchingMode,
		)
	})
	const stepMap: Record<string, ResolvedWorkflowStep> = {}
	for (const step of steps) {
		stepMap[step.stepId] = step
	}
	const plan: EffectiveWorkflowPlan = {
		planRevision: revisionOf(steps),
		sourceRevisions: layers.map((l) => ({
			scope: l.scope,
			revision: revisionOf(l.steps),
		})),
		workId: input.workId,
		preset: detectPreset(steps),
		batchingMode,
		steps,
		stepMap,
	}
	if (input.volumeId !== undefined) {
		plan.volumeId = input.volumeId
	}
	if (input.chapterId !== undefined) {
		plan.chapterId = input.chapterId
	}
	if (input.chapterSeq !== undefined) {
		plan.chapterSeq = input.chapterSeq
	}
	return plan
}
