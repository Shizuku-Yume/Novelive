import type { WorkflowStepDto } from '../../contract/settings'
import type {
	CrewRole,
	DomainProject,
	WorkflowScopeKind,
	WorkflowStep,
} from '../project'
import { DomainProjectError } from '../project'
import { latestCheck } from './receipts'

type Kind = NonNullable<WorkflowStepDto['kind']>
type FailurePolicy = NonNullable<WorkflowStepDto['failurePolicy']>
type Contract = {
	role?: CrewRole
	dependsOn: string[]
	requiredInputs: string[]
	capabilities: string[]
	outputs: string[]
	completion: string
}
export const contracts: Record<Kind, Contract> = {
	outline: {
		role: 'archivist',
		dependsOn: [],
		requiredInputs: ['source'],
		capabilities: ['source_edit_volumes', 'bible_write'],
		outputs: ['outline', 'digest'],
		completion: 'outline_and_digest_written',
	},
	first_chapter_visual: {
		role: 'painter',
		dependsOn: ['outline'],
		requiredInputs: ['outline', 'illustration_selection'],
		capabilities: ['art_paint'],
		outputs: ['style', 'outfits'],
		completion: 'formal_style_and_outfits',
	},
	ch1_playtest: {
		dependsOn: [],
		requiredInputs: ['publication'],
		capabilities: ['playtest'],
		outputs: ['decision'],
		completion: 'published_first_chapter_accepted',
	},
	chapter_write: {
		role: 'writer',
		dependsOn: [],
		requiredInputs: ['source', 'bible', 'context', 'rules'],
		capabilities: ['write_script'],
		outputs: ['script'],
		completion: 'validated_script_written',
	},
	chapter_review: {
		role: 'reviewer',
		dependsOn: ['chapter_write'],
		requiredInputs: ['source', 'script'],
		capabilities: ['review_submit'],
		outputs: ['verdict'],
		completion: 'explicit_review_verdict',
	},
	chapter_direct: {
		role: 'director',
		dependsOn: ['chapter_write'],
		requiredInputs: ['script', 'bible', 'assets'],
		capabilities: ['art_direct'],
		outputs: ['staging', 'asset_list'],
		completion: 'staging_and_assets_written',
	},
	chapter_paint: {
		role: 'painter',
		dependsOn: ['chapter_direct'],
		requiredInputs: ['asset_list', 'style', 'references'],
		capabilities: ['art_paint'],
		outputs: ['images'],
		completion: 'each_image_delivered',
	},
	chapter_inspect: {
		role: 'art_supervisor',
		dependsOn: ['chapter_paint'],
		requiredInputs: ['images', 'references'],
		capabilities: ['vision', 'art_inspect'],
		outputs: ['inspection'],
		completion: 'all_targets_inspected',
	},
	chapter_publish: {
		role: 'producer',
		dependsOn: [],
		requiredInputs: ['script', 'assets'],
		capabilities: ['publish'],
		outputs: ['publication'],
		completion: 'current_publication',
	},
	custom_check: {
		dependsOn: [],
		requiredInputs: ['requirement'],
		capabilities: ['read', 'check'],
		outputs: ['verdict'],
		completion: 'explicit_check_verdict',
	},
}
function invalid(message: string): never {
	throw new DomainProjectError('invalid_document', message)
}
export function stepKind(step: WorkflowStep): Kind {
	const kind = step.options?.kind ?? step.stepId
	if (typeof kind === 'string' && Object.hasOwn(contracts, kind))
		return kind as Kind
	if (kind === 'write') return 'chapter_write'
	if (kind === 'review') return 'chapter_review'
	return invalid('未知制作步骤：' + step.stepId)
}
export function defaultFailurePolicy(kind: Kind): FailurePolicy {
	return kind === 'chapter_paint' ? 'use_placeholder' : 'stop_and_wait'
}
export function allowedPolicies(kind: Kind, valid = false): FailurePolicy[] {
	const allowed: FailurePolicy[] = ['stop_and_wait']
	if (valid && kind === 'custom_check') allowed.push('keep_valid')
	if (kind === 'chapter_paint') allowed.push('use_placeholder')
	return allowed
}
export function describeStep(
	step: WorkflowStep,
	order: number,
	steps: readonly WorkflowStep[],
	valid = false,
) {
	const kind = stepKind(step)
	const spec = contracts[kind]
	const options = step.options ?? {}
	const previous = steps
		.slice(0, order)
		.findLast(
			(s) =>
				s.enabled &&
				(s.stepId.startsWith('chapter_') || s.options?.kind === 'custom_check'),
		)
	const custom = kind === 'custom_check'
	const inputs =
		custom && previous
			? contracts[stepKind(previous)].outputs
			: custom
				? ['source']
				: []
	const dependsOn = [
		...new Set([
			...spec.dependsOn,
			...(custom && previous ? [previous.stepId] : []),
			...((options.dependsOn as string[] | undefined) ?? []),
		]),
	]
	return {
		kind,
		order,
		dependsOn,
		requiredInputs: [...spec.requiredInputs, ...inputs],
		capabilities: spec.capabilities,
		outputs: spec.outputs,
		completion: spec.completion,
		modelBinding:
			(options.modelBinding as WorkflowStepDto['modelBinding']) ?? null,
		failurePolicy:
			(options.failurePolicy as FailurePolicy | undefined) ??
			defaultFailurePolicy(kind),
		allowedFailurePolicies: allowedPolicies(kind, valid),
		autoAccept:
			typeof options.autoAccept === 'boolean'
				? options.autoAccept
				: step.gate === 'auto',
		...(typeof options.requirement === 'string'
			? { requirement: options.requirement }
			: {}),
		...(typeof options.confirmIllustrations === 'boolean'
			? { confirmIllustrations: options.confirmIllustrations }
			: {}),
		...(typeof options.confirmCharacters === 'boolean'
			? { confirmCharacters: options.confirmCharacters }
			: {}),
	}
}

export function normalizePlanInput(
	input: readonly WorkflowStepDto[],
): WorkflowStep[] {
	if (new Set(input.map((step) => step.stepId)).size !== input.length)
		invalid('工作流的步骤身份不能重复。')
	return input.map((s) => {
		const {
			stepId,
			role,
			enabled,
			gate,
			maxRetries,
			maxReviewRounds,
			...options
		} = s
		if (
			stepId !== stepId.trim() ||
			!stepId ||
			['prototype', 'constructor', '__proto__'].includes(stepId)
		)
			invalid('请输入有效的步骤身份。')
		const kind = stepKind({ stepId, role, enabled, gate, options })
		if (s.kind && s.kind !== 'custom_check' && stepId !== s.kind)
			invalid('标准步骤不能更换身份。')
		if (
			kind === 'custom_check' &&
			(Object.hasOwn(contracts, stepId) || !s.requirement?.trim())
		)
			invalid('每个自定义检查必须有独立身份和检查要求。')
		if (contracts[kind].role && contracts[kind].role !== role)
			invalid('该职务不能交付此步骤所需成果：' + stepId)
		if (
			s.failurePolicy &&
			!allowedPolicies(kind, true).includes(s.failurePolicy)
		)
			invalid('该步骤不支持所选失败策略。')
		const review = kind === 'chapter_review'
		if (
			review &&
			maxRetries !== undefined &&
			maxReviewRounds !== undefined &&
			maxRetries + 1 !== maxReviewRounds
		)
			invalid('审稿总轮数应等于首次审稿加返修次数。')
		return {
			stepId,
			role,
			enabled,
			gate:
				s.autoAccept === undefined ? gate : s.autoAccept ? 'auto' : 'manual',
			maxRetries:
				review && maxReviewRounds !== undefined
					? maxReviewRounds - 1
					: maxRetries,
			options: {
				...options,
				...(review && maxRetries !== undefined
					? { maxReviewRounds: maxRetries + 1 }
					: maxReviewRounds !== undefined
						? { maxReviewRounds }
						: {}),
			},
		}
	})
}
export function editableStep(step: WorkflowStep): WorkflowStepDto {
	const options = step.options ?? {}
	return {
		stepId: step.stepId,
		role: step.role,
		enabled: step.enabled,
		gate: step.gate,
		maxRetries: step.maxRetries,
		...(step.stepId === 'chapter_review' && step.maxRetries !== undefined
			? { maxReviewRounds: step.maxRetries + 1 }
			: typeof options.maxReviewRounds === 'number'
				? { maxReviewRounds: options.maxReviewRounds }
				: {}),
		...Object.fromEntries(
			[
				'kind',
				'dependsOn',
				'pauseNote',
				'pauseAfter',
				'confirmCharacters',
				'confirmIllustrations',
				'batchingMode',
				'modelBinding',
				'failurePolicy',
				'autoAccept',
				'requirement',
			]
				.filter((k) => options[k] !== undefined)
				.map((k) => [k, options[k]]),
		),
	}
}
export function validateStepOrder(steps: readonly WorkflowStep[]) {
	const positions = new Map(steps.map((s, i) => [s.stepId, i]))
	if (positions.size !== steps.length) invalid('工作流的步骤身份不能重复。')
	for (const [i, step] of steps.entries()) {
		const { dependsOn } = describeStep(step, i, steps)
		for (const dep of dependsOn) {
			const order = positions.get(dep)
			if (order === undefined || order >= i) invalid('此步骤需要先交付：' + dep)
		}
		if (
			(stepKind(step) === 'custom_check' ||
				step.stepId.startsWith('chapter_')) &&
			steps.slice(0, i).some((s) => s.stepId === 'chapter_publish')
		)
			invalid('制作品质检查应在发布之前。')
	}
}
export function hasValidInput(
	project: DomainProject,
	workId: string,
	scopeId: string,
	step: WorkflowStep,
) {
	return (
		stepKind(step) === 'custom_check' &&
		latestCheck(project, workId, scopeId, step)?.verdict === 'pass'
	)
}
export function validateScope(
	project: DomainProject,
	workId: string,
	scopeKind: WorkflowScopeKind,
	scopeId: string,
) {
	const work = project.store.getWork(workId)
	if (
		!work ||
		(scopeKind === 'work'
			? scopeId !== workId
			: scopeKind === 'volume'
				? scopeId !== work.volumeId
				: !project.store.getChapter(workId, scopeId))
	)
		invalid('目标不属于本作。')
}

export function persistPlan(
	project: DomainProject,
	input: {
		workId: string
		scopeKind: WorkflowScopeKind
		scopeId: string
		steps: WorkflowStep[]
		updatedBy: string
	},
	effective: WorkflowStep[],
) {
	validateScope(project, input.workId, input.scopeKind, input.scopeId)
	validateStepOrder(effective)
	for (const step of input.steps) {
		if (
			step.options?.failurePolicy === 'keep_valid' &&
			!hasValidInput(project, input.workId, input.scopeId, step)
		)
			invalid('当前没有满足依赖的有效成果。')
	}
	return project.store.upsertWorkflowPlan(input)
}
