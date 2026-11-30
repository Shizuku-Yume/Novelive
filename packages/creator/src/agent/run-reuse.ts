import type { AgentTool } from '@earendil-works/pi-agent-core'
import { type ToolRead, toolResultDigest } from './journal.js'
import type { AgentSpec, InputLike } from './kernel-types.js'
import { errorContent } from './kernel-types.js'

/**
 * Replay a finished run's read-only tool calls against current state. Its
 * result may be reused only when every read still returns exactly what the
 * run saw; unverifiable reads (`undefined`) never match.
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
			let digest: string
			try {
				const result = await tool.execute(
					`reuse-check-${index}`,
					read.args as never,
					signal,
				)
				digest = toolResultDigest(result.content ?? [], result.isError === true)
			} catch (error) {
				digest = toolResultDigest(errorContent(error), true)
			}
			return digest === read.digest
		}),
	)
	return matches.every(Boolean)
}

export function cachedEvidenceIsValid<O>(
	output: O,
	verify: NonNullable<AgentSpec<InputLike, O>['verifyReadEvidence']>,
	evidenceIds: ReadonlySet<string>,
): boolean {
	try {
		return verify(output, evidenceIds).rejected.length === 0
	} catch {
		return false
	}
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
