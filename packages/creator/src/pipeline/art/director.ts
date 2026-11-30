import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
	arr,
	map,
	num,
	obj,
	oneOf,
	opt,
	str,
	union,
} from '@earendil-works/pi-schema'
import { type AssetRegistry, assetId } from '@novelive/format/model'
import {
	assignScriptIds,
	compileScript,
	formatScript,
	parseScript,
	type Scene,
	type ScriptLine,
	type StageAction,
} from '@novelive/format/script'
import { actionSpec } from '../../../../format/src/script/grammar'
import {
	type AgentContext,
	type AgentSpec,
	type InputLike,
	type LoadedPrompt,
	loadPrompt,
	pool,
	type RunExecution,
	runAgent,
} from '../../agent/index.js'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../../models/text'
import { usagePhase } from '../../usage'
import {
	type ArtBible,
	ChapterImageBudgetError,
	type ManifestItem,
	newPlaybackImages,
	planArt,
	playbackAssetIds,
	validateManifestIds,
} from './plan'
import { type StageTrim, trimStagingToBudget } from './trim'

export type CgReferences = { costumes: readonly string[]; location?: string }
type ScriptOptions = NonNullable<Parameters<typeof parseScript>[1]>
type ImageBudget = {
	limit: number
	previousBases: ReadonlyMap<string, string>
	reusedImages: ReadonlySet<string>
	paragraphIds: readonly string[]
	speakers: Iterable<string>
}

export type { ImageBudget as StagingImageBudget }

const directiveOps = ['bg', 'show', 'hide', 'face', 'costume', 'cg'] as const
type DirectiveOp = (typeof directiveOps)[number]

export type StagingDirective = {
	afterLineId: string
	op: DirectiveOp
	args: Record<string, number | string>
}
type StagingOutput = {
	directives: StagingDirective[]
	newAssets: {
		id: string
		kind: ManifestItem['kind']
		base?: string
		description: string
		reason: string
	}[]
	merges: Record<string, string>
}

const stagingOutputSchema = obj({
	directives: arr(
		obj({
			afterLineId: str(),
			op: oneOf(directiveOps),
			args: map(union([num(), str()])),
		}),
	),
	newAssets: arr(
		obj({
			id: assetId,
			kind: oneOf(['character', 'location', 'cg', 'expression', 'variant']),
			base: opt(assetId),
			description: str({ minLength: 1 }),
			reason: str({ minLength: 1 }),
		}),
	),
	merges: map(assetId),
})

const normalize = (value: string) =>
	value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
const prefixOf = (id: string) => id.slice(0, id.lastIndexOf('/'))

function sceneReferences(
	script: string,
	registry: AssetRegistry,
	options: ScriptOptions,
) {
	const references = new Map<string, CgReferences>()
	const cast = new Map<string, string>()
	let location: string | undefined
	const baseFor = (id: string, kind: 'character' | 'location') => {
		const prefix = id.split('/').slice(0, -1).join('/')
		return registry.entries.find(
			(entry) => entry.type === kind && entry.id.startsWith(`${prefix}/`),
		)?.id
	}
	for (const scene of parseScript(script, options).scenes) {
		for (const line of scene.lines) {
			if (line.type !== 'action') continue
			const asset = String(line.args.asset)
			switch (line.name) {
				case 'bg':
					location = baseFor(asset, 'location')
					break
				case 'show': {
					const base = baseFor(asset, 'character')
					if (base) cast.set(String(line.args.slot), base)
					break
				}
				case 'hide': {
					const target = String(line.args.target)
					if (!cast.delete(target))
						for (const [slot, id] of cast)
							if (id.startsWith(`${target}/`)) cast.delete(slot)
					break
				}
				case 'costume':
				case 'face': {
					if (line.name === 'face' && asset.split('/').length !== 3) break
					const base = baseFor(
						line.name === 'costume' ? `${asset}/neutral` : asset,
						'character',
					)
					if (base)
						for (const [slot, id] of cast)
							if (id.split('/')[0] === asset.split('/')[0]) cast.set(slot, base)
					break
				}
				case 'cg':
					if (asset !== 'none')
						references.set(asset, {
							costumes: [
								...new Set([
									...(references.get(asset)?.costumes ?? []),
									...cast.values(),
								]),
							],
							location: references.get(asset)?.location ?? location,
						})
					break
			}
		}
	}
	return references
}

/**
 * Insert staging actions into one parsed scene, anchored by line id. An empty
 * `afterLineId` anchors before the first line of the scene; otherwise the
 * anchor must be a text/wait line id present in the scene. Directives keep
 * submission order within each anchor. Throws on unknown anchors or missing
 * required arguments — callers validating per item use {@link StagingVerifier}
 * shaped feedback instead.
 */
export function applyDirectives(
	scene: Scene,
	directives: readonly StagingDirective[],
): Scene {
	const anchored = new Map<string, number>()
	scene.lines.forEach((line, index) => {
		if (line.type !== 'action' && line.id) anchored.set(line.id, index)
	})
	const inserts = new Map<number, StageAction[]>()
	for (const directive of directives) {
		const at =
			directive.afterLineId === '' ? -1 : anchored.get(directive.afterLineId)
		if (at === undefined)
			throw new Error(
				`Directive anchored at unknown line id: ${directive.afterLineId}`,
			)
		const action: StageAction = {
			type: 'action',
			line: 0,
			col: 0,
			name: directive.op,
			args: { ...directive.args },
		}
		const list = inserts.get(at) ?? []
		list.push(action)
		inserts.set(at, list)
	}
	const lines: ScriptLine[] = [...(inserts.get(-1) ?? [])]
	scene.lines.forEach((line, index) => {
		lines.push(line)
		if (line.type !== 'action' && line.id)
			lines.push(...(inserts.get(index) ?? []))
	})
	return { ...scene, lines }
}

function validateActionArgs(
	op: DirectiveOp,
	args: Record<string, number | string>,
): string | undefined {
	const spec = actionSpec(op)
	const parameters = [...spec.required, ...(spec.optional ?? [])]
	const known = new Set(parameters.map(({ name }) => name))
	for (const key of Object.keys(args))
		if (!known.has(key))
			return `@${op} has no argument named ${JSON.stringify(key)}`
	for (const parameter of spec.required)
		if (args[parameter.name] === undefined)
			return `@${op} requires argument ${parameter.name}`
	for (const parameter of parameters) {
		const value = args[parameter.name]
		if (value === undefined) continue
		if (parameter.read(String(value)) === undefined)
			return `@${op} invalid ${parameter.name}: ${JSON.stringify(String(value))}`
	}
	return undefined
}

/**
 * The canonical asset ids a directive references, with `face`/`costume` short
 * forms expanded to the shapes the registry can resolve. Returns the raw asset
 * plus, for short forms, the expanded full id that must exist.
 */
function directiveAssetRefs(directive: StagingDirective): string[] {
	const asset = directive.args.asset
	if (typeof asset !== 'string' || asset === 'none') return []
	const parts = asset.split('/')
	switch (directive.op) {
		case 'bg':
		case 'show':
		case 'cg':
			return [asset]
		case 'costume':
			// `ada/uniform` resolves through the costume base `ada/uniform/neutral`.
			return parts.length === 2 ? [asset, `${asset}/neutral`] : [asset]
		case 'face':
			// `ada/angry` faces every costume of ada; some `ada/*/angry` must exist.
			return [asset]
		default:
			return []
	}
}

type RegistrySummaryEntry = {
	id: string
	type: string
	status: string
	description?: string
	usage?: number
	aliases: readonly string[]
}

function registrySummary(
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

/**
 * A registered or declared asset covering the same visual beat: same kind,
 * same costume/place family, same normalized description. Expressions in
 * particular must be merged instead of repainted.
 */
function findSimilarAsset(
	id: string,
	kind: ManifestItem['kind'],
	description: string,
	candidates: readonly { id: string; type: string; description?: string }[],
): string | undefined {
	const group = (value: string) =>
		value === 'character' || value === 'expression'
			? 'character'
			: value === 'location' || value === 'variant'
				? 'location'
				: value
	const family = (value: string) =>
		kind === 'expression'
			? prefixOf(value)
			: kind === 'character' || kind === 'variant' || kind === 'location'
				? (value.split('/')[0] ?? value)
				: value
	const wanted = normalize(description)
	for (const candidate of candidates) {
		if (candidate.id === id) continue
		if (kind === 'character' && candidate.type !== 'character') continue
		if (kind === 'location' && candidate.type !== 'location') continue
		if (group(candidate.type) !== group(kind)) continue
		if (family(candidate.id) !== family(id)) continue
		if (
			candidate.description !== undefined &&
			normalize(candidate.description) === wanted
		)
			return candidate.id
	}
	return undefined
}

type SceneInput = {
	language: string
	sceneIndex: number
	sceneCount: number
	sceneTitle: string
	scene: string
	previousScene?: string
	nextScene?: string
	bible: InputLike
	registry: InputLike
	imageLimit?: number
	nonExplicit?: boolean
}

type NewAssetItem = StagingOutput['newAssets'][number]

function stageStateAt(scene: Scene, lineId: string) {
	const lines = scene.lines
	const targetIndex =
		lineId === ''
			? -1
			: lines.findIndex((line) => line.type !== 'action' && line.id === lineId)
	if (targetIndex === -1 && lineId !== '') return undefined
	let background: string | undefined
	const cast = new Map<string, string>()
	for (const line of lines.slice(0, targetIndex + 1)) {
		if (line.type !== 'action') continue
		const asset = String(line.args.asset ?? '')
		switch (line.name) {
			case 'bg':
				background = asset
				break
			case 'show':
				cast.set(String(line.args.slot), asset)
				break
			case 'hide': {
				const target = String(line.args.target)
				if (!cast.delete(target))
					for (const [slot, id] of cast)
						if (id === target || id.split('/')[0] === target) cast.delete(slot)
				break
			}
			case 'face':
			case 'costume': {
				const character = asset.split('/')[0]
				for (const [slot, id] of cast)
					if (id.split('/')[0] === character) {
						const parts = id.split('/')
						cast.set(
							slot,
							line.name === 'costume'
								? `${asset}/neutral`
								: asset.split('/').length === 3
									? asset
									: `${parts[0]}/${parts[1]}/${asset.split('/').at(-1)}`,
						)
					}
				break
			}
		}
	}
	return {
		...(background !== undefined ? { background } : {}),
		cast: Object.fromEntries(cast),
	}
}

function sceneSpec(
	prompt: LoadedPrompt,
	nonExplicitPrompt: LoadedPrompt,
	shared: {
		registry: AssetRegistry
		descriptions: ReadonlyMap<string, string>
		chapterUsage: ReadonlyMap<string, number>
		declared: ReadonlyMap<string, { kind: string; description: string }>
		bible: ArtBible
		imageBudget?: ImageBudget
		mergesSoFar: () => Record<string, string>
	},
	scene: Scene,
	sceneIndex: number,
	scriptOptions: ScriptOptions,
	prior: StagingOutput,
): Omit<AgentSpec<SceneInput, StagingOutput>, 'scope' | 'tools'> {
	const knownAsset = (id: string, pending?: readonly NewAssetItem[]) =>
		shared.registry.entries.some((entry) => entry.id === id) ||
		shared.declared.has(id) ||
		prior.newAssets.some((item) => item.id === id) ||
		(pending?.some((item) => item.id === id) ?? false)
	const similarAsset = (
		id: string,
		kind: ManifestItem['kind'],
		description: string,
		pending?: readonly NewAssetItem[],
	) =>
		findSimilarAsset(id, kind, description, [
			...shared.registry.entries.map((entry) => ({
				id: entry.id,
				type: entry.type,
				description: shared.descriptions.get(entry.id),
			})),
			...[...shared.declared.entries()].map(([entryId, item]) => ({
				id: entryId,
				type: item.kind,
				description: item.description,
			})),
			...prior.newAssets.map((item) => ({
				id: item.id,
				type: item.kind,
				description: item.description,
			})),
			...(pending ?? []).map((item) => ({
				id: item.id,
				type: item.kind,
				description: item.description,
			})),
		])
	return {
		prompt: prompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_staging',
			description:
				'Submit stage directions and the asset manifest for this scene. Partial submissions accumulate; rejected items come back with reasons.',
		},
		system: (input) => [
			{ title: 'role', body: prompt.render({ language: input.language }) },
			...(input.nonExplicit
				? [{ title: 'red-lines', body: nonExplicitPrompt.render({}) }]
				: []),
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Bible and registered assets:\n${JSON.stringify({ bible: input.bible, registry: input.registry })}`,
					...(input.previousScene !== undefined
						? [`Previous scene (read only):\n${input.previousScene}`]
						: []),
					...(input.nextScene !== undefined
						? [`Next scene (read only):\n${input.nextScene}`]
						: []),
				].join('\n\n'),
			},
			{
				type: 'text',
				text: `Scene ${input.sceneIndex + 1} of ${input.sceneCount} — ${input.sceneTitle}:\n${input.scene}`,
			},
		],
		task: (input) =>
			`Stage this scene: inspect the registry with the tools, then submit every stage direction and the assets they use through submit_staging.${input.imageLimit !== undefined ? ` This chapter may use at most ${input.imageLimit} new provider images in total; the budget_status tool reports the current tally.` : ''}`,
		output: stagingOutputSchema,
		verifierVersion: '1',
		verify: (output) => {
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			const lineIds: string[] = []
			for (const line of scene.lines)
				if (line.type !== 'action' && line.id) lineIds.push(line.id)
			const anchors = new Set(lineIds)
			const directives: StagingDirective[] = []
			const declaredAssets: StagingOutput['newAssets'] = []
			for (const [index, item] of output.newAssets.entries()) {
				const pointer = `/newAssets/${index}`
				const problems: string[] = []
				try {
					validateManifestIds([
						{ id: item.id, kind: item.kind, description: item.description },
					])
				} catch (error) {
					problems.push(error instanceof Error ? error.message : String(error))
				}
				const siblings = [
					...output.newAssets.slice(0, index),
					...declaredAssets,
				]
				// Redeclaration of an asset that already exists — registered,
				// accepted in an earlier submission of this run, or finished by
				// another scene — is redundant or conflicting: reject within the run
				// so the model can reuse the existing id or choose a distinct id.
				// Within one batch the model may legitimately redeclare the same id
				// as long as the descriptions agree (chapter merge deduplicates).
				// Concurrent scenes that declare the same id without seeing each
				// other are deterministically merged/deduplicated at chapter level.
				const exact = (candidate: { description?: string }) =>
					candidate.description !== undefined &&
					normalize(candidate.description) === normalize(item.description)
				const priorMatch = prior.newAssets.find(
					(accepted) => accepted.id === item.id,
				)
				const sharedMatch = shared.declared.get(item.id)
				const sameBatch = declaredAssets.some(
					(sibling) => sibling.id === item.id && exact(sibling),
				)
				const duplicate =
					!sameBatch &&
					(shared.registry.entries.some((entry) => entry.id === item.id) ||
						(priorMatch !== undefined && exact(priorMatch)) ||
						(sharedMatch !== undefined && exact(sharedMatch)))
				if (duplicate)
					problems.push(
						`asset ${JSON.stringify(item.id)} is already available; reference it directly instead of declaring it again — accepted items accumulate across submissions, so there is no need to resend them`,
					)
				const conflictingBatch = declaredAssets.some(
					(sibling) => sibling.id === item.id && !exact(sibling),
				)
				if (conflictingBatch)
					problems.push(
						`asset ${JSON.stringify(item.id)} is declared twice with different descriptions in this submission; keep only one declaration`,
					)
				if (priorMatch !== undefined && !exact(priorMatch))
					problems.push(
						`asset ${JSON.stringify(item.id)} was already declared earlier in this scene with a different description (${JSON.stringify(priorMatch.description)}); reuse that id or choose a distinct id`,
					)
				if (sharedMatch !== undefined && !exact(sharedMatch))
					problems.push(
						`asset ${JSON.stringify(item.id)} is already declared in this chapter with a different description (${JSON.stringify(sharedMatch.description)}); reuse that id or choose a distinct id`,
					)
				const similar = similarAsset(
					item.id,
					item.kind,
					item.description,
					siblings,
				)
				if (similar)
					problems.push(
						`a similar asset is already available as ${JSON.stringify(similar)}; reuse it (or add a merges entry mapping your expression id onto it) instead of requesting a new image`,
					)
				if (item.base !== undefined) {
					if (!knownAsset(item.base, output.newAssets))
						problems.push(
							`base ${JSON.stringify(item.base)} is neither registered nor declared in newAssets`,
						)
					else if (
						(item.kind === 'expression' || item.kind === 'variant') &&
						prefixOf(item.base) !== prefixOf(item.id)
					)
						problems.push(
							`base ${JSON.stringify(item.base)} does not share the prefix of ${JSON.stringify(item.id)}`,
						)
				}
				if (problems.length) {
					rejected.push({ item, pointer, reason: problems.join('; ') })
					continue
				}
				declaredAssets.push(item)
			}
			const merges: Record<string, string> = {}
			for (const [from, to] of Object.entries(output.merges)) {
				// A merge target is either an existing asset or a canonical bible
				// expression (`ada/uniform/angry` where the bible character ada
				// declares `angry`): planArt materializes those without a manifest
				// item, so they are valid targets before they exist as assets.
				const parts = to.split('/')
				const bibleExpression =
					parts.length === 3 &&
					shared.bible.characters.some(
						(character) =>
							character.id === parts[0] &&
							(character.expressions ?? []).some(
								(expression) => expression.id === parts[2],
							),
					)
				const existingMerge = shared.mergesSoFar()[from]
				if (existingMerge !== undefined && existingMerge !== to) {
					rejected.push({
						item: { [from]: to },
						pointer: `/merges/${from}`,
						reason: `merge source ${JSON.stringify(from)} is already merged to ${JSON.stringify(existingMerge)}; reuse that target`,
					})
					continue
				}
				// planArt resolves an expression merge to its canonical expression,
				// which must stay on the same character costume.
				if (
					from.split('/').length === 3 &&
					(parts.length !== 3 || prefixOf(to) !== prefixOf(from))
				) {
					rejected.push({
						item: { [from]: to },
						pointer: `/merges/${from}`,
						reason: `merge target ${JSON.stringify(to)} is not an expression of the same costume as ${JSON.stringify(from)}; map onto an expression under ${JSON.stringify(`${prefixOf(from)}/`)} or declare a new asset`,
					})
					continue
				}
				if (!knownAsset(to, declaredAssets) && !bibleExpression) {
					rejected.push({
						item: { [from]: to },
						pointer: `/merges/${from}`,
						reason: `merge target ${JSON.stringify(to)} is neither a registered asset, a declared asset, nor a bible expression`,
					})
					continue
				}
				merges[from] = to
			}
			const known = (id: string) => knownAsset(id, declaredAssets)
			const syntacticallyValid: {
				index: number
				directive: StagingDirective
			}[] = []
			for (const [index, directive] of output.directives.entries()) {
				const pointer = `/directives/${index}`
				const problems: string[] = []
				if (!anchors.has(directive.afterLineId) && directive.afterLineId !== '')
					problems.push(
						`afterLineId ${JSON.stringify(directive.afterLineId)} is not a line of this scene; anchor at one of [${lineIds.join(', ')}] or use "" for the scene opening`,
					)
				const invalid = validateActionArgs(directive.op, directive.args)
				if (invalid) problems.push(invalid)
				for (const ref of directiveAssetRefs(directive)) {
					if (known(ref)) continue
					const parts = ref.split('/')
					if (
						directive.op === 'face' &&
						parts.length === 2 &&
						// `ada/angry` expands per costume; some ada/*/angry must exist.
						[
							...shared.registry.entries.map((entry) => entry.id),
							...shared.declared.keys(),
							...prior.newAssets.map((item) => item.id),
							...declaredAssets.map((item) => item.id),
						].some(
							(id) =>
								id.split('/')[0] === parts[0] &&
								id.split('/').at(-1) === parts[1],
						)
					)
						continue
					if (
						directive.op === 'costume' &&
						parts.length === 2 &&
						[
							...shared.registry.entries.map((entry) => entry.id),
							...shared.declared.keys(),
							...prior.newAssets.map((item) => item.id),
							...declaredAssets.map((item) => item.id),
						].some((id) => id.split('/').slice(0, 2).join('/') === ref)
					)
						continue
					if (parts.length === 2 && directive.op === 'costume') continue
					problems.push(
						`asset ${JSON.stringify(ref)} is neither registered nor declared in newAssets`,
					)
				}
				if (problems.length) {
					rejected.push({
						item: directive,
						pointer,
						reason: problems.join('; '),
					})
					continue
				}
				syntacticallyValid.push({ index, directive })
			}
			// Compile-check candidate directives in scene-line order so any E_ASSET
			// (or E_STAGE in scene 0, where the initial cast is empty) feeds back
			// inside the run rather than poisoning the journal at the chapter gate.
			const candidateItems: ManifestItem[] = []
			const seenIds = new Set<string>()
			for (const candidate of [
				...[...shared.declared.entries()].map(([id, item]) => ({
					id,
					kind: item.kind as ManifestItem['kind'],
					description: item.description,
				})),
				...prior.newAssets.map((item) => ({
					id: item.id,
					kind: item.kind,
					description: item.description,
				})),
				...declaredAssets.map((item) => ({
					id: item.id,
					kind: item.kind,
					description: item.description,
				})),
			]) {
				if (seenIds.has(candidate.id)) continue
				seenIds.add(candidate.id)
				candidateItems.push(candidate)
			}
			const verifyEntries = planArt(
				candidateItems,
				shared.bible,
				shared.registry,
				{ ...shared.mergesSoFar(), ...merges },
			).registry.entries
			const lineOrder = new Map<string, number>([['', -1]])
			scene.lines.forEach((line, i) => {
				if (line.type !== 'action' && line.id) lineOrder.set(line.id, i)
			})
			const ordered = [...syntacticallyValid].sort(
				(a, b) =>
					(lineOrder.get(a.directive.afterLineId) ?? 0) -
						(lineOrder.get(b.directive.afterLineId) ?? 0) || a.index - b.index,
			)
			const compiledAccepted: { index: number; directive: StagingDirective }[] =
				[]
			for (const candidate of ordered) {
				const staged = applyDirectives(scene, [
					...prior.directives,
					...compiledAccepted.map((entry) => entry.directive),
					candidate.directive,
				])
				const checked = compileScript(formatScript([staged]), {
					...scriptOptions,
					assets: verifyEntries,
					speakers: [],
					paragraphIds: [],
				})
				const failure = checked.diagnostics.find(
					({ code }) =>
						code === 'E_ASSET' || (sceneIndex === 0 && code === 'E_STAGE'),
				)
				if (failure) {
					rejected.push({
						item: candidate.directive,
						pointer: `/directives/${candidate.index}`,
						reason: `${failure.message}${failure.hint ? `（${failure.hint}）` : ''}`,
					})
					continue
				}
				compiledAccepted.push(candidate)
			}
			compiledAccepted.sort((a, b) => a.index - b.index)
			for (const entry of compiledAccepted) directives.push(entry.directive)
			return {
				accepted: { directives, newAssets: declaredAssets, merges },
				rejected,
			}
		},
		budget: { turns: 8, softAt: 6 },
		onExhausted: 'finalize',
	}
}

function sceneTools(
	scene: Scene,
	shared: {
		registry: AssetRegistry
		descriptions: ReadonlyMap<string, string>
		chapterUsage: ReadonlyMap<string, number>
		declared: ReadonlyMap<string, { kind: string; description: string }>
		imageBudget?: ImageBudget
		bible: ArtBible
		mergesSoFar(): Record<string, string>
	},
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

export type DegradedScene = {
	sceneIndex: number
	reason: 'escalated' | 'policy_blocked'
	detail: string
}

export type DirectedChapter = {
	script: string
	items: ManifestItem[]
	merges: Record<string, string>
	trimmed: StageTrim[]
	cgReferences: Map<string, CgReferences>
	/** Verify issues left unresolved when a scene run finalized partial. */
	unresolved: { sceneIndex: number; pointer: string; reason: string }[]
	/** Scenes that escalated or stayed policy-blocked after retry and landed with no directives. */
	degradedScenes: DegradedScene[]
	/** True when any scene degraded or ended with unresolved verify issues. */
	needsAttention: boolean
}

/**
 * Stage one chapter script: one agent run per scene, concurrently, then a
 * deterministic chapter-level merge. The model only chooses anchors, stage
 * directions and the asset manifest; applying them, validating the compile
 * and folding synonym expressions is deterministic. `trimStagingToBudget`
 * runs only when an explicit image budget is present.
 */
export async function directChapterArt(
	script: string,
	bible: ArtBible,
	registry: AssetRegistry,
	options: ScriptOptions & {
		main: TextConnection
		fetch?: typeof globalThis.fetch
		db?: DatabaseSync
		signal?: AbortSignal
		/** Stage execution shared with the scheduler: one retry owner and budget for every scene. */
		execution?: RunExecution
		workId?: string
		chapterId?: string
		concurrency?: number
		imageBudget?: ImageBudget
		language?: string
		recordStepIssue?: (detail: string) => void
		// Descriptions of already-registered assets, harvested from their
		// drawing metadata by the caller; without it the reuse tools can only
		// match registered assets by id.
		assetDescriptions?: ReadonlyMap<string, string>
	},
): Promise<DirectedChapter> {
	const scriptOptions = { customMarks: [...(options.customMarks ?? [])] }
	const parsed = parseScript(script, scriptOptions)
	if (parsed.diagnostics.some((item) => item.code.startsWith('E_')))
		throw new Error('The art director requires a valid chapter script')
	if (!parsed.scenes.length) throw new Error('The chapter script has no scenes')
	// Directives anchor at text-line ids; scenes parsed from a compiled draft
	// already carry them, but assign here so a hand-written script is stably
	// addressable too.
	let generatedId = 0
	const scenes = assignScriptIds(parsed.scenes, {
		makeId: (bytes) =>
			createHash('sha256')
				.update(`director:${options.chapterId ?? 'chapter'}:${++generatedId}`)
				.digest('hex')
				.slice(0, bytes * 2),
	}).scenes

	const descriptions = new Map<string, string>(options.assetDescriptions)
	const chapterUsage = new Map<string, number>()
	const declared = new Map<string, { kind: string; description: string }>()
	const chapterMerges: Record<string, string> = {}

	const prompt = loadPrompt('art.director')
	const nonExplicitPrompt = loadPrompt('art.director-non-explicit')
	const model = buildTextModel(options.main)
	const execution = options.execution
	const batchAbort = new AbortController()
	const parentSignal = options.signal ?? execution?.signal
	const signal = parentSignal
		? AbortSignal.any([parentSignal, batchAbort.signal])
		: batchAbort.signal
	const stream = createTextStream({
		fetch: options.fetch,
		...(execution ? { execution, retryOwner: 'transport' as const } : {}),
	})
	const ctx: AgentContext = {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('stage', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: options.main.apiKey,
					signal,
					...(execution ? { execution } : {}),
				} as Parameters<typeof stream>[2]),
			),
		apiKey: options.main.apiKey,
		...(options.db !== undefined ? { db: options.db } : {}),
		signal,
		...(execution
			? {
					policy: {
						retryOwner: execution.retryOwner,
						maxRetries: execution.remainingRetries(),
						...(execution.remainingMs() !== undefined
							? { deadlineMs: execution.remainingMs() }
							: {}),
					},
				}
			: {}),
	}

	const sceneTexts = scenes.map((scene) => formatScript([scene]).trimEnd())
	const lanes = pool(Math.max(1, Math.floor(options.concurrency ?? 6)))
	const language = options.language ?? 'the language of the script'

	const emptyStaging = (): StagingOutput => ({
		directives: [],
		newAssets: [],
		merges: {},
	})

	async function directScene(scene: Scene, sceneIndex: number) {
		const sceneBaseKey = `direct:${options.chapterId ?? randomUUID()}:scene:${sceneIndex}`
		const baseInput: SceneInput = {
			language,
			sceneIndex,
			sceneCount: scenes.length,
			sceneTitle: scene.title,
			scene: sceneTexts[sceneIndex],
			...(sceneIndex > 0 ? { previousScene: sceneTexts[sceneIndex - 1] } : {}),
			...(sceneIndex < scenes.length - 1
				? { nextScene: sceneTexts[sceneIndex + 1] }
				: {}),
			bible: bible as unknown as SceneInput['bible'],
			registry: registrySummary(registry, descriptions, chapterUsage),
			...(options.imageBudget ? { imageLimit: options.imageBudget.limit } : {}),
		}
		const runAttempt = (nonExplicit: boolean) => {
			const accepted = emptyStaging()
			const shared = {
				registry,
				descriptions,
				chapterUsage,
				declared,
				bible,
				...(options.imageBudget ? { imageBudget: options.imageBudget } : {}),
				mergesSoFar: () => ({ ...chapterMerges, ...accepted.merges }),
			}
			const tools = sceneTools(scene, shared, accepted)
			const base = sceneSpec(
				prompt,
				nonExplicitPrompt,
				shared,
				scene,
				sceneIndex,
				scriptOptions,
				accepted,
			)
			// The verify hook mirrors accepted items into the per-scene accumulator
			// the tools answer against, so the next stage_state / budget_status /
			// verify sees exactly what earlier submissions landed. verify itself
			// stays pure apart from this append-only run-local mirror.
			const spec: AgentSpec<SceneInput, StagingOutput> = {
				...base,
				tools,
				verify: (output, input) => {
					const verdict = base.verify?.(output, input) ?? {
						accepted: output,
						rejected: [],
					}
					// Mirror accepted items into the tool-visible accumulator so the
					// next stage_state / budget_status answers against what the model
					// has actually landed. verify is pure otherwise; this append-only
					// mirror is the run's working state, not a side effect outside it.
					accepted.directives.push(...verdict.accepted.directives)
					accepted.newAssets.push(...verdict.accepted.newAssets)
					Object.assign(accepted.merges, verdict.accepted.merges)
					return verdict
				},
				scope: {
					...(options.workId !== undefined ? { workId: options.workId } : {}),
					stage: 'stage',
					...(options.chapterId !== undefined
						? { chapterId: options.chapterId }
						: {}),
					key: nonExplicit ? `${sceneBaseKey}:non-explicit` : sceneBaseKey,
				},
			}
			const input: SceneInput = nonExplicit
				? { ...baseInput, nonExplicit: true }
				: baseInput
			return runAgent(spec, input, ctx)
		}

		let result = await runAttempt(false)
		if (result.status === 'policy_blocked') {
			signal.throwIfAborted()
			result = await runAttempt(true)
		}
		if (result.status === 'policy_blocked' || result.status === 'escalated') {
			const detail =
				result.status === 'policy_blocked'
					? `场景 ${sceneIndex + 1}（${scene.title}）美术导演被内容审核拦截，非露骨重试后仍被拦截，未生成舞台指令，可能需要人工处理。`
					: `场景 ${sceneIndex + 1}（${scene.title}）美术导演达到轮次上限，未生成舞台指令，可能需要人工处理。`
			return {
				runId: result.runId,
				output: emptyStaging(),
				unresolved: [] as { pointer: string; reason: string }[],
				degraded: {
					sceneIndex,
					reason: result.status,
					detail,
				} satisfies DegradedScene,
			}
		}
		// Chapter-level visibility for the shared tools of concurrent scenes.
		for (const item of result.value.newAssets)
			if (!declared.has(item.id))
				declared.set(item.id, {
					kind: item.kind,
					description: item.description,
				})
		for (const directive of result.value.directives)
			for (const asset of directiveAssetRefs(directive))
				chapterUsage.set(asset, (chapterUsage.get(asset) ?? 0) + 1)
		return {
			runId: result.runId,
			output: result.value,
			unresolved:
				result.status === 'partial'
					? result.unresolved.map(({ pointer, reason }) => ({
							pointer,
							reason,
						}))
					: [],
			degraded: undefined,
		}
	}

	signal.throwIfAborted()
	const settled = await Promise.allSettled(
		scenes.map((scene, index) =>
			lanes.run(
				async () => {
					try {
						return await directScene(scene, index)
					} catch (error) {
						batchAbort.abort(error)
						throw error
					}
				},
				{ signal },
			),
		),
	)
	batchAbort.signal.throwIfAborted()
	signal.throwIfAborted()
	const runs = settled.map((result) => {
		if (result.status === 'rejected') throw result.reason
		return result.value
	})

	// Chapter compile-gate failures invalidate only the offending scene runs
	// (never healthy siblings, and never budget/cancellation errors) so a retry
	// re-runs the broken scene instead of replaying invalid cross-scene output.
	const invalidateScenes = (sceneIndices: Iterable<number>) => {
		if (!options.db) return
		const stmt = options.db.prepare(
			"UPDATE agent_run SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status IN ('ok', 'partial')",
		)
		const now = Date.now()
		for (const index of new Set(sceneIndices)) {
			const run = runs[index]
			if (run) stmt.run(now, run.runId)
		}
	}
	const failingSceneIndices = (
		candidateScript: string,
		diagnostics: readonly { line: number }[],
	) => {
		const starts = parseScript(candidateScript, scriptOptions).scenes.map(
			(scene) => scene.line,
		)
		const indices = new Set<number>()
		for (const { line } of diagnostics) {
			let matched = -1
			for (let i = 0; i < starts.length; i++) {
				if (starts[i] <= line) matched = i
			}
			if (matched !== -1) indices.add(matched)
		}
		return indices
	}

	// Chapter-level deterministic merge: scenes in order, directives in
	// submission order within each scene, the manifest deduplicated by id.
	const items: ManifestItem[] = []
	const seen = new Map<string, ManifestItem>()
	const unresolved: DirectedChapter['unresolved'] = []
	const degradedScenes: DegradedScene[] = []
	const stagedScenes: Scene[] = []
	for (const [index, scene] of scenes.entries()) {
		const { output, unresolved: sceneUnresolved, degraded } = runs[index]
		for (const issue of sceneUnresolved)
			unresolved.push({ sceneIndex: index, ...issue })
		if (degraded) {
			degradedScenes.push(degraded)
			options.recordStepIssue?.(degraded.detail)
		}
		for (const item of output.newAssets) {
			const manifestItem: ManifestItem = {
				id: item.id,
				kind: item.kind,
				description: item.description,
			}
			if (seen.has(item.id)) continue
			seen.set(item.id, manifestItem)
			items.push(manifestItem)
		}
		for (const [from, to] of Object.entries(output.merges)) {
			if (chapterMerges[from] === undefined) chapterMerges[from] = to
		}
		// Exact-duplicate directives (the model resubmitted an already-accepted
		// direction in a later batch) collapse; ordering is preserved otherwise.
		const seenDirectives = new Set<string>()
		const directives = output.directives.filter((directive) => {
			const key = JSON.stringify(directive)
			if (seenDirectives.has(key)) return false
			seenDirectives.add(key)
			return true
		})
		stagedScenes.push(applyDirectives(scene, directives))
	}
	validateManifestIds(items)

	let staged = formatScript(stagedScenes)
	let candidateItems = items
	let candidateMerges = { ...chapterMerges }
	const trimmed: StageTrim[] = []

	if (options.imageBudget) {
		const budget = options.imageBudget
		const compile = (candidate: string, { entries }: AssetRegistry) => {
			const compiled = compileScript(candidate, {
				...scriptOptions,
				assets: entries,
				speakers: budget.speakers,
				paragraphIds: budget.paragraphIds,
			})
			return compiled.ok ? compiled.scenes : undefined
		}
		const plan0 = planArt(candidateItems, bible, registry, candidateMerges)
		const compiled0 = compileScript(staged, {
			...scriptOptions,
			assets: plan0.registry.entries,
			speakers: budget.speakers,
			paragraphIds: budget.paragraphIds,
		})
		if (!compiled0.ok) {
			const stagingErrors = compiled0.diagnostics.filter(
				({ code }) => code === 'E_ASSET' || code === 'E_STAGE',
			)
			if (stagingErrors.length)
				invalidateScenes(failingSceneIndices(staged, stagingErrors))
			throw new Error(
				compiled0.diagnostics.map(({ message }) => message).join('; '),
			)
		}
		const fresh = newPlaybackImages(
			plan0,
			playbackAssetIds(compiled0.scenes),
			budget,
		)
		if (fresh.length > budget.limit) {
			const fit = trimStagingToBudget(
				{ script: staged, items: candidateItems, merges: candidateMerges },
				bible,
				registry,
				budget,
				compile,
				(images, remainingBases) => {
					throw new ChapterImageBudgetError(
						images,
						budget.limit,
						remainingBases,
					)
				},
			)
			if (!fit)
				throw new ChapterImageBudgetError(
					[...new Set(candidateItems.map(({ id }) => id))],
					budget.limit,
				)
			staged = fit.script
			candidateItems = fit.items
			candidateMerges = fit.merges
			trimmed.push(...fit.trimmed)
		}
	}

	// Final compile gate: asset and staging references must resolve. Speaker
	// and source validation belong to the writer, so only image-reference and
	// stage diagnostics fail the staging.
	const plan = planArt(candidateItems, bible, registry, candidateMerges)
	const compiled = compileScript(staged, {
		...scriptOptions,
		assets: plan.registry.entries,
		speakers: options.imageBudget?.speakers ?? [],
		paragraphIds: options.imageBudget?.paragraphIds ?? [],
	})
	const stagingErrors = compiled.diagnostics.filter(
		({ code }) => code === 'E_ASSET' || code === 'E_STAGE',
	)
	const missing = stagingErrors[0]
	if (missing) {
		invalidateScenes(failingSceneIndices(staged, stagingErrors))
		throw new Error(missing.message)
	}

	return {
		script: staged,
		items: candidateItems,
		merges: candidateMerges,
		trimmed,
		cgReferences: sceneReferences(staged, plan.registry, scriptOptions),
		unresolved,
		degradedScenes,
		needsAttention: degradedScenes.length > 0 || unresolved.length > 0,
	}
}
