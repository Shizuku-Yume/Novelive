import type { Diagnostic } from '@novelive/format/script'

export { applyReplacements } from '../../config/replacements.js'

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

/** Render diagnostics for the model: line, code, message and the fix hint, nothing else. */
export function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
	return diagnostics
		.map(
			({ line, col, code, message, hint }) =>
				`line ${line}:${col} ${code}: ${message} — ${hint}`,
		)
		.join('\n')
}
