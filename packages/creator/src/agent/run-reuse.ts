import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { CoercingValidator } from '@earendil-works/pi-schema'
import { type ToolRead, toolResultDigest } from './journal.js'
import type { AgentSpec, InputLike } from './kernel-types.js'
import { errorContent } from './kernel-types.js'

/**
 * Replay a finished run's read-only tool calls against current state. Its
 * result may be reused only when every read still returns exactly what the
 * run saw; unverifiable reads (`undefined`) never match. A tool that throws
 * during replay propagates that exception: the read-outcome mismatch is a
 * cache miss, but a failing tool is a real error the run must surface.
 */
export async function readsUnchanged(
	reads: readonly ToolRead[] | undefined,
	tools: readonly AgentTool<object, unknown>[],
	signal?: AbortSignal,
): Promise<boolean> {
	if (reads === undefined) return false
	const matches = await Promise.all(
		reads.map(async (read, index) => {
			const tool = tools.find(({ name }) => name === read.tool)
			if (!tool) return false
			const result = await tool.execute(
				`reuse-check-${index}`,
				read.args as never,
				signal,
			)
			return (
				toolResultDigest(result.content ?? [], result.isError === true) ===
				read.digest
			)
		}),
	)
	return matches.every(Boolean)
}

/**
 * Validate a journaled result against the CURRENT output contract. Returns
 * true only when the stored value still passes; verifier exceptions
 * propagate — a rejection is a cache miss, a broken verifier is a run error.
 *
 * What revalidates on a hit:
 * - the freshly compiled schema parse, always: a shape the current schema
 *   rejects is never a valid reuse. Schema drift small enough to keep the
 *   contract fingerprint stable is still caught here;
 * - `verifyReadEvidence`, always: its verdict is total (citations must be
 *   backed by evidence the run actually saw — the documented purpose for
 *   both new submissions and reuse).
 *
 * `verify` deliberately does NOT re-run: it is a per-submission pipeline,
 * not a total output predicate. Verifiers may transform what they accept
 * (the review pipeline replaces applied edits with the patched scene text)
 * or reject content a partial result legitimately carries, so no verdict
 * over the stored output can reproduce the original acceptance. Semantic
 * verify changes instead invalidate reuse through `AgentSpec.verifierVersion`
 * in the input hash.
 */
export function reusedResultStillValid<I extends InputLike, O>(
	result: O,
	spec: Pick<AgentSpec<I, O>, 'verifyReadEvidence'>,
	validator: CoercingValidator<O>,
	evidenceIds: ReadonlySet<string>,
): boolean {
	const parsed = validator.parse(result)
	if (!parsed.ok) return false
	if (
		spec.verifyReadEvidence &&
		spec.verifyReadEvidence(parsed.value, evidenceIds).rejected.length > 0
	)
		return false
	return true
}

/**
 * Wrap read tools so opted-in reads are fingerprinted into their tool_result
 * events; a later reuse can confirm the project state this run saw has not
 * changed.
 */
export function wrapReadTools(
	tools: readonly AgentTool<object, unknown>[],
	verifyReadsOnReuse: boolean | undefined,
	reads: () => Map<string, ToolRead>,
): AgentTool<object, unknown>[] {
	if (!verifyReadsOnReuse) return [...tools]
	return tools.map(
		(tool): AgentTool<object, unknown> => ({
			...tool,
			execute: async (toolCallId, params, signal, onUpdate) => {
				const read = (digest: string) =>
					reads().set(toolCallId, {
						tool: tool.name,
						args: params as InputLike,
						digest,
					})
				try {
					const result = await tool.execute(
						toolCallId,
						params,
						signal,
						onUpdate,
					)
					read(toolResultDigest(result.content ?? [], result.isError === true))
					return result
				} catch (error) {
					read(toolResultDigest(errorContent(error), true))
					throw error
				}
			},
		}),
	)
}
