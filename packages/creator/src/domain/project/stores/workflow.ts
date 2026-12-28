import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import {
	arr,
	bool,
	compile,
	int,
	map,
	obj,
	oneOf,
	opt,
	str,
	unknown,
} from '@earendil-works/pi-schema'
import { DomainProjectError } from '../errors'
import {
	CREW_ROLES,
	type CrewRole,
	type RoleRuleRecord,
	type RuleRole,
	WORKFLOW_GATES,
	type WorkflowPlanRecord,
	type WorkflowScopeKind,
	type WorkflowStep,
} from '../types'
import {
	CapabilityStore,
	createTransactionState,
	requireRecord,
	type TransactionState,
} from './common'

const workflowStepSchema = obj({
	stepId: str({ minLength: 1 }),
	role: oneOf([...CREW_ROLES]),
	enabled: bool(),
	gate: oneOf([...WORKFLOW_GATES]),
	maxRetries: opt(int({ minimum: 0 })),
	options: opt(map(unknown())),
})

const workflowStepsValidator = compile(arr(workflowStepSchema))

interface WorkflowPlanRow {
	plan_id: string
	work_id: string
	scope_kind: WorkflowScopeKind
	scope_id: string
	steps_json: string
	updated_by: string
	updated_at: number
}

interface RoleRuleRow {
	rule_id: string
	work_id: string
	role: RuleRole
	scope_chapter_id: string | null
	text: string
	enabled: number
	source_session_id: string | null
	edit_ref: string | null
	created_at: number
}

function mapWorkflowPlan(row: WorkflowPlanRow): WorkflowPlanRecord {
	return {
		planId: row.plan_id,
		workId: row.work_id,
		scopeKind: row.scope_kind,
		scopeId: row.scope_id,
		steps: JSON.parse(row.steps_json) as WorkflowStep[],
		updatedBy: row.updated_by,
		updatedAt: row.updated_at,
	}
}

const ruleQuery = `SELECT r.*, e.edit_ref FROM role_rule r
    LEFT JOIN role_rule_first_edit e USING (rule_id)`

function mapRoleRule(row: RoleRuleRow): RoleRuleRecord {
	return {
		ruleId: row.rule_id,
		workId: row.work_id,
		role: row.role,
		scopeChapterId: row.scope_chapter_id,
		text: row.text,
		enabled: row.enabled === 1,
		sourceSessionId: row.source_session_id,
		...(row.edit_ref && { firstChapterEdit: JSON.parse(row.edit_ref) }),
		createdAt: row.created_at,
	}
}

export interface UpsertWorkflowPlanInput {
	planId?: string
	workId: string
	scopeKind: WorkflowScopeKind
	scopeId: string
	steps: WorkflowStep[]
	updatedBy: string
	now?: number
}

export interface AddRoleRuleInput {
	ruleId?: string
	workId: string
	role: RuleRole
	scopeChapterId?: string | null
	text: string
	enabled?: boolean
	sourceSessionId?: string | null
	firstChapterEdit?: RoleRuleRecord['firstChapterEdit']
	now?: number
}

export class WorkflowStore extends CapabilityStore {
	constructor(
		db: DatabaseSync,
		txState: TransactionState = createTransactionState(),
	) {
		super(db, txState)
	}

	// --- WorkflowPlan ---

	upsertWorkflowPlan(input: UpsertWorkflowPlanInput): WorkflowPlanRecord {
		const validated = workflowStepsValidator.validate(input.steps)
		if (!validated.ok) {
			throw new DomainProjectError(
				'invalid_document',
				`Invalid workflow steps: ${JSON.stringify(validated.errors)}`,
				`${input.scopeKind}:${input.scopeId}`,
			)
		}
		const seenStepIds = new Set<string>()
		for (const step of validated.value) {
			if (seenStepIds.has(step.stepId)) {
				throw new DomainProjectError(
					'invalid_document',
					`Duplicate workflow stepId: ${step.stepId}`,
					step.stepId,
				)
			}
			seenStepIds.add(step.stepId)
		}

		const now = input.now ?? Date.now()
		const stepsJson = JSON.stringify(validated.value)
		return this.transaction(() => {
			const existing = this.getWorkflowPlan(
				input.workId,
				input.scopeKind,
				input.scopeId,
			)
			if (!existing) {
				this.db
					.prepare(
						`INSERT INTO workflow_plan (
							plan_id, work_id, scope_kind, scope_id, steps_json, updated_by, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						input.planId ?? randomUUID(),
						input.workId,
						input.scopeKind,
						input.scopeId,
						stepsJson,
						input.updatedBy,
						now,
					)
			} else {
				this.db
					.prepare(
						`UPDATE workflow_plan
						SET steps_json = ?, updated_by = ?, updated_at = ?
						WHERE work_id = ? AND scope_kind = ? AND scope_id = ?`,
					)
					.run(
						stepsJson,
						input.updatedBy,
						now,
						input.workId,
						input.scopeKind,
						input.scopeId,
					)
			}
			return requireRecord(
				this.getWorkflowPlan(input.workId, input.scopeKind, input.scopeId),
				'WorkflowPlan',
				`${input.scopeKind}:${input.scopeId}`,
			)
		})
	}

	getWorkflowPlan(
		workId: string,
		scopeKind: WorkflowScopeKind,
		scopeId: string,
	): WorkflowPlanRecord | undefined {
		const row = this.db
			.prepare(
				'SELECT * FROM workflow_plan WHERE work_id = ? AND scope_kind = ? AND scope_id = ?',
			)
			.get(workId, scopeKind, scopeId) as WorkflowPlanRow | undefined
		return row ? mapWorkflowPlan(row) : undefined
	}
	deleteWorkflowPlan(
		workId: string,
		scopeKind: WorkflowScopeKind,
		scopeId: string,
	): boolean {
		const result = this.db
			.prepare(
				'DELETE FROM workflow_plan WHERE work_id = ? AND scope_kind = ? AND scope_id = ?',
			)
			.run(workId, scopeKind, scopeId)
		return Number(result.changes) > 0
	}

	resolveWorkflowPlan(
		workId: string,
		scope?: { volumeId?: string; chapterId?: string },
	): WorkflowStep[] {
		const layers: WorkflowStep[][] = []
		const workPlan = this.getWorkflowPlan(workId, 'work', workId)
		if (workPlan) layers.push(workPlan.steps)
		if (scope?.volumeId) {
			const volumePlan = this.getWorkflowPlan(workId, 'volume', scope.volumeId)
			if (volumePlan) layers.push(volumePlan.steps)
		}
		if (scope?.chapterId) {
			const chapterPlan = this.getWorkflowPlan(
				workId,
				'chapter',
				scope.chapterId,
			)
			if (chapterPlan) layers.push(chapterPlan.steps)
		}

		const merged: WorkflowStep[] = []
		const indexById = new Map<string, number>()
		for (const layer of layers) {
			for (const step of layer) {
				const existingIndex = indexById.get(step.stepId)
				if (existingIndex !== undefined) {
					merged[existingIndex] = step
				} else {
					indexById.set(step.stepId, merged.length)
					merged.push(step)
				}
			}
		}
		return merged
	}

	// --- RoleRule ---

	addRoleRule(input: AddRoleRuleInput): RoleRuleRecord {
		return this.transaction(() => {
			const ruleId = input.ruleId ?? randomUUID()
			const now = input.now ?? Date.now()
			this.db
				.prepare(
					`INSERT INTO role_rule (
					rule_id, work_id, role, scope_chapter_id, text, enabled, source_session_id, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					ruleId,
					input.workId,
					input.role,
					input.scopeChapterId ?? null,
					input.text,
					(input.enabled ?? true) ? 1 : 0,
					input.sourceSessionId ?? null,
					now,
				)
			if (input.firstChapterEdit)
				this.db
					.prepare(
						'INSERT INTO role_rule_first_edit(rule_id, edit_ref) VALUES (?, ?)',
					)
					.run(ruleId, JSON.stringify(input.firstChapterEdit))
			const row = this.db
				.prepare(`${ruleQuery} WHERE rule_id = ?`)
				.get(ruleId) as unknown as RoleRuleRow
			return mapRoleRule(row)
		})
	}

	listRoleRules(
		workId: string,
		filter?: {
			role?: CrewRole
			chapterId?: string | null
			enabledOnly?: boolean
		},
	): RoleRuleRecord[] {
		const clauses = ['work_id = ?']
		const params: SQLInputValue[] = [workId]
		if (filter?.role) {
			clauses.push("role IN (?, 'all')")
			params.push(filter.role)
		}
		// 管理列表不筛章节；全作会话显式传 null，只用全作规则。
		if (filter?.chapterId === null) clauses.push('scope_chapter_id IS NULL')
		else if (filter?.chapterId) {
			clauses.push('(scope_chapter_id IS NULL OR scope_chapter_id = ?)')
			params.push(filter.chapterId)
		}
		if (filter?.enabledOnly) {
			clauses.push('enabled = 1')
		}
		const rows = this.db
			.prepare(
				`${ruleQuery} WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, r.rowid ASC`,
			)
			.all(...params) as unknown as RoleRuleRow[]
		return rows.map(mapRoleRule)
	}

	updateRoleRule(
		ruleId: string,
		patch: Partial<
			Pick<RoleRuleRecord, 'text' | 'role' | 'enabled' | 'scopeChapterId'>
		>,
	): RoleRuleRecord {
		return this.transaction(() => {
			const existing = this.db
				.prepare(`${ruleQuery} WHERE rule_id = ?`)
				.get(ruleId) as RoleRuleRow | undefined
			if (!existing) {
				throw new DomainProjectError(
					'not_found',
					`Role rule not found: ${ruleId}`,
					ruleId,
				)
			}
			const rule = mapRoleRule(existing)
			rule.role = patch.role ?? rule.role
			rule.text = patch.text ?? rule.text
			rule.enabled = patch.enabled ?? rule.enabled
			if (patch.scopeChapterId !== undefined)
				rule.scopeChapterId = patch.scopeChapterId
			this.db
				.prepare(
					'UPDATE role_rule SET role = ?, text = ?, enabled = ?, scope_chapter_id = ? WHERE rule_id = ?',
				)
				.run(
					rule.role,
					rule.text,
					Number(rule.enabled),
					rule.scopeChapterId,
					ruleId,
				)
			return rule
		})
	}

	deleteRoleRule(ruleId: string): boolean {
		const result = this.db
			.prepare('DELETE FROM role_rule WHERE rule_id = ?')
			.run(ruleId)
		return Number(result.changes) > 0
	}
}
