import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AssetRegistry } from '@novelive/format/model'
import {
	assignScriptIds,
	compileScript,
	formatScript,
	parseScript,
	type Scene,
} from '@novelive/format/script'
import {
	type AgentContext,
	type AgentSpec,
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
	applyDirectives,
	type CgReferences,
	directiveAssetRefs,
	type ImageBudget,
	type SceneInput,
	type ScriptOptions,
	type StagingOutput,
	sceneReferences,
} from './director-model'
import { registrySummary, sceneTools } from './director-tools'
import { sceneSpec } from './director-verify'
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

export { applyDirectives, type CgReferences }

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
					const verdict = base.verify(output, input)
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
						// Failure-path teardown: a fatal scene error must cancel the
						// sibling lanes' in-flight work. The main error propagates
						// unchanged through the rethrow below (and through the
						// rejected promise into the allSettled rethrow).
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

	const references = sceneReferences(staged, plan.registry, scriptOptions)
	for (const item of candidateItems) {
		if (item.kind !== 'cg') continue
		// CG entries record what they depict: the costume pins (`ada/uniform`)
		// of the cast on stage when the CG plays and the entity id of its
		// location. Staleness propagation invalidates the CG when any of these
		// falls under a stale bible prefix; the character-level prefix matches
		// through id nesting, a costume-level prefix only its own pin.
		const reference = references.get(item.id)
		if (!reference) continue
		const characters = [
			...new Set(
				reference.costumes.map((costume) =>
					costume.split('/').slice(0, 2).join('/'),
				),
			),
		]
		const location = reference.location?.split('/')[0]
		if (!characters.length && !location) continue
		item.depicts = { characters, ...(location ? { location } : {}) }
	}
	return {
		script: staged,
		items: candidateItems,
		merges: candidateMerges,
		trimmed,
		cgReferences: references,
		unresolved,
		degradedScenes,
		needsAttention: degradedScenes.length > 0 || unresolved.length > 0,
	}
}
