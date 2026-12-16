import {
	chatRoleResolutions,
	connectionProblems,
	invalidEndpointUrl,
	type PreflightIssue,
	type PreflightProblem,
	type PreflightResult,
	type PreflightRole,
	type PreflightSlot,
} from '../contract/config-preflight'
import {
	type Config,
	type ProductionRole,
	roleModelDefaults,
	type TextSlot,
} from '../contract/config-schema'
import {
	type CrewRoleModelBinding,
	resolveCrewRoleModel,
	type WorkRoleModelOverrides,
} from '../infra/config'
import { textCapabilities } from './catalog'
import {
	findProviderModel,
	hasVision,
	imageModel,
	type ResolvedTextModel,
	resolveRoleBinding,
	resolveSlotBinding,
	visionRoles,
} from './resolve'

/**
 * Pure preflight computation (CFG-1/CFG-2): resolves every production role,
 * every chat connection and the image model through the exact same resolution
 * paths production/chat use (`textModel`/`imageModel` over the live config),
 * then applies the same validity rules `buildTextModel` enforces — as data,
 * not exceptions. No I/O, no network: catalog lookups are local.
 *
 * A row's `problems` list is what production would hit, in the order
 * `buildTextModel` would throw them; `vision_required` is appended for roles
 * that must accept image input (visual slot duties) when the effective
 * connection lacks vision.
 */

function textProblems(
	role: string,
	slot: PreflightSlot,
	resolved: ResolvedTextModel,
	effectiveContext: number | null,
): PreflightProblem[] {
	return connectionProblems({
		baseUrl: resolved.baseUrl,
		model: resolved.model,
		apiKey: resolved.apiKey,
		contextWindow: effectiveContext,
	}).map((problem) => ({ problem, role, slot }))
}

function sourceOf(
	config: Config,
	slot: TextSlot | 'image',
): {
	source: PreflightRole['source']
	provider?: { id: string; name: string }
	modelLabel?: string
} {
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	const expectedKind = slot === 'image' ? 'image' : 'text'
	if (hit && hit.model.kind === expectedKind) {
		return {
			source: 'provider',
			provider: { id: hit.provider.id, name: hit.provider.name },
			modelLabel: hit.model.label?.trim() || undefined,
		}
	}
	// Legacy fallback: the slot's legacy block is the effective source when it
	// carries a model at all; inheritFast slots share the fast connection but
	// never its model, so a legacy slot without its own model is unassigned.
	const legacy = slot === 'image' ? config.models.image : config.models[slot]
	return legacy.model.trim() ? { source: 'legacy' } : { source: 'unassigned' }
}

function buildTextRoleRow(
	role: string,
	slot: TextSlot,
	resolved: ResolvedTextModel,
	meta: {
		source: PreflightRole['source']
		provider?: { id: string; name: string }
		modelLabel?: string
	},
): PreflightRole {
	const { source, provider, modelLabel } = meta
	const { contextWindow, maxOutputTokens, thinkingLevel } =
		textCapabilities(resolved)
	const effectiveContext = resolved.model.trim() ? contextWindow : null
	// Vision the wire reports is the connection capability: explicit
	// declaration wins; absent one, the catalog entry is the only honest
	// source (legacy visual slot implies vision by construction of textModel).
	const vision = hasVision(resolved)
	const problems = textProblems(role, slot, resolved, effectiveContext)
	// vision_required 只在连接本身可用时才有意义：连模型/密钥都没有的角色，
	// 「不支持识图」是噪音；真正的阻塞是缺失的连接字段。
	if (
		visionRoles[role] &&
		!vision &&
		!problems.some(
			(problem) =>
				problem.problem === 'missing_model' ||
				problem.problem === 'missing_key' ||
				problem.problem === 'missing_url',
		)
	)
		problems.push({ problem: 'vision_required', role, slot })
	return {
		role,
		slot,
		source,
		...(provider ? { provider } : {}),
		...(resolved.model.trim()
			? {
					model: {
						id: resolved.model,
						...(modelLabel ? { label: modelLabel } : {}),
					},
				}
			: {}),
		vision,
		contextWindow: effectiveContext,
		...(effectiveContext ? { maxOutputTokens } : {}),
		...(thinkingLevel ? { thinkingLevel } : {}),
		problems,
	}
}

function textRoleRow(
	config: Config,
	role: string,
	slot: TextSlot,
): PreflightRole {
	const bound = resolveSlotBinding(config, slot)
	return buildTextRoleRow(role, bound.slot, bound.resolved, {
		source: bound.source,
		provider: bound.provider,
		modelLabel: bound.modelLabel,
	})
}
export interface PreflightScope {
	requireImage?: boolean
	work?: WorkRoleModelOverrides
	workFast?: WorkRoleModelOverrides
	steps?: {
		role: Exclude<ProductionRole, 'painterVariant'>
		stepId: string
		modelBinding?: CrewRoleModelBinding | null
		missingTools?: string[]
	}[]
	planRevision?: string
}
function productionRoleRow(
	config: Config,
	role: string,
	productionRole: ProductionRole,
	{ work, workFast }: PreflightScope,
	stepBinding?: CrewRoleModelBinding,
): PreflightRole {
	const fast = productionRole === 'painterVariant'
	const model = resolveCrewRoleModel(
		config,
		productionRole === 'painterVariant' ? 'painter' : productionRole,
		{
			workOverrides: work,
			workFastOverrides: workFast,
			fast,
			stepBinding,
			isPainterVariant: fast,
		},
	)
	const fastWork = fast ? workFast?.[productionRole] : undefined
	const fastGlobal = fast
		? config.production?.roleFastModels?.[productionRole]
		: undefined
	const binding =
		stepBinding ??
		fastWork ??
		fastGlobal ??
		work?.[productionRole] ??
		config.production?.roleModels?.[productionRole]
	const bound = model.ok
		? model
		: resolveRoleBinding(
				binding && config.production
					? {
							...config,
							production: {
								...config.production,
								roleModels: {
									...config.production.roleModels,
									[productionRole]: binding,
								},
							},
						}
					: config,
				productionRole,
			)
	const row = buildTextRoleRow(role, bound.slot, bound.resolved, {
		source: bound.source,
		provider: bound.provider,
		modelLabel: bound.modelLabel,
	})
	row.bindingSource = stepBinding
		? 'step'
		: fastWork || (!fastGlobal && work?.[productionRole])
			? 'work'
			: fastGlobal || config.production?.roleModels?.[productionRole]
				? 'global'
				: 'default'
	if (!model.ok) {
		row.fallbackReason = model.reason
		if (!row.problems.length)
			row.problems.push({ role, slot: row.slot, problem: 'vision_required' })
	} else if (model.fallbackFrom) row.fallbackReason = 'slot_unavailable'
	else if (
		typeof binding === 'object' &&
		'providerId' in binding &&
		!model.directRef
	)
		row.fallbackReason = 'binding_unavailable'
	return row
}

function imageRoleRow(config: Config): PreflightRole {
	const resolved = imageModel(config)
	const { source, provider, modelLabel } = sourceOf(config, 'image')
	const problems: PreflightProblem[] = []
	const add = (problem: PreflightProblem['problem']) =>
		problems.push({ problem, role: 'image', slot: 'image' })
	if (invalidEndpointUrl(resolved.baseUrl)) add('missing_url')
	if (!resolved.model.trim()) add('missing_model')
	if (!resolved.apiKey.trim()) add('missing_key')
	return {
		role: 'image',
		slot: 'image',
		source,
		...(provider ? { provider } : {}),
		...(resolved.model.trim()
			? {
					model: {
						id: resolved.model,
						...(modelLabel ? { label: modelLabel } : {}),
					},
				}
			: {}),
		// The image model generates images; input vision is meaningless here.
		vision: false,
		contextWindow: null,
		problems,
	}
}

export function toolProblems(scope: PreflightScope) {
	const problems: PreflightIssue[] = []
	for (const step of scope.steps ?? [])
		for (const capability of step.missingTools ?? [])
			problems.push({
				role: step.role,
				stepId: step.stepId,
				code: 'tool_disabled',
				capability,
				settingRoute: 'settings/crew/' + step.role,
				actions: ['enable_tool'],
			})
	return problems
}

/**
 * The full preflight table: one row per production role (7 crew roles +
 * painterVariant), one per chat connection (5, `chat-`-prefixed), plus the
 * image model. Rows are computed independently even when roles share a slot —
 * consumers group as needed.
 */
export function computePreflight(
	config: Config,
	scope: PreflightScope = {},
): PreflightResult {
	const roles: PreflightRole[] = []
	for (const role of Object.keys(roleModelDefaults) as ProductionRole[]) {
		roles.push(productionRoleRow(config, role, role, scope))
	}
	for (const entry of chatRoleResolutions) {
		roles.push(
			entry.kind === 'slot'
				? textRoleRow(config, entry.role, entry.slot as TextSlot)
				: productionRoleRow(
						config,
						entry.role,
						entry.productionRole as ProductionRole,
						scope,
					),
		)
	}
	roles.push(imageRoleRow(config))
	const steps = (scope.steps ?? []).map((step) => ({
		...productionRoleRow(
			config,
			step.role,
			step.role,
			scope,
			step.modelBinding ?? undefined,
		),
		stepId: step.stepId,
	}))
	const problems: NonNullable<PreflightResult['problems']> = []
	const required = scope.steps
		? [
				...steps,
				...roles.filter((r) => r.role === 'image' && scope.requireImage),
			]
		: roles.filter((r) => !r.role.startsWith('chat-'))
	for (const row of required) {
		for (const issue of row.problems)
			problems.push({
				role: row.role,
				...(row.stepId ? { stepId: row.stepId } : {}),
				code: issue.problem,
				capability:
					row.role === 'image'
						? 'image'
						: issue.problem === 'vision_required'
							? 'vision'
							: 'text',
				settingRoute:
					row.role === 'image'
						? 'settings/models/image'
						: 'settings/crew/' + row.role,
				actions:
					issue.problem === 'vision_required'
						? ['open_connection', 'skip_inspection']
						: ['open_connection'],
			})
	}
	problems.push(...toolProblems(scope))
	return {
		roles,
		steps,
		problems,
		...(scope.planRevision ? { planRevision: scope.planRevision } : {}),
		ok:
			problems.length === 0 &&
			(scope.steps !== undefined || roles.every((r) => !r.problems.length)),
	}
}
