import { catalogCapabilities } from '../models/text/index.js'
import {
	chatRoleResolutions,
	connectionProblems,
	invalidEndpointUrl,
	type PreflightProblem,
	type PreflightResult,
	type PreflightRole,
	type PreflightSlot,
} from './preflight'
import {
	findProviderModel,
	imageModel,
	type ResolvedTextModel,
	resolveRoleBinding,
	textModel,
	visionRoles,
} from './resolve'
import {
	type Config,
	type ProductionRole,
	roleModelDefaults,
	type TextSlot,
} from './schema'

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
	const catalog = catalogCapabilities(resolved)
	const contextWindow = resolved.contextWindow ?? catalog?.contextWindow ?? null
	const effectiveContext =
		contextWindow !== null && Number.isSafeInteger(contextWindow)
			? contextWindow
			: null
	// Vision the wire reports is the connection capability: explicit
	// declaration wins; absent one, the catalog entry is the only honest
	// source (legacy visual slot implies vision by construction of textModel).
	const vision = resolved.vision === true || catalog?.vision === true
	const problems = textProblems(role, slot, resolved, effectiveContext)
	// vision_required 只在连接本身可用时才有意义：连模型/密钥都没有的角色，
	// 「不支持识图」是噪音；真正的阻塞是缺失的连接字段。
	if (
		visionRoles[role] &&
		resolved.vision !== true &&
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
		contextWindow: effectiveContext as PreflightRole['contextWindow'],
		problems,
	}
}

function textRoleRow(
	config: Config,
	role: string,
	slot: TextSlot,
): PreflightRole {
	return buildTextRoleRow(
		role,
		slot,
		textModel(config, slot),
		sourceOf(config, slot),
	)
}

function productionRoleRow(
	config: Config,
	role: string,
	productionRole: ProductionRole,
): PreflightRole {
	const bound = resolveRoleBinding(config, productionRole)
	return buildTextRoleRow(role, bound.slot, bound.resolved, {
		source: bound.source,
		provider: bound.provider,
		modelLabel: bound.modelLabel,
	})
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

/**
 * The full preflight table: one row per production role (10), one per chat
 * connection (5, `chat-`-prefixed), plus the image model. Rows are computed
 * independently even when roles share a slot — consumers group as needed.
 */
export function computePreflight(config: Config): PreflightResult {
	const roles: PreflightRole[] = []
	for (const role of Object.keys(roleModelDefaults) as ProductionRole[]) {
		roles.push(productionRoleRow(config, role, role))
	}
	for (const entry of chatRoleResolutions) {
		roles.push(
			entry.kind === 'slot'
				? textRoleRow(config, entry.role, entry.slot as TextSlot)
				: productionRoleRow(
						config,
						entry.role,
						entry.productionRole as ProductionRole,
					),
		)
	}
	roles.push(imageRoleRow(config))
	return { roles, ok: roles.every((row) => row.problems.length === 0) }
}
