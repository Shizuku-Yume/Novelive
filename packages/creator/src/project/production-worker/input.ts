import { createHash } from 'node:crypto'
import { type ContinuityLedger, projectFiles } from '@novelive/format/model'
import { compileScript } from '@novelive/format/script'
import type { AgentContext, AgentEvent } from '../../agent/index.js'
import { buildContextPack } from '../../context/index.js'
import { withResourceLock } from '../../editor/history/storage'
import {
	type CapturedChapterRules,
	captureChapterRules,
} from '../../editor/rules'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../../models/text'
import type { WriteChapterInput } from '../../pipeline/writing'
import {
	assemblePublishedScript,
	readLedger,
} from '../../pipeline/writing/ledger'
import type { StepContext } from '../../scheduler/chapter'
import { existing } from '../../synthesis/patch'
import { usagePhase } from '../../usage'
import { ledgerHandoff } from './ledger'
import { productionBible } from './models'
import type { WorkerState } from './state'

/**
 * Per-chapter rules capture: rules freeze when a chapter task starts and stay
 * frozen for the duration of its in-flight run; a fresh start re-captures.
 */
export async function rulesFor(
	state: WorkerState,
	chapterId: string,
	hasWorkRow: boolean,
	fresh: boolean,
) {
	if (fresh) state.frozenRules.delete(chapterId)
	if (state.frozenRules.has(chapterId)) return state.frozenRules.get(chapterId)
	const captured: CapturedChapterRules | undefined = hasWorkRow
		? await captureChapterRules(
				state.project,
				state.volumeId,
				state.work.workId,
				chapterId,
			)
		: undefined
	state.frozenRules.set(chapterId, captured)
	return captured
}

/**
 * Chapter input assembly: source paragraphs, context pack, frozen settings and
 * rules, the previous chapter's ledger hand-off, writer preset and script
 * compile options for one chapter step.
 */
export async function input(
	state: WorkerState,
	ctx: StepContext,
	fresh = false,
	freshRulesPerCall = false,
) {
	const { project, volumeId, work, models } = state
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
				: await rulesFor(state, chapterId, hasWorkRow, fresh)
			: undefined
	const current = await project.read(projectFiles.chapter(state.ref(chapterId)))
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
	const paragraphs = current.paragraphIds.map((id, index) => ({
		id,
		text: paragraphTexts[index],
	}))
	let sequence = 0
	const scriptOptions = {
		assets: (await state.art(signal).registry()).entries,
		speakers: bible.character.map(({ id }) => id),
		customMarks: Object.keys(settings.customMarks),
		makeId: (size: number) =>
			createHash('sha256')
				.update(`${chapterId}/${++sequence}`)
				.digest('hex')
				.slice(0, size),
	}
	// The continuity hand-off is the previous chapter's ledger, never a
	// re-read of its published ending (spec §3): the ledger is written at
	// chapter end and carries the exact end-of-chapter stage state plus the
	// narrative delta. Chapters without a ledger file yet — the first, or
	// works interrupted before this pipeline — continue without one. The
	// ledger carries a digest of the script it was derived from: an edit of
	// the published chapter (editor line edits and scene rewrites write only
	// the scene files) leaves the file behind, so the hand-off is rebuilt
	// from the current script through the same prepareLedger path instead of
	// writing this chapter from stale continuity.
	const previousId = work.chapterIds[work.chapterIds.indexOf(chapterId) - 1]
	let previousLedger: ContinuityLedger | undefined
	if (ctx.link !== 'none' && previousId) {
		const ref = state.ref(previousId)
		const previousChapter = await project.read(projectFiles.chapter(ref))
		// A chapter that never staged has no scene files — and no meaningful
		// hand-off either: its ledger, when one exists, predates the scene
		// files and can only be a draft artifact of an interrupted run.
		if (!previousChapter.sceneIds.length) {
			previousLedger = undefined
		} else {
			const sceneTexts = await Promise.all(
				previousChapter.sceneIds.map(async (sceneId) =>
					(await project.readFile(projectFiles.scene(ref, sceneId))).toString(
						'utf8',
					),
				),
			)
			const published = assemblePublishedScript(sceneTexts)
			const compiled = compileScript(published, {
				...scriptOptions,
				sceneIds: previousChapter.sceneIds,
				paragraphIds: previousChapter.paragraphIds,
			})
			if (!compiled.ok)
				throw new Error(
					`Previous chapter script does not compile: ${compiled.diagnostics
						.map(({ message }) => message)
						.join('; ')}`,
				)
			// The rebuild derives from the previous chapter, so its source lines
			// are the previous chapter's own paragraphs — never this chapter's.
			const previousParagraphTexts = (
				await project.readFile(projectFiles.chapterText(previousId))
			)
				.toString('utf8')
				.trimEnd()
				.split('\n\n')
			// The narrative chain input is what closeLedger passes when the
			// ledger is first written: the narrative of the ledger before it —
			// the previous-previous chapter's, read straight without rebuilding.
			// The stale ledger's own narrative already carries the pre-edit
			// increment and must never seed the rebuild. A missing or stale
			// grandparent ledger ends the chain exactly the way a degraded
			// write close does by design.
			const grandparentId =
				work.chapterIds[work.chapterIds.indexOf(chapterId) - 2]
			const grandparentLedger = grandparentId
				? await readLedger(project, grandparentId)
				: undefined
			previousLedger = await ledgerHandoff(
				state,
				previousId,
				compiled.scenes,
				published,
				{
					language: work.language,
					characterIds: bible.character.map(({ id }) => id),
					paragraphs: previousChapter.paragraphIds.map((id, index) => ({
						id,
						text: previousParagraphTexts[index],
					})),
					...(grandparentLedger
						? { previousNarrative: grandparentLedger.narrative }
						: {}),
				},
				ctx.signal,
			)
		}
	}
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

export type ChapterInput = Awaited<ReturnType<typeof input>>

/**
 * Kernel run context for one role connection (spec §2.1): buildTextModel,
 * createTextStream over the replay fetch, usage attributed to `phase`, and
 * the project database for the run journal. The journal is the resume
 * mechanism — the writing path keeps no checkpoint files of its own.
 */
export function writingAgent(
	state: WorkerState,
	connection: TextConnection,
	phase: 'write' | 'review',
	signal: AbortSignal | undefined,
	events?: (event: AgentEvent) => void,
): AgentContext {
	const model = buildTextModel(connection)
	const stream = createTextStream({ fetch: state.fetch })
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
		db: state.project.database,
		signal,
		...(events ? { events } : {}),
	}
}
