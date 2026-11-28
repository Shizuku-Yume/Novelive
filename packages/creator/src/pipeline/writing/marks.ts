import {
	builtInMarks,
	namePattern,
} from '../../../../format/src/script/grammar'

export type ProposedMark = { name: string; css: string; perChar: boolean }

const reserved = new Set<string>([...builtInMarks, 'ruby', 'wait', 'speed'])
const unsafeCss =
	/[{}@\\<>]|\/\*|\b(?:url|src|(?:-webkit-)?image-set|image|expression|paint)\s*\(/i

/**
 * Validate one proposed text-effect mark against the same rules the old
 * `@propose-mark` line parser enforced: unreserved lowercase tag name, a
 * declaration-list CSS body without selectors, at-rules or external
 * resources, and no duplicates of marks the work already registered.
 * Returns the rejection reason, or undefined when the proposal is legal.
 */
export function validateProposedMark(
	mark: ProposedMark,
	registered: readonly string[],
): string | undefined {
	const { name, css } = mark
	if (!namePattern.test(name))
		return `invalid mark name "${name}"; use lowercase letters, digits, hyphens or underscores, starting with a letter`
	if (reserved.has(name))
		return `"${name}" is a built-in or reserved mark; propose only genuinely new effects`
	if (registered.includes(name))
		return `"${name}" is already registered; use it directly in the NVS instead of proposing it`
	if (!css.trim())
		return 'the css declaration list is empty; propose real visual effect declarations'
	if (unsafeCss.test(css))
		return 'the css contains selectors, at-rules, external resources or otherwise unsafe content; write a plain declaration list only'
	if (
		!css
			.trim()
			.split(';')
			.every(
				(declaration) =>
					!declaration.trim() ||
					/^[-a-z][\w-]*\s*:\s*\S/i.test(declaration.trim()),
			)
	)
		return 'the css is not a declaration list; write `property: value` entries separated by semicolons'
	return undefined
}
