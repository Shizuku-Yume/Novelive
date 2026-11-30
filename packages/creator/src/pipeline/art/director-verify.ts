import {
	compileScript,
	formatScript,
	type Scene,
} from '@novelive/format/script'
import type { AgentSpec, LoadedPrompt } from '../../agent/index.js'
import {
	applyDirectives,
	directiveAssetRefs,
	type NewAssetItem,
	normalize,
	prefixOf,
	type SceneInput,
	type SceneShared,
	type ScriptOptions,
	type StagingDirective,
	type StagingOutput,
	stagingOutputSchema,
	validateActionArgs,
} from './director-model'
import { type ManifestItem, planArt, validateManifestIds } from './plan'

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

export function sceneSpec(
	prompt: LoadedPrompt,
	nonExplicitPrompt: LoadedPrompt,
	shared: SceneShared,
	scene: Scene,
	sceneIndex: number,
	scriptOptions: ScriptOptions,
	prior: StagingOutput,
): Omit<AgentSpec<SceneInput, StagingOutput>, 'scope' | 'tools' | 'verify'> & {
	verify: NonNullable<AgentSpec<SceneInput, StagingOutput>['verify']>
} {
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
