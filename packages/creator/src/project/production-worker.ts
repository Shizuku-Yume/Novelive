import { createHash } from 'node:crypto'
import {
	formatVersion,
	projectFiles,
	type Style,
	type Work,
} from '@novelive/format/model'
import {
	type CompiledScene,
	compileScript,
	formatScript,
} from '@novelive/format/script'
import {
	type AgentContext,
	type AgentEvent,
	AgentRunError,
} from '../agent/index.js'
import type { createConfigStore } from '../config'
import { buildContextPack } from '../context/index.js'
import { contentRevision, withResourceLock } from '../editor/history/storage'
import { prepareMarkSuggestions, replaceMarkSuggestions } from '../editor/marks'
import { type CapturedChapterRules, captureChapterRules } from '../editor/rules'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
	TextModelError,
} from '../models/text'
import {
	type ArtBible,
	type ArtJob,
	ArtProduction,
	directChapterArt,
	planArt,
} from '../pipeline/art'
import type { CgReferences } from '../pipeline/art/director'
import { playbackAssetIds } from '../pipeline/art/plan'
import {
	type ReviewOutcome,
	reviewChapter,
	type WriteChapterInput,
	type WriteChapterResult,
	writeChapterScript,
	writeOneScene,
} from '../pipeline/writing'
import { prepareLedger, readLedger } from '../pipeline/writing/ledger'
import type { ProposedMark } from '../pipeline/writing/marks'
import { createReplayFetch, type ReplayOptions } from '../replay'
import {
	ProductionTaskError,
	type ProductionWorker,
	type StepContext,
} from '../scheduler/chapter'
import { existing, readBible } from '../synthesis/patch'
import { validateStyleReferences } from '../synthesis/style-references'
import { usageMethods, usagePhase, withUsage } from '../usage'
import {
	type RunBudget,
	SpendBudgetError,
	settledChapterImageBudget,
} from '../usage/spend'
import { encodeProjectDocument, type Project } from './index'
import type { ProductionStage } from './production'
import {
	commitProductionCheckpoint,
	productionDraftPath as draft,
} from './production-checkpoint'
import { resolveBible } from './series/resolve'

const drawing = (id: string) => `source/production/art/${id}.json`

export async function productionModels(
	config: ReturnType<typeof createConfigStore>,
	presetId?: string,
	stages?: readonly ProductionStage[],
) {
	// reviewer-visual is the one production role whose resolution validates a
	// capability (vision); a run without the art stage never reviews images.
	const art = !stages || stages.includes('art')
	const [
		organizer,
		director,
		artist,
		writer,
		reviewer,
		main,
		portrait,
		fast,
		visual,
		image,
		preset,
		textConcurrency,
	] = await Promise.all([
		config.resolveRoleModel('organizer'),
		config.resolveRoleModel('director'),
		config.resolveRoleModel('artist'),
		config.resolveRoleModel('writer'),
		config.resolveRoleModel('reviewer-script'),
		config.resolveRoleModel('painter-scene'),
		config.resolveRoleModel('painter-portrait'),
		config.resolveRoleModel('painter-variant'),
		art ? config.resolveRoleModel('reviewer-visual') : undefined,
		config.resolveImageModel(),
		config.resolveWriterPreset(presetId),
		config.resolveTextConcurrency(),
	])
	return {
		organizer,
		director,
		artist,
		writer,
		reviewer,
		main,
		portrait,
		fast,
		visual,
		image,
		preset,
		textConcurrency,
	}
}

export async function productionBible(
	project: Project,
	volumeId?: string,
	workId?: string,
) {
	const bible =
		volumeId && workId
			? await resolveBible(project, { level: 'work', volumeId, workId })
			: await readBible(project)
	const approved = bible.style.find(
		({ status, references }) => status === 'confirmed' && references?.length,
	)
	const seriesStyle =
		!approved && volumeId && workId
			? (
					await existing(() =>
						project.read(projectFiles.style({ level: 'series' })),
					)
				)?.entries.find(
					({ status, references }) =>
						status === 'confirmed' && references?.length,
				)
			: undefined
	const style: Style = approved ??
		seriesStyle ??
		bible.style.find(({ status }) => status === 'confirmed') ??
		bible.style[0] ?? {
			id: 'style',
			status: 'candidate',
			description: '克制的叙事插画，自然光，线条干净',
		}
	return {
		bible,
		art: {
			characters: bible.character,
			locations: bible.location,
			style:
				style.status === 'candidate'
					? await validateStyleReferences(project, style)
					: style,
		},
	}
}

export function chapterWorker(
	project: Project,
	volumeId: string,
	work: Work,
	models: Awaited<ReturnType<typeof productionModels>>,
	replay?: ReplayOptions,
	runBudget?: RunBudget | (() => RunBudget | undefined),
) {
	const currentBudget = () =>
		typeof runBudget === 'function' ? runBudget() : runBudget
	const fetch = createReplayFetch(replay)
	const art = (
		signal?: AbortSignal,
		imageGenerationReplay?: ReplayOptions,
		drawingReplay = replay,
		// Image-only desensitization (spec §4.9): text moderation rewrites the
		// single blocked scene inside the write step and never re-runs the
		// chapter writer with a desensitized flag.
		desensitized = false,
	) =>
		usageMethods(
			new ArtProduction(project, {
				main: models.main,
				portrait: models.portrait,
				fast: models.fast,
				visual: models.visual,
				image: models.image,
				replay: drawingReplay,
				imageGenerationReplay,
				desensitized,
				signal,
				resolution: work.settings.outputResolution,
				readScope: { level: 'work', volumeId, workId: work.workId },
			}),
			project,
			work.workId,
			'draw',
		)
	const ref = (chapterId: string) => ({
		volumeId,
		workId: work.workId,
		chapterId,
	})
	const frozenRules = new Map<string, CapturedChapterRules | undefined>()
	async function rulesFor(
		chapterId: string,
		hasWorkRow: boolean,
		fresh: boolean,
	) {
		if (fresh) frozenRules.delete(chapterId)
		if (frozenRules.has(chapterId)) return frozenRules.get(chapterId)
		const captured: CapturedChapterRules | undefined = hasWorkRow
			? await captureChapterRules(project, volumeId, work.workId, chapterId)
			: undefined
		frozenRules.set(chapterId, captured)
		return captured
	}
	async function input(
		ctx: StepContext,
		fresh = false,
		freshRulesPerCall = false,
	) {
		const { chapterId, signal } = ctx
		const hasWorkRow = Boolean(
			project.database
				.prepare('SELECT 1 FROM work WHERE work_id = ?')
				.get(work.workId),
		)
		const { settings, chapterIds } = await withResourceLock(
			project,
			`settings:${work.workId}`,
			() => project.read(projectFiles.work(volumeId, work.workId)),
		)
		const capturedRules =
			hasWorkRow && chapterIds.includes(chapterId)
				? freshRulesPerCall
					? // A scene rewrite is a new call, not an in-flight run: capture the
						// rules as they are now without touching the running write's
						// per-run freeze.
						await captureChapterRules(project, volumeId, work.workId, chapterId)
					: await rulesFor(chapterId, hasWorkRow, fresh)
				: undefined
		const current = await project.read(projectFiles.chapter(ref(chapterId)))
		const paragraphTexts = (
			await project.readFile(projectFiles.chapterText(chapterId))
		)
			.toString('utf8')
			.trimEnd()
			.split('\n\n')
		const { bible } = await productionBible(project, volumeId, work.workId)
		const preview = await existing(() =>
			project.read(projectFiles.preview(chapterId)),
		)
		const paragraphs = current.paragraphIds.map((id, i) => ({
			id,
			text: paragraphTexts[i],
		}))
		// The continuity hand-off is the previous chapter's ledger, never a
		// re-read of its published ending (spec §3): the ledger is written at
		// chapter end and carries the exact end-of-chapter stage state plus the
		// narrative delta. Chapters without a ledger file yet — the first, or
		// works interrupted before this pipeline — continue without one.
		const previousId = work.chapterIds[work.chapterIds.indexOf(chapterId) - 1]
		const previousLedger =
			ctx.link === 'none' || !previousId
				? undefined
				: await readLedger(project, previousId)
		const frozenSettings = capturedRules
			? {
					...settings,
					rules: capturedRules.workRules,
					chapterRules: {
						...settings.chapterRules,
						[chapterId]: capturedRules.chapterRules,
					},
				}
			: settings
		const ledgerInput = previousLedger
			? {
					stage: previousLedger.stage,
					narrative: previousLedger.narrative,
				}
			: undefined
		const contextPack = buildContextPack(project, {
			volumeId,
			workId: work.workId,
			chapterId,
			chapter: {
				paragraphIds: current.paragraphIds,
				paragraphs: paragraphs.map(({ text }) => text),
			},
			...(preview ? { preview } : {}),
			bible: {
				character: bible.character,
				relation: bible.relation,
				location: bible.location,
				glossary: bible.glossary,
			},
			settings: frozenSettings,
			...(previousLedger && ledgerInput
				? {
						ledger: {
							chapterId: previousLedger.chapterId,
							...ledgerInput,
						},
					}
				: {}),
		})
		// Every writer-preset field is live configuration (audit E): style and
		// constraints reach the system prompt, temperature/topP/maxTokens reach
		// the model request, replacements rewrite the output before compile.
		const preset: WriteChapterInput['preset'] = {
			style: models.preset.style,
			constraints: models.preset.constraints,
			...(models.preset.temperature !== undefined
				? { temperature: models.preset.temperature }
				: {}),
			...(models.preset.topP !== undefined ? { topP: models.preset.topP } : {}),
			...(models.preset.maxTokens !== undefined
				? { maxTokens: models.preset.maxTokens }
				: {}),
			replacements: [...(models.preset.replacements ?? [])],
		}
		const writeInput: WriteChapterInput = {
			workId: work.workId,
			chapterId,
			language: work.language,
			paragraphs,
			contextPack,
			...(ledgerInput ? { ledger: ledgerInput } : {}),
			settings: frozenSettings,
			proposeMarks: true,
			preset,
		}
		let i = 0
		const scriptOptions = {
			assets: (await art(signal).registry()).entries,
			speakers: bible.character.map(({ id }) => id),
			customMarks: Object.keys(settings.customMarks),
			makeId: (size: number) =>
				createHash('sha256')
					.update(`${chapterId}/${++i}`)
					.digest('hex')
					.slice(0, size),
		}
		return {
			writeInput,
			scriptOptions,
			current,
			bible,
			paragraphs,
			settings: frozenSettings,
			preview,
			language: work.language,
			characterIds: bible.character.map(({ id }) => id),
			previousNarrative: previousLedger?.narrative,
		}
	}

	/**
	 * Kernel run context for one role connection (spec §2.1): buildTextModel,
	 * createTextStream over the replay fetch, usage attributed to `phase`, and
	 * the project database for the run journal. The journal is the resume
	 * mechanism — the writing path keeps no checkpoint files of its own.
	 */
	function writingAgent(
		connection: TextConnection,
		phase: 'write' | 'review',
		signal: AbortSignal | undefined,
		events?: (event: AgentEvent) => void,
	): AgentContext {
		const model = buildTextModel(connection)
		const stream = createTextStream({ fetch })
		return {
			model,
			stream: (current, context, streamOptions) =>
				usagePhase(phase, () =>
					stream(current, context, {
						...streamOptions,
						apiKey: connection.apiKey,
						signal,
					} as Parameters<typeof stream>[2]),
				),
			apiKey: connection.apiKey,
			db: project.database,
			signal,
			...(events ? { events } : {}),
		}
	}

	function compiled(
		script: string,
		paragraphs: readonly { id: string }[],
		scriptOptions: Omit<Parameters<typeof compileScript>[1], 'paragraphIds'>,
	) {
		const result = compileScript(script, {
			...scriptOptions,
			paragraphIds: paragraphs.map(({ id }) => id),
		})
		if (!result.ok)
			throw new Error(
				result.diagnostics.map(({ message }) => message).join('; '),
			)
		return result
	}

	/**
	 * Chapter-end continuity ledger (spec §4.3): the stage state is derived
	 * from the compiled script and the narrative increment is one small
	 * structured kernel run. Degraded outcomes (policy block, escalation,
	 * model error) never fail the chapter — the ledger simply is not written
	 * and the next chapter continues without it; the caller flags the chapter
	 * for attention through the returned boolean.
	 */
	async function closeLedger(
		chapterId: string,
		scenes: readonly CompiledScene[],
		inputShared: Awaited<ReturnType<typeof input>>,
		signal: AbortSignal,
	) {
		try {
			const result = await prepareLedger(
				work.workId,
				chapterId,
				scenes,
				{
					language: inputShared.language,
					characterIds: inputShared.characterIds,
					...(inputShared.previousNarrative
						? { previous: inputShared.previousNarrative }
						: {}),
					script: formatScript(scenes.map(({ scene }) => scene)),
					source: inputShared.paragraphs
						.map(({ id, text }) => `${id}: ${text}`)
						.join('\n'),
				},
				writingAgent(models.organizer, 'write', signal),
			)
			return {
				clean: result.status === 'ok',
				ledger: 'ledger' in result ? result.ledger : undefined,
			}
		} catch (error) {
			let current: unknown = error
			while (current instanceof Error) {
				if (current instanceof SpendBudgetError) throw error
				current = current.cause
			}
			if (
				signal.aborted ||
				(error instanceof AgentRunError && error.kind === 'cancelled') ||
				(error instanceof Error && error.name === 'AbortError')
			)
				throw error
			if (
				(error instanceof AgentRunError && error.kind === 'model_error') ||
				error instanceof TextModelError
			) {
				// A ledger failure must never poison an otherwise finished chapter:
				// the ledger is a continuity aid, not a gate. The next chapter falls
				// back to no prior ledger, which the writer tolerates by design.
				return { clean: false }
			}
			throw error
		}
	}

	async function commitChapter(
		ctx: StepContext,
		inputRevision: string,
		script: string,
		ledger: Awaited<ReturnType<typeof closeLedger>>['ledger'],
		marks?: readonly ProposedMark[],
		preserveLedger = false,
	) {
		const ledgerFile = projectFiles.ledger(ctx.chapterId)
		const files = new Map<string, string | Uint8Array | null>([
			[draft(ctx.chapterId), script],
		])
		if (ledger)
			files.set(ledgerFile.path, encodeProjectDocument(ledgerFile, ledger))
		else if (!preserveLedger) files.set(ledgerFile.path, null)
		await withResourceLock(
			project,
			[`chapter:${ctx.chapterId}`, `settings:${work.workId}`],
			async () => {
				ctx.signal.throwIfAborted()
				if (ctx.attempt) {
					await commitProductionCheckpoint(
						project,
						ctx.attempt,
						inputRevision,
						files,
						marks === undefined
							? { stage: 'review' }
							: {
									stage: 'write',
									marks: await prepareMarkSuggestions(
										project,
										volumeId,
										ctx,
										marks,
									),
								},
						ctx.signal,
					)
				} else {
					for (const [path, content] of files)
						if (content === null) await project.removeFile(path)
						else await project.writeFile(path, content)
					if (marks !== undefined)
						await replaceMarkSuggestions(project, volumeId, ctx, marks)
				}
			},
		)
	}

	async function step<T>(run: () => Promise<T>) {
		try {
			return await run()
		} catch (error) {
			// Kernel runs wrap the underlying model failure in an AgentRunError
			// that carries the same provider classification on `code`; read it
			// off either shape so a transport outage (network/429) or a
			// moderation refusal classifies as a retryable step failure rather
			// than an opaque final one. Anything else stays a final failure.
			const code =
				error instanceof TextModelError
					? error.code
					: error instanceof AgentRunError
						? error.code
						: undefined
			const retriesUsed =
				error instanceof TextModelError || error instanceof AgentRunError
					? error.retriesUsed
					: undefined
			const retryOwner =
				error instanceof TextModelError || error instanceof AgentRunError
					? error.retryOwner
					: undefined
			if (code === 'timed_out')
				throw new ProductionTaskError(
					'final',
					error instanceof Error ? error.message : String(error),
					'timed_out',
					{ retriesUsed, retryOwner },
				)
			if (code === 'network' || code === 'moderation')
				throw new ProductionTaskError(
					code === 'moderation' ? 'moderation' : 'transient',
					error instanceof Error ? error.message : String(error),
					code,
					{ retriesUsed, retryOwner },
				)
			throw error
		}
	}
	const worker: ProductionWorker = {
		write: (ctx) =>
			step(async () => {
				const shared = await input(ctx, !ctx.resumingBudget)
				// Plan once, then write scenes in order against the plan — the
				// orchestration lives inside the pipeline; the worker supplies the
				// context pack, the ledger and the writer connection, and consumes
				// the compiled chapter. Journal reuse (per scene, keyed by input
				// hash) replaces the former per-chapter resume checkpoint file.
				const result: WriteChapterResult = await writeChapterScript(
					shared.writeInput,
					{
						connection: models.writer,
						script: shared.scriptOptions,
						signal: ctx.signal,
						fetch,
						db: project.database,
						...(ctx.execution ? { execution: ctx.execution } : {}),
					},
				)
				// Content-policy blocks are rewritten per scene with the red lines
				// (spec §4.9): only the blocked scene is rewritten, never the
				// chapter, and the red-lined rewrite is itself a single scene.write
				// run — journal reuse keeps every other scene untouched. A scene
				// still blocked afterwards stays in the draft as its best-effort
				// text and is flagged below.
				const scenes = [...result.scenes]
				let script = result.script
				const stillBlocked: number[] = []
				if (result.policyBlockedScenes.length) {
					// The red line rides per rewrite, never chapter-wide: scene.write
					// renders it as the mandatory constraint of this one run while the
					// other scenes keep their journal-reused results untouched. The
					// rewrite keys on the plan scene's original range, so a retry
					// reuses it through the journal instead of writing again.
					const redLines = [
						'Keep the adaptation non-graphic. Use implication instead of explicit detail.',
					]
					for (const index of result.policyBlockedScenes) {
						ctx.signal.throwIfAborted()
						const blocked = scenes[index]
						if (!blocked) continue
						const planScene = result.plan.scenes[index]
						if (!planScene) continue
						const rewritten = await writeOneScene(
							{
								...shared.writeInput,
								redLines,
								scene: planScene,
								rewrite: { currentNvs: blocked.nvs },
							},
							{
								connection: models.writer,
								script: shared.scriptOptions,
								signal: ctx.signal,
								fetch,
								db: project.database,
								...(ctx.execution ? { execution: ctx.execution } : {}),
							},
						)
						if (rewritten.policyBlocked) {
							stillBlocked.push(index)
							continue
						}
						scenes[index] = {
							...blocked,
							nvs: rewritten.nvs,
							needsAttention: rewritten.needsAttention,
							proposedMarks: [
								...blocked.proposedMarks,
								...rewritten.proposedMarks,
							],
						}
					}
					script = scenes.map(({ nvs }) => nvs.trimEnd()).join('\n\n')
				}
				ctx.signal.throwIfAborted()
				// A chapter that does not compile cannot advance to review or
				// stage, so the step fails here with compiler diagnostics. The run journal
				// preserves every finished scene, so a retry only rewrites the
				// broken ones instead of the chapter. Partial scenes that do
				// compile advance normally and are flagged below.
				// A locally invalid scene can compile with the chapter's stage state.
				// Recompile that best-effort draft to preserve its generated line IDs.
				const canReuseCompile =
					script === result.script &&
					(!result.ok || !scenes.some(({ diagnostics }) => diagnostics))
				const output = canReuseCompile
					? {
							ok: result.ok,
							scenes: result.compiled,
							diagnostics: result.compileDiagnostics ?? [],
						}
					: compileScript(script, {
							...shared.scriptOptions,
							paragraphIds: shared.paragraphs.map(({ id }) => id),
							sceneIds: undefined,
						})
				if (!output.ok)
					throw new Error(
						`Chapter script does not compile: ${output.diagnostics
							.map(({ message }) => message)
							.join('; ')}`,
					)
				// The ledger closes on what was actually written — even partial
				// scenes carry continuity facts the next chapter needs.
				const { clean: ledgerClean, ledger } = await closeLedger(
					ctx.chapterId,
					output.scenes,
					shared,
					ctx.signal,
				)
				// Attention is judged on the post-rewrite scenes, not the
				// pre-rewrite chapter aggregate: a scene whose moderation block was
				// rewritten clean no longer needs attention (spec §4.9) — only a
				// degraded plan, a still-blocked scene, or a scene that never
				// converged does.
				const needsAttention =
					result.plan.needsAttention ||
					result.plan.failure?.kind === 'policy_blocked' ||
					stillBlocked.length > 0 ||
					scenes.some((scene) => scene.needsAttention)
				if (needsAttention || !ledgerClean)
					ctx.recordStepIssue?.(
						stillBlocked.length
							? `${stillBlocked.length} 个场景被内容审核拦截，降敏重写仍被拦截，剧本可能需要人工处理。`
							: '写作未完全通过校验，剧本可能需要人工处理。',
					)
				await commitChapter(
					ctx,
					contentRevision(shared.writeInput),
					script,
					ledger,
					[
						...new Map(
							scenes
								.flatMap(({ proposedMarks }) => proposedMarks)
								.map((mark) => [mark.name, mark] as const),
						).values(),
					],
				)
			}),
		review: (ctx) =>
			step(async () => {
				const shared = await input(ctx)
				const script = (await project.readFile(draft(ctx.chapterId))).toString()
				const beforeScenes = compiled(
					script,
					shared.paragraphs,
					shared.scriptOptions,
				).scenes
				// Fidelity and style review run per scene in parallel inside the
				// pipeline; revision applies line-anchored edits, verification
				// re-checks them at most twice, and surviving blockers flag the
				// chapter instead of failing it (spec §4.4).
				const outcome: ReviewOutcome = await reviewChapter(
					{
						chapterId: ctx.chapterId,
						language: shared.language,
						paragraphs: shared.paragraphs,
						terms: Object.fromEntries(
							shared.bible.glossary.map(({ original, written }) => [
								original,
								written,
							]),
						),
						...(shared.preview?.summary
							? { preview: shared.preview.summary }
							: {}),
						bible: JSON.stringify(shared.bible),
						settings: shared.settings,
					},
					{
						scenes: beforeScenes,
					},
					{
						writer: models.writer,
						reviewer: models.reviewer,
						script: shared.scriptOptions,
						concurrency: models.textConcurrency,
						preset: shared.writeInput.preset,
						signal: ctx.signal,
						...(ctx.execution ? { execution: ctx.execution } : {}),
						fetch,
						db: project.database,
						workId: work.workId,
					},
				)
				ctx.signal.throwIfAborted()
				// Revision changes what the chapter established: close the ledger
				// on the revised script so next chapter's continuity is accurate.
				const { clean: ledgerClean, ledger } = await closeLedger(
					ctx.chapterId,
					outcome.scenes,
					shared,
					ctx.signal,
				)
				if (outcome.needsAttention || !ledgerClean)
					ctx.recordStepIssue?.(
						outcome.remainingBlockers.length
							? `审稿仍有 ${outcome.remainingBlockers.length} 条未解决的问题，剧本可能需要人工处理。`
							: '审稿未完全通过，剧本可能需要人工处理。',
					)
				const revised = formatScript(outcome.scenes.map(({ scene }) => scene))
				const unchanged =
					revised === formatScript(beforeScenes.map(({ scene }) => scene))
				await commitChapter(
					ctx,
					contentRevision([shared.writeInput, script]),
					revised,
					ledger,
					undefined,
					unchanged,
				)
			}),

		stage: (ctx) =>
			step(async () => {
				const { current, paragraphs, scriptOptions } = await input(ctx)
				const bible = (await productionBible(project, volumeId, work.workId))
					.art
				const service = art(ctx.signal)
				const script = (await project.readFile(draft(ctx.chapterId))).toString()
				const limit = await settledChapterImageBudget(
					project.database,
					work.workId,
					ctx.signal,
					currentBudget(),
				)
				const registry = await service.registry()
				const previousBases = new Map<string, string>()
				const reusedImages = new Set<string>()
				// Every registered asset's visible description lives in its drawing
				// metadata; the director's reuse check reads them so a declared item
				// that merely paraphrases an existing asset can be rejected with the
				// registered id as the suggestion.
				const assetDescriptions = new Map<string, string>()
				for (const entry of registry.entries) {
					const metadata = await existing(() => drawingMetadata(entry.id))
					if (metadata?.job.description)
						assetDescriptions.set(entry.id, metadata.job.description)
					if (limit === undefined) continue
					if (
						entry.status === 'placeholder' &&
						(await existing(() => project.readFile(entry.path)))
					)
						reusedImages.add(entry.id)
					if (
						entry.status === 'drawn' ||
						!['expression', 'variant'].includes(entry.type)
					)
						continue
					if (metadata && 'baseAssetId' in metadata.job)
						previousBases.set(entry.id, metadata.job.baseAssetId)
				}
				const staged = await directChapterArt(script, bible, registry, {
					main: models.artist,
					fetch,
					customMarks: scriptOptions.customMarks,
					signal: ctx.signal,
					...(ctx.execution ? { execution: ctx.execution } : {}),
					db: project.database,
					workId: work.workId,
					chapterId: ctx.chapterId,
					concurrency: models.textConcurrency,
					assetDescriptions,
					...(ctx.recordStepIssue
						? { recordStepIssue: ctx.recordStepIssue }
						: {}),
					...(limit === undefined
						? {}
						: {
								imageBudget: {
									limit,
									previousBases,
									reusedImages,
									paragraphIds: paragraphs.map(({ id }) => id),
									speakers: scriptOptions.speakers,
								},
							}),
				})
				ctx.signal.throwIfAborted()
				if (staged.trimmed.length) ctx.recordStageTrim?.(staged.trimmed)
				if (staged.unresolved.length)
					ctx.recordStepIssue?.(
						'美术导演未完全通过校验，舞台指令可能需要人工处理。',
					)
				const dependencies = new Map<string, ArtJob>()
				const sceneIds: string[] = []
				await service.register(
					staged.items,
					bible,
					staged.merges,
					undefined,
					async ({ jobs, registry: { entries }, cg }, registryFiles) => {
						const output = compiled(staged.script, paragraphs, {
							...scriptOptions,
							assets: entries,
						})
						const planned = new Map(jobs.map((job) => [job.assetId, job]))
						const byId = new Map(entries.map((entry) => [entry.id, entry]))
						for (const id of playbackAssetIds(output.scenes)) {
							if (byId.get(id)?.status === 'drawn') continue
							const job = planned.get(id) ?? (await drawingMetadata(id)).job
							dependencies.set(id, job)
						}
						for (const job of dependencies.values()) {
							if ('baseAssetId' in job && !dependencies.has(job.baseAssetId)) {
								const base =
									planned.get(job.baseAssetId) ??
									(
										await existing(() => drawingMetadata(job.baseAssetId)).then(
											(metadata) =>
												metadata ?? confirmedPortrait(job.baseAssetId, bible),
										)
									).job
								dependencies.set(base.assetId, base)
							}
						}
						const files = new Map<string, string | Uint8Array>()
						for (const job of jobs) {
							ctx.signal.throwIfAborted()
							files.set(
								drawing(job.assetId),
								JSON.stringify({
									job,
									cg: staged.cgReferences.get(job.assetId),
								}),
							)
						}
						for (const { scene } of output.scenes) {
							if (!scene.id) throw new Error('Missing compiled scene ID')
							sceneIds.push(scene.id)
							ctx.signal.throwIfAborted()
							files.set(
								projectFiles.scene(ref(ctx.chapterId), scene.id),
								formatScript([scene]),
							)
						}
						for (const [path, content] of registryFiles)
							files.set(path, content)
						ctx.signal.throwIfAborted()
						const chapterFile = projectFiles.chapter(ref(ctx.chapterId))
						files.set(
							chapterFile.path,
							encodeProjectDocument(chapterFile, { ...current, cg, sceneIds }),
						)
						if (ctx.attempt)
							await commitProductionCheckpoint(
								project,
								ctx.attempt,
								contentRevision([script, bible, registry]),
								files,
								{ stage: 'stage', dependencies: [...dependencies.values()] },
								ctx.signal,
							)
						else {
							for (const [path, content] of files)
								await project.writeFile(path, content)
						}
					},
				)
				return [...dependencies.values()]
			}),
		async isDrawn(_workId, job) {
			const item = (await art().registry()).entries.find(
				({ id }) => id === job.assetId,
			)
			return (
				item?.status === 'drawn' &&
				!!(await existing(() => project.readFile(item.path)))
			)
		},
		draw(job, ctx) {
			return step(async () => {
				const metadata = await drawingMetadata(job.assetId)
				return art(ctx.signal, undefined, replay, ctx.desensitized).draw(
					metadata.job,
					(await productionBible(project, volumeId, work.workId)).art,
					metadata.cg,
					ctx.replacePlaceholder,
					ctx.framingRecovery,
					ctx.candidateCount,
				)
			}).catch((error: unknown) => {
				if (
					(error instanceof AgentRunError || error instanceof TextModelError) &&
					error.code === 'reasoning_limit'
				)
					throw new ProductionTaskError('reasoning_limit', error.message)
				throw error
			})
		},
		placeholder(job, issue, signal) {
			return art(signal).savePlaceholder(job.assetId, issue)
		},
		async pickAssetCandidate(_workId, assetId, candidateId, attempt) {
			await art().pickCandidate(assetId, candidateId, attempt)
		},
	}
	// Portraits picked at visual approval are registered without a drawing job.
	async function confirmedPortrait(assetId: string, bible: ArtBible) {
		const [characterId] = assetId.split('/')
		const character = bible.characters.find(({ id }) => id === characterId)
		if (!character) throw new Error(`No drawing record for ${assetId}`)
		const [job] = planArt(
			[{ id: assetId, kind: 'character', description: character.name }],
			bible,
			{ formatVersion, entries: [] },
		).jobs
		if (!job) throw new Error(`No drawing record for ${assetId}`)
		return { job, cg: undefined }
	}
	async function drawingMetadata(
		id: string,
	): Promise<{ job: ArtJob; cg?: CgReferences }> {
		return JSON.parse((await project.readFile(drawing(id))).toString())
	}
	return {
		worker: usageMethods(worker, project, work.workId, 'write'),
		art,
		imageConcurrency: () => models.image.concurrency,
		rewriteScene: (
			chapterId: string,
			scene: { sourceIds: readonly string[]; nvs: string; instruction: string },
			signal: AbortSignal,
		) =>
			withUsage(project, work.workId, 'write', () =>
				step(async () => {
					const shared = await input(
						{
							workId: work.workId,
							chapterId,
							link: 'none',
							signal,
						},
						false,
						true,
					)
					const sourceIds = scene.sourceIds
					const positions = shared.writeInput.paragraphs.flatMap(
						({ id }, index) => (sourceIds.includes(id) ? [index] : []),
					)
					if (!positions.length) throw new Error('所选原文不属于这个场景。')
					const ordered = positions.map(
						(index) => shared.writeInput.paragraphs[index].id,
					)
					// The editor rewrite runs the same scene.write kernel as the
					// production write (spec §4.3): a synthetic single-scene plan over
					// the scene's own source range, the full chapter paragraphs left
					// intact so the read_source tool keeps its out-of-range context.
					// Speaker validation comes from the compile: the cast the scene
					// already uses is what the rewrite may use. NVS text lines are
					// `speaker: text` or `speaker (inner): text`; anything else —
					// scene/source headers, narration, @-commands — carries no cast.
					const speakers = [
						...new Set(
							[...scene.nvs.matchAll(/^(\S+?)(?:\s+\(inner\))?:\s/gmu)].map(
								(match) => match[1],
							),
						),
					].filter((id) => shared.scriptOptions.speakers.includes(id))
					const outcome = await writeOneScene(
						{
							...shared.writeInput,
							proposeMarks: false,
							scene: {
								index: 0,
								title: chapterId,
								from: ordered[0],
								to: ordered.at(-1) ?? ordered[0],
								cast: speakers,
								beats: [
									`Rewrite the existing scene following the creator instruction; keep everything the instruction does not touch.`,
								],
								targetLines: scene.nvs.split('\n').length,
							},
							rewrite: {
								instruction: scene.instruction,
								currentNvs: scene.nvs,
							},
						},
						{
							connection: models.writer,
							script: shared.scriptOptions,
							signal,
							fetch,
							db: project.database,
						},
					)
					signal.throwIfAborted()
					if (outcome.policyBlocked)
						throw new ProductionTaskError(
							'moderation',
							'场景重写被内容审核拦截。',
						)
					// A rewrite that never converged is not a proposal: the diff
					// the creator would confirm must compile, otherwise applying it
					// breaks the published chapter (needsAttention marks partial,
					// escalated and non-compiling outcomes alike).
					if (outcome.needsAttention)
						throw new Error(
							`场景重写未通过校验${outcome.unresolved.length ? `：${outcome.unresolved[0].reason}` : '，请换个写法重试。'}`,
						)
					const output = compileScript(outcome.nvs, {
						...shared.scriptOptions,
						paragraphIds: ordered,
						sceneIds: undefined,
					})
					if (!output.ok || output.scenes.length !== 1)
						throw new Error('A scene rewrite must return exactly one scene')
					return output.scenes[0].scene
				}),
			),
		async redraw(
			assetId: string,
			target: { path: string; instruction?: string },
			signal: AbortSignal,
		) {
			const bible = (await productionBible(project, volumeId, work.workId)).art
			const metadata =
				(await existing(() => drawingMetadata(assetId))) ??
				(await confirmedPortrait(assetId, bible))
			const imageGenerationReplay =
				(replay?.mode ?? process.env.NL_REPLAY) === 'record'
					? { ...replay, fallbackDirectory: undefined, reuseRecorded: false }
					: undefined
			return art(signal, imageGenerationReplay).redraw(
				metadata.job,
				bible,
				metadata.cg,
				target,
			)
		},
		adoptImage: (...args: Parameters<ArtProduction['adopt']>) =>
			art().adopt(...args),
		setModels(next: typeof models) {
			models = next
		},
	}
}
