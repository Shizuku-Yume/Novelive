import type { Diagnostic } from '@novelive/format/script'

/**
 * Shared NVS helpers of the writer pipeline: deterministic output cleanup,
 * writer-preset replacements, and compile diagnostics formatting.
 */
/** Strip transport decoration the model tends to add: BOM, CRLF, one outer markdown fence. */
export function cleanNvsOutput(text: string): string {
	return text
		.replace(/^﻿/, '')
		.replace(/\r\n?/g, '\n')
		.trim()
		.replace(/^```(?:nvs|text|txt)?[^\S\n]*\n([\s\S]*?)\n```$/i, '$1')
}

/**
 * Writer-preset output replacement rules, applied in order, before compile
 * (spec §4.3: replacements 在编译前对模型输出做确定性替换). Literal substring
 * replacement — the preset editor documents them as plain find/replace rows.
 */
export function applyReplacements(
	text: string,
	replacements: readonly { find: string; replace: string }[],
): string {
	let result = text
	for (const { find, replace } of replacements) {
		if (!find) continue
		result = result.split(find).join(replace)
	}
	return result
}

/** Render diagnostics for the model: line, code, message and the fix hint, nothing else. */
export function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
	return diagnostics
		.map(
			({ line, col, code, message, hint }) =>
				`line ${line}:${col} ${code}: ${message} — ${hint}`,
		)
		.join('\n')
}
