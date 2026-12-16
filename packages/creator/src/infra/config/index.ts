import type { WriterReplacement } from '../../contract/config-schema'

export { parseImportedRegexRules } from './import-regex'
export { EMBEDDED_ROLE_PROMPTS } from './prompts-embedded'

/** Compile a writer-preset output replacement rule into a `RegExp`. */
function compileReplacementRegex(
	rule: Pick<WriterReplacement, 'find' | 'flags'>,
): RegExp {
	return new RegExp(rule.find, rule.flags ?? 'g')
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

export * from './role-model'
