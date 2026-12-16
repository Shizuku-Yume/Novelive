import {
	arr,
	bool,
	int,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { thinkingLevelSchema } from './settings'

/**
 * Preflight: the effective model binding of every production role, chat role
 * and the image model, resolved through the same paths production and chat
 * actually use. Pure machine data — the UI localizes problems and role names.
 *
 * Contract note: this module is the single source of truth for the preflight
 * table shape; `contract/index.ts` re-exports the schema types. See
 * evidence/task04/contract.md for the cross-slice agreement.
 */

// Machine problem codes; each problem instance carries its role/slot so the
// settings deep link can open the exact role. Never localize here.
export const preflightProblemKinds = [
	'missing_model',
	'missing_key',
	'missing_url',
	'missing_context',
	'vision_required',
] as const
export type PreflightProblemKind = (typeof preflightProblemKinds)[number]

export const preflightSlots = [
	'fast',
	'main',
	'writing',
	'visual',
	'image',
] as const
export type PreflightSlot = (typeof preflightSlots)[number]

export const preflightProblemSchema = obj({
	problem: oneOf(preflightProblemKinds),
	role: str(),
	slot: oneOf(preflightSlots),
})
export type PreflightProblem = Static<typeof preflightProblemSchema>

export const preflightRoleSchema = obj({
	bindingSource: opt(oneOf(['step', 'work', 'global', 'default'])),
	fallbackReason: opt(str()),
	stepId: opt(str()),
	// Production roles come from `roleModelDefaults`; chat roles carry a
	// `chat-` prefix ('chat-main'|'chat-fast'|'chat-archivist'|'chat-director'|
	// 'chat-reviewer'); the image model is the literal role 'image'.
	role: str(),
	slot: oneOf(preflightSlots),
	// 'provider': assignments[slot] resolved to a provider model.
	// 'legacy': the legacy models.<slot> block (incl. inheritFast merge)
	// supplies the connection. 'unassigned': neither does.
	source: oneOf(['provider', 'legacy', 'unassigned']),
	provider: opt(obj({ id: str(), name: str() })),
	model: opt(obj({ id: str(), label: opt(str()) })),
	vision: bool(),
	// null = unknown (nothing configured and no catalog entry).
	contextWindow: nullable(int({ minimum: 4096 })),
	maxOutputTokens: opt(int({ minimum: 1 })),
	thinkingLevel: opt(thinkingLevelSchema),
	problems: arr(preflightProblemSchema),
})
export type PreflightRole = Static<typeof preflightRoleSchema>

export const preflightIssueSchema = obj({
	role: str(),
	stepId: opt(str()),
	capability: str(),
	code: str(),
	settingRoute: str(),
	actions: arr(str()),
})
export type PreflightIssue = Static<typeof preflightIssueSchema>
export const preflightResultSchema = obj({
	planRevision: opt(str()),
	steps: opt(arr(preflightRoleSchema)),
	problems: opt(arr(preflightIssueSchema)),
	roles: arr(preflightRoleSchema),
	// Scoped checks only block on the effective production steps; the global table reports every role.
	ok: bool(),
})
export type PreflightResult = Static<typeof preflightResultSchema>

// The roles preflight covers beyond the production roles of
// `roleModelDefaults`: the chat pipeline's connections, named after the
// resolution call sites in chat/project.ts. Each entry maps the wire role id
// to the actual resolution (either a raw text slot or a production role the
// chat reuses).
export const chatRoleResolutions = [
	{ role: 'chat-main', kind: 'slot', slot: 'main' },
	{ role: 'chat-fast', kind: 'slot', slot: 'fast' },
	{ role: 'chat-archivist', kind: 'role', productionRole: 'archivist' },
	{ role: 'chat-director', kind: 'role', productionRole: 'director' },
	{ role: 'chat-reviewer', kind: 'role', productionRole: 'reviewer' },
] as const

// Structured invalid-config problem thrown by buildTextModel and role
// resolution instead of English sentences (CFG-5). The message crossing the
// command boundary is a machine string — see `formatInvalidConfigMessage` —
// because the wire transport only carries `{code, message}`.
export type InvalidConfigProblem = {
	problem: PreflightProblemKind
	role?: string
	slot?: PreflightSlot
}

export class InvalidConfigError extends Error {
	readonly code: 'invalid_config' | 'vision_unsupported'
	readonly problem: PreflightProblemKind
	readonly role?: string
	readonly slot?: PreflightSlot

	constructor(
		problem: InvalidConfigProblem,
		code: 'invalid_config' | 'vision_unsupported' = 'invalid_config',
	) {
		super(formatInvalidConfigMessage(problem, code))
		this.code = code
		this.problem = problem.problem
		if (problem.role !== undefined) this.role = problem.role
		if (problem.slot !== undefined) this.slot = problem.slot
	}
}

/**
 * The machine-string encoding of a structured invalid-config problem:
 * fixed key=value segments joined by ':' —
 * `<code>:problem=<problem>:role=<role|->:slot=<slot|->`. Position never
 * carries meaning, so a slot without a role (or either absent) round-trips
 * exactly. A role or slot containing '=' or ':' is rejected at encode time
 * rather than smuggled through lossy; real ids come from `roleModelDefaults`
 * keys or the fixed chat-role list and never hit that guard. The UI parses
 * this pattern in format/errors.ts and renders localized copy naming the role.
 */
const invalidConfigWire =
	/^([a-z_]+):problem=([a-z_]+):role=([^:]*):slot=([^:]*)$/

function assertWireSafe(value: string): void {
	if (value.includes(':') || value.includes('='))
		throw new Error(
			`invalid_config role ids cannot contain ':' or '=': ${value}`,
		)
}

export function formatInvalidConfigMessage(
	problem: InvalidConfigProblem,
	code: 'invalid_config' | 'vision_unsupported' = 'invalid_config',
) {
	// Slot values are the fixed PreflightSlot enum and can never contain a
	// separator; only the free-form role id needs the guard.
	if (problem.role !== undefined) assertWireSafe(problem.role)
	return [
		`${code}:problem=${problem.problem}`,
		`role=${problem.role ?? '-'}`,
		`slot=${problem.slot ?? '-'}`,
	].join(':')
}

/** Inverse of `formatInvalidConfigMessage`; undefined when not machine-shaped. */
export function parseInvalidConfigMessage(
	message: string,
): InvalidConfigProblem | undefined {
	const match = invalidConfigWire.exec(message)
	if (!match) return undefined
	const [, code, problem, role, slot] = match
	if (code !== 'invalid_config' && code !== 'vision_unsupported')
		return undefined
	if (
		problem !== 'missing_model' &&
		problem !== 'missing_key' &&
		problem !== 'missing_url' &&
		problem !== 'missing_context' &&
		problem !== 'vision_required'
	)
		return undefined
	if (
		slot !== '-' &&
		slot !== 'fast' &&
		slot !== 'main' &&
		slot !== 'writing' &&
		slot !== 'visual' &&
		slot !== 'image'
	)
		return undefined
	return {
		problem,
		...(role !== '-' && role !== '' ? { role } : {}),
		...(slot !== '-' ? { slot: slot as PreflightSlot } : {}),
	}
}

/**
 * The one URL-validity rule both `buildTextModel` and the preflight table
 * apply: parseable as a URL, http(s), and carrying no embedded credentials.
 * Exported so the model layer and the pure check never drift apart.
 */
export function invalidEndpointUrl(baseUrl: string): boolean {
	let url: URL
	try {
		url = new URL(baseUrl)
	} catch {
		return true
	}
	return (
		!['http:', 'https:'].includes(url.protocol) ||
		Boolean(url.username) ||
		Boolean(url.password)
	)
}

/**
 * Ordered connection problems exactly as `buildTextModel` would hit them:
 * endpoint first, then model/key, then context. Pure check over the resolved
 * connection fields; vision is role-dependent and therefore not judged here.
 */
export function connectionProblems(connection: {
	baseUrl: string
	model: string
	apiKey: string
	contextWindow: number | null
}): PreflightProblemKind[] {
	const problems: PreflightProblemKind[] = []
	if (invalidEndpointUrl(connection.baseUrl)) problems.push('missing_url')
	if (!connection.model.trim()) problems.push('missing_model')
	if (!connection.apiKey.trim()) problems.push('missing_key')
	if (
		connection.contextWindow === null ||
		!Number.isSafeInteger(connection.contextWindow)
	)
		problems.push('missing_context')
	return problems
}
