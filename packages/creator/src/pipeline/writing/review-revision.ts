import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import type { CompileOptions } from '@novelive/format/script'
import { compileScript } from '@novelive/format/script'
import type { AgentSpec, Verdict } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import { applyReplacements, formatDiagnostics } from './nvs.js'

/**
 * Revision spec (writer): line-anchored edits covering blocker/major findings
 * only. The finish verifier rejects malformed or conflicting edits and
 * preflights the patched scene through compile before the edit batch is
 * accepted; `applyRevisionEdits` applies the anchors deterministically.
 */

const revisionOutputSchema = obj({
	edits: arr(
		obj({
			op: oneOf(['replace', 'insertAfter', 'delete'] as const),
			lineId: str({ minLength: 1 }),
			nvs: opt(str()),
			issueIds: arr(str()),
		}),
	),
	// The verifier replaces a fully applied edit set with the patched scene
	// text; the accepted output — and therefore the journaled result — carries
	// it, so the schema must admit it.
	patch: opt(str()),
})
export type RevisionEdit = {
	op: 'replace' | 'insertAfter' | 'delete'
	lineId: string
	nvs?: string
	issueIds: string[]
}
export type RevisionOutput = { edits: RevisionEdit[] }
export type VerifiedRevisionOutput = RevisionOutput & { patch?: string }

type RevisionPresetInput = {
	temperature?: number
	topP?: number
	maxTokens?: number
	replacements: readonly { find: string; replace: string }[]
}

export type RevisionInput = {
	language: string
	sceneText: string
	sourceText: string
	issues: readonly {
		id: string
		category: string
		severity: string
		lineIds: readonly string[]
		problem: string
		suggestedFix?: string
	}[]
	lineIds: readonly string[]
	preset?: RevisionPresetInput
	script: Omit<CompileOptions, 'makeId' | 'speakers' | 'customMarks'> & {
		speakers: string[]
		customMarks?: string[]
	}
}

const revisePrompt = loadPrompt('writing.revise-scene')

export function revisionSpec(
	outputTokens: number | undefined,
): Omit<AgentSpec<RevisionInput, VerifiedRevisionOutput>, 'scope'> {
	return {
		prompt: revisePrompt.ref,
		role: 'writing',
		finishTool: {
			name: 'submit_revision',
			description:
				'Submit the line-anchored edits that fix the review findings, covering every finding.',
		},
		system: (input) => [
			{
				title: 'role',
				body: revisePrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Scene source paragraphs:\n${input.sourceText}`,
					`Draft scene script to repair (line ids as #xxxx suffixes):\n${input.sceneText}`,
					`Review findings to fix:\n${input.issues
						.map(
							(issue) =>
								`- ${issue.id} [${issue.category}/${issue.severity}] lines ${issue.lineIds.map((id) => `#${id}`).join(' ') || '(omission)'}: ${issue.problem}` +
								(issue.suggestedFix
									? ` Suggested fix: ${issue.suggestedFix}`
									: ''),
						)
						.join('\n')}`,
				].join('\n\n'),
			},
		],
		task: () =>
			'Repair exactly what the findings demand and submit the line edits through the submit_revision tool.',
		tools: [],
		output: revisionOutputSchema,
		verifierVersion: '1',
		verify: verifyRevision,
		submissionMode: 'atomic',
		budget: { turns: 2, softAt: 1, ...(outputTokens ? { outputTokens } : {}) },
		onExhausted: 'escalate',
	}
}

function verifyRevision(
	output: RevisionOutput,
	input: RevisionInput,
): Verdict<VerifiedRevisionOutput> {
	const lines = new Set(input.lineIds)
	const issueIds = new Set(input.issues.map(({ id }) => id))
	const anchors = new Map<string, Set<RevisionEdit['op']>>()
	const problems: string[] = []
	const reject = (reason: string) => ({
		accepted: { edits: [] },
		rejected: [
			{
				item: output.edits,
				pointer: '/edits',
				reason,
			},
		],
	})
	for (const [
		index,
		{ lineId, op, nvs, issueIds: referenced },
	] of output.edits.entries()) {
		const pointer = `/edits/${index}`
		if (!lines.has(lineId))
			problems.push(
				`${pointer}: lineId #${lineId} is not a line of the draft scene`,
			)
		const ops = anchors.get(lineId) ?? new Set<RevisionEdit['op']>()
		if (ops.has(op) || ops.has('delete') || (op === 'delete' && ops.size > 0))
			problems.push(
				`${pointer}: conflicting edits for lineId #${lineId}; combine into one edit or pair one replace with one insertAfter`,
			)
		ops.add(op)
		anchors.set(lineId, ops)
		if (op !== 'delete' && !nvs?.trim())
			problems.push(
				`${pointer}: ${op} edits must carry the new NVS text in nvs`,
			)
		const unknownIssues = referenced.filter((id) => !issueIds.has(id))
		if (unknownIssues.length)
			problems.push(
				`${pointer}: unknown issue ids: ${unknownIssues.join(', ')}`,
			)
		if (!referenced.length)
			problems.push(
				`${pointer}: every edit must reference at least one finding in issueIds`,
			)
	}
	if (problems.length) return reject(problems.join('\n'))
	if (!output.edits.length) return reject('Submit at least one edit.')
	const patched = applyRevisionEdits(
		input.sceneText,
		output.edits.map((edit) =>
			edit.nvs === undefined
				? edit
				: {
						...edit,
						nvs: applyReplacements(edit.nvs, input.preset?.replacements ?? []),
					},
		),
	)
	// Preflight with local IDs; only the chosen patch uses the real allocator.
	let nextId = 0
	const trial = compileScript(patched, {
		...input.script,
		makeId: (bytes) => (nextId++).toString(16).padStart(bytes * 2, '0'),
	})
	if (!trial.ok) {
		const errors = trial.diagnostics.filter(({ code }) => code.startsWith('E_'))
		return reject(
			`The patched scene does not compile:\n${formatDiagnostics(errors)}`,
		)
	}
	if (trial.scenes.length !== 1)
		return reject('The patched draft must contain exactly one scene.')
	return { accepted: { edits: [], patch: patched }, rejected: [] }
}

const lineIdSuffix = / #([0-9a-f]{4})\s*$/

/**
 * Apply line-anchored edits to one scene's NVS text. Anchor positions are the
 * `#xxxx` suffixes of text lines; replacement/inserted lines never carry an id
 * (compile allocates fresh ones). The scene/source header is preserved
 * verbatim, so source coverage and staging commands untouched by any edit keep
 * their positions.
 */
export function applyRevisionEdits(
	sceneText: string,
	edits: readonly RevisionEdit[],
): string {
	const raw = sceneText.trimEnd().split('\n')
	const headerEnd = raw.findIndex((line) => /^\s*source\s/.test(line))
	const header = raw.slice(0, headerEnd + 1)
	const body = raw.slice(headerEnd + 1).filter((line) => line.trim().length > 0)
	const byId = new Map(
		body.flatMap((line, index) => {
			const match = lineIdSuffix.exec(line)
			return match ? ([[match[1], index]] as const) : []
		}),
	)
	// Apply in descending anchor order so positions never shift under earlier
	// edits of the same batch.
	const ordered = [...edits]
		.map((edit) => ({ edit, index: byId.get(edit.lineId) }))
		.filter(
			(entry): entry is { edit: RevisionEdit; index: number } =>
				entry.index !== undefined,
		)
		.sort((a, b) => b.index - a.index)
	for (const { edit, index } of ordered) {
		switch (edit.op) {
			case 'replace':
				body.splice(index, 1, edit.nvs?.trimEnd() ?? '')
				break
			case 'insertAfter':
				body.splice(index + 1, 0, edit.nvs?.trimEnd() ?? '')
				break
			case 'delete':
				body.splice(index, 1)
				break
		}
	}
	return [...header, '', ...body].join('\n').trimEnd()
}
