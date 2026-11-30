import type { AgentTool } from '@earendil-works/pi-agent-core'
import { obj, str } from '@earendil-works/pi-schema'
import type { AssetRegistry } from '@novelive/format/model'
import type { Scene } from '@novelive/format/script'
import {
	applyDirectives,
	normalize,
	type SceneShared,
	type StagingOutput,
	stageStateAt,
} from './director-model'
import { type ManifestItem, newPlaybackImages, planArt } from './plan'

type RegistrySummaryEntry = {
	id: string
	type: string
	status: string
	description?: string
	usage?: number
	aliases: readonly string[]
}

export function registrySummary(
	registry: AssetRegistry,
	descriptions: ReadonlyMap<string, string>,
	usage: ReadonlyMap<string, number>,
): RegistrySummaryEntry[] {
	return registry.entries
		.map((entry) => ({
			id: entry.id,
			type: entry.type,
			status: entry.status,
			...(descriptions.get(entry.id)
				? { description: descriptions.get(entry.id) }
				: {}),
			aliases: entry.aliases,
			...(usage.get(entry.id) ? { usage: usage.get(entry.id) } : {}),
		}))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function sceneTools(
	scene: Scene,
	shared: SceneShared,
	accepted: StagingOutput,
): AgentTool<object, unknown>[] {
	const stagedSoFar = () => applyDirectives(scene, accepted.directives)
	const tools: AgentTool<object, unknown>[] = [
		{
			name: 'list_registry',
			label: 'list_registry',
			description:
				'List every registered asset with its type and draw status. Use before requesting any new asset. Does not include assets declared in this chapter — search_assets covers those.',
			parameters: obj({}),
			execute: async () => ({
				content: [
					{
						type: 'text' as const,
						text: JSON.stringify(
							shared.registry.entries.map((entry) => ({
								id: entry.id,
								type: entry.type,
								status: entry.status,
							})),
						),
					},
				],
				details: undefined,
			}),
		},
		{
			name: 'search_assets',
			label: 'search_assets',
			description:
				'Search registered and chapter-declared assets by keyword in id or description. Returns id, type, status, description and usage count. Use it to decide reuse before declaring a new asset.',
			parameters: obj({ query: str() }),
			execute: async (_toolCallId, params) => {
				const query = normalize((params as { query: string }).query)
				const terms = query.split(' ').filter(Boolean)
				const matches = (id: string, description?: string) => {
					const haystack = normalize(`${id} ${description ?? ''}`)
					return terms.every((term) => haystack.includes(term))
				}
				const registered = shared.registry.entries.flatMap((entry) =>
					matches(entry.id, shared.descriptions.get(entry.id))
						? [
								{
									id: entry.id,
									type: entry.type,
									status: entry.status,
									...(shared.descriptions.get(entry.id)
										? { description: shared.descriptions.get(entry.id) }
										: {}),
									usage: shared.chapterUsage.get(entry.id) ?? 0,
									source: 'registry',
								},
							]
						: [],
				)
				const pending = [...shared.declared.entries()].flatMap(([id, item]) =>
					matches(id, item.description)
						? [
								{
									id,
									type: item.kind,
									status: 'declared',
									description: item.description,
									usage: shared.chapterUsage.get(id) ?? 0,
									source: 'manifest',
								},
							]
						: [],
				)
				const result = [...registered, ...pending]
				return {
					content: [
						{
							type: 'text' as const,
							text: result.length
								? JSON.stringify(result)
								: `No assets match ${JSON.stringify(query)}. Registered asset ids: ${shared.registry.entries.map((entry) => entry.id).join(', ') || '(none)'}`,
						},
					],
					details: undefined,
				}
			},
		},
		{
			name: 'stage_state',
			label: 'stage_state',
			description:
				'Show the background and on-stage cast in effect at a line of this scene, given the directives already submitted. Pass a line id from the scene, or "" for the scene opening.',
			parameters: obj({ lineId: str() }),
			execute: async (_toolCallId, params) => {
				const lineId = (params as { lineId: string }).lineId
				const staged = stagedSoFar()
				const state = stageStateAt(staged, lineId)
				if (!state)
					return {
						isError: true,
						content: [
							{
								type: 'text' as const,
								text: `Line id ${JSON.stringify(lineId)} is not part of this scene. Available: ${staged.lines.flatMap((line) => (line.type !== 'action' && line.id ? [line.id] : [])).join(', ')}, or "" for the scene opening.`,
							},
						],
						details: undefined,
					}
				return {
					content: [{ type: 'text' as const, text: JSON.stringify(state) }],
					details: undefined,
				}
			},
		},
	]
	if (shared.imageBudget) {
		const budget = shared.imageBudget
		tools.push({
			name: 'budget_status',
			label: 'budget_status',
			description:
				'Report how many new provider images the chapter currently plans against its hard image limit, given the assets declared in this scene so far. Use it before requesting a new CG, variant or expression.',
			parameters: obj({}),
			execute: async () => {
				const items: ManifestItem[] = accepted.newAssets.map(
					({ id, kind, description }) => ({ id, kind, description }),
				)
				const plan = planArt(
					items,
					shared.bible,
					shared.registry,
					shared.mergesSoFar(),
				)
				// Scene-level compiles can never satisfy chapter-wide source
				// coverage, so references come straight from the staged action
				// lines — no compiler involvement.
				const references = new Set(
					stagedSoFar().lines.flatMap((line) =>
						line.type === 'action' &&
						typeof line.args.asset === 'string' &&
						line.args.asset !== 'none'
							? [line.args.asset]
							: [],
					),
				)
				const fresh = newPlaybackImages(plan, references, budget)
				const tally = { planned: fresh.length, ids: fresh }
				return {
					content: [
						{
							type: 'text',
							text: JSON.stringify({
								limit: budget.limit,
								plannedNewImages: tally.planned,
								remaining: budget.limit - tally.planned,
								...(tally.planned > budget.limit
									? { overBudget: tally.ids }
									: {}),
							}),
						},
					],
					details: undefined,
				}
			},
		})
	}
	return tools
}
