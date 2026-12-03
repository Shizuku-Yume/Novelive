import type { WriterReplacement } from './schema'

const regexFlagsPattern = /^[dgimsuvy]*$/

/**
 * Parse a regex string that may be written in `/pattern/flags` literal form
 * (as exported by SillyTavern regex scripts) or as a raw regex pattern.
 */
export function parseRegexLiteral(raw: string): {
	find: string
	flags: string
} {
	if (raw.startsWith('/')) {
		const lastSlash = raw.lastIndexOf('/')
		if (lastSlash > 0) {
			const flags = raw.slice(lastSlash + 1)
			if (regexFlagsPattern.test(flags)) {
				return { find: raw.slice(1, lastSlash), flags }
			}
		}
	}
	return { find: raw, flags: 'g' }
}

/** Compile a writer-preset output replacement rule into a `RegExp`. */
export function compileReplacementRegex(
	rule: Pick<WriterReplacement, 'find' | 'flags'>,
): RegExp {
	return new RegExp(rule.find, rule.flags ?? 'g')
}

/**
 * Validate a regex pattern and optional flags string.
 * Returns `null` when valid, or the error reason when invalid.
 */
export function validateReplacementRegex(
	find: string,
	flags?: string,
): string | null {
	if (!find) return 'Pattern must not be empty'
	const effectiveFlags = flags ?? 'g'
	if (!regexFlagsPattern.test(effectiveFlags))
		return `Invalid regex flags: ${effectiveFlags}`
	try {
		new RegExp(find, effectiveFlags)
		return null
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
}

/**
 * Writer-preset output post-processing regex rules, applied in order to model
 * output right before NVS compile. Never run against prompts or context, so
 * prompt caches stay intact.
 */
export function applyReplacements(
	text: string,
	replacements: readonly WriterReplacement[],
): string {
	let result = text
	for (const rule of replacements) {
		if (rule.enabled === false || !rule.find) continue
		let regex: RegExp
		try {
			regex = compileReplacementRegex(rule)
		} catch {
			continue
		}
		result = result.replace(regex, rule.replace)
	}
	return result
}

export type ImportRegexError = 'invalid_json' | 'unrecognized_format'

export type ImportRegexResult =
	| {
			ok: true
			rules: WriterReplacement[]
			skippedContext: number
			skippedInvalid: number
	  }
	| {
			ok: false
			error: ImportRegexError
	  }

interface ImportedRuleObject {
	regex_scripts?: unknown
	extensions?: { regex_scripts?: unknown }
	data?: { extensions?: { regex_scripts?: unknown } }
	replacements?: unknown
	scriptName?: unknown
	name?: unknown
	findRegex?: unknown
	find?: unknown
	pattern?: unknown
	flags?: unknown
	replaceString?: unknown
	replace?: unknown
	placement?: unknown
	promptOnly?: unknown
	markdownOnly?: unknown
	disabled?: unknown
	enabled?: unknown
}

function asObject(value: unknown): ImportedRuleObject | undefined {
	if (typeof value === 'object' && value !== null && !Array.isArray(value))
		return value as ImportedRuleObject
	return undefined
}

function extractRuleCandidates(parsed: unknown): unknown[] | undefined {
	if (Array.isArray(parsed)) return parsed
	const obj = asObject(parsed)
	if (!obj) return undefined
	if (Array.isArray(obj.regex_scripts)) return obj.regex_scripts
	const ext = asObject(obj.extensions)
	if (ext && Array.isArray(ext.regex_scripts)) return ext.regex_scripts
	const data = asObject(obj.data)
	const dataExt = asObject(data?.extensions)
	if (dataExt && Array.isArray(dataExt.regex_scripts))
		return dataExt.regex_scripts
	if (Array.isArray(obj.replacements)) return obj.replacements
	if (
		typeof obj.findRegex === 'string' ||
		typeof obj.find === 'string' ||
		typeof obj.pattern === 'string'
	)
		return [obj]
	return undefined
}

const sillyTavernAiOutputPlacement = 2

/**
 * Parse imported regex rules from JSON text.
 * Supports:
 * - SillyTavern single regex script JSON (`{ scriptName, findRegex, replaceString, placement, disabled, ... }`)
 * - SillyTavern regex script arrays or character/preset bundles (`regex_scripts`, `extensions.regex_scripts`)
 * - Novelive / generic regex rule objects or arrays (`{ name?, find|pattern, flags?, replace, enabled? }`)
 *
 * Rules scoped only to prompt/context rewriting (`promptOnly` without display
 * post-processing, or `placement` excluding AI output `2`) are skipped so
 * imported presets never rewrite LLM context or break prompt caching.
 */
export function parseImportedRegexRules(jsonText: string): ImportRegexResult {
	let parsed: unknown
	try {
		parsed = JSON.parse(jsonText)
	} catch {
		return { ok: false, error: 'invalid_json' }
	}
	const candidates = extractRuleCandidates(parsed)
	if (!candidates) return { ok: false, error: 'unrecognized_format' }

	const rules: WriterReplacement[] = []
	let skippedContext = 0
	let skippedInvalid = 0

	for (const rawItem of candidates) {
		const item = asObject(rawItem)
		if (!item) {
			skippedInvalid++
			continue
		}
		const isSillyTavern =
			'findRegex' in item ||
			'placement' in item ||
			'promptOnly' in item ||
			'replaceString' in item
		if (isSillyTavern) {
			if (item.promptOnly === true && item.markdownOnly !== true) {
				skippedContext++
				continue
			}
			if (
				Array.isArray(item.placement) &&
				item.placement.length > 0 &&
				!item.placement.includes(sillyTavernAiOutputPlacement)
			) {
				skippedContext++
				continue
			}
		}

		let find: string
		let flags: string
		if (typeof item.findRegex === 'string') {
			const literal = parseRegexLiteral(item.findRegex)
			find = literal.find
			flags = typeof item.flags === 'string' ? item.flags : literal.flags
		} else if (typeof item.find === 'string') {
			find = item.find
			flags = typeof item.flags === 'string' ? item.flags : 'g'
		} else if (typeof item.pattern === 'string') {
			find = item.pattern
			flags = typeof item.flags === 'string' ? item.flags : 'g'
		} else {
			skippedInvalid++
			continue
		}

		if (!find || validateReplacementRegex(find, flags) !== null) {
			skippedInvalid++
			continue
		}

		const rawReplace =
			typeof item.replaceString === 'string'
				? item.replaceString
				: typeof item.replace === 'string'
					? item.replace
					: ''
		const replace =
			'replaceString' in item
				? rawReplace.replaceAll('{{match}}', () => '$&')
				: rawReplace

		const rawName =
			typeof item.scriptName === 'string'
				? item.scriptName
				: typeof item.name === 'string'
					? item.name
					: ''
		const name = rawName.trim() || undefined

		const enabled =
			typeof item.disabled === 'boolean'
				? !item.disabled
				: typeof item.enabled === 'boolean'
					? item.enabled
					: true

		rules.push({
			...(name ? { name } : {}),
			find,
			flags,
			replace,
			...(enabled ? {} : { enabled: false }),
		})
	}

	return { ok: true, rules, skippedContext, skippedInvalid }
}
