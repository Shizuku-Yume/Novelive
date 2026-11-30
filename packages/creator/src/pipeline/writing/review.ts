import { defaultWorkSettings } from '@novelive/format/model'
import {
	type CompiledScene,
	compileScript,
	formatScene,
} from '@novelive/format/script'
import { pool, runStructured } from '../../agent/index.js'
import type {
	ReviewInput,
	ReviewIssue,
	ReviewOptions,
	ReviewOutcome,
} from './review-contract.js'
import { reviewContext, reviewSceneLanes } from './review-lanes.js'
import { type RevisionInput, revisionSpec } from './review-revision.js'
import {
	lineIdsOf,
	sceneParagraphs,
	taggedSource,
} from './review-source-select.js'
import {
	type VerdictValue,
	type VerifyInput,
	verificationSpec,
} from './review-verify-fixes.js'

/**
 * Public entry of the chapter review loop (spec §4.4). The contract types
 * live in `review-contract.ts`; the lane specs in `review-fidelity.ts` /
 * `review-style.ts`, the revision spec in `review-revision.ts`, the
 * verify-fixes spec in `review-verify-fixes.ts`, and the first-round lane
 * orchestration in `review-lanes.ts`. This file owns the end-to-end
 * orchestration: rounds and the minor-issue policy.
 */

export type {
	ReviewCategory,
	ReviewInput,
	ReviewIssue,
	ReviewOptions,
	ReviewOutcome,
	ReviewSeverity,
	SourceParagraph,
} from './review-contract.js'
export { maxVerifyRounds } from './review-contract.js'
export type { RevisionEdit, RevisionOutput } from './review-revision.js'
export { applyRevisionEdits } from './review-revision.js'

import { maxVerifyRounds } from './review-contract.js'

/**
 * Review one chapter end to end (spec §4.4): per scene, fidelity and style
 * lanes in parallel; scenes concurrent; revision by line-anchored edits
 * covering blocker/major only; verify-fixes re-checks bounded by
 * `maxVerifyRounds`; remaining blockers surface as `needsAttention` — this
 * function throws only for errors such as transport failure or cancellation.
 */
export async function reviewChapter(
	chapter: ReviewInput,
	draft: { scenes: CompiledScene[] },
	options: ReviewOptions,
): Promise<ReviewOutcome> {
	const settings = chapter.settings ?? defaultWorkSettings()
	if (!settings.fidelityReview && !settings.styleReview)
		return {
			scenes: draft.scenes,
			issues: [],
			remainingBlockers: [],
			revised: false,
			needsAttention: false,
			policyBlocked: [],
		}

	const lanes = pool(Math.max(1, Math.floor(options.concurrency ?? 6)))

	// --- round 0: initial review; scenes concurrent, lanes parallel ---------
	const batchAbort = new AbortController()
	const parentSignals: AbortSignal[] = []
	if (options.signal) parentSignals.push(options.signal)
	if (options.execution) parentSignals.push(options.execution.signal)
	const signal = AbortSignal.any([batchAbort.signal, ...parentSignals])
	signal.throwIfAborted()
	const reviewer = reviewContext(options.reviewer, { ...options, signal })
	const settled = await Promise.allSettled(
		draft.scenes.map((compiled) =>
			lanes.run(
				async () => {
					try {
						return await reviewSceneLanes(
							chapter,
							compiled.scene,
							settings,
							reviewer,
							options,
							batchAbort,
						)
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
	const reviewed = settled.map((result) => {
		if (result.status === 'rejected') throw result.reason
		return result.value
	})
	// Chapter-wide stable issue ids, deduped on content fingerprint.
	const allIssues: ReviewIssue[] = []
	const seen = new Set<string>()
	const stamp = (issue: ReviewIssue): ReviewIssue | undefined => {
		const fingerprint = JSON.stringify([
			issue.category,
			issue.severity,
			issue.sourceRef,
			issue.scriptRef.lineIds,
			issue.problem,
		])
		if (seen.has(fingerprint)) return undefined
		seen.add(fingerprint)
		const stamped = {
			...issue,
			id: `rv${String(allIssues.length + 1).padStart(2, '0')}`,
		}
		allIssues.push(stamped)
		return stamped
	}

	const policyBlocked: { sceneId?: string }[] = []
	type SceneState = {
		index: number
		scene: CompiledScene['scene']
		sceneText: string
		open: ReviewIssue[]
		failed: boolean
		revised: boolean
	}
	const states: SceneState[] = draft.scenes.map((compiled, index) => {
		const lanesOut = reviewed[index]
		const sceneIssues: ReviewIssue[] = []
		let failed = false
		for (const lane of [lanesOut.fidelity, lanesOut.style]) {
			if (!lane) continue
			if (lane.kind === 'policy_blocked') {
				policyBlocked.push({ sceneId: compiled.scene.id })
				failed = true
				continue
			}
			if (lane.kind === 'failed') {
				failed = true
				continue
			}
			for (const issue of lane.issues) {
				const stamped = stamp(issue)
				if (stamped) sceneIssues.push(stamped)
			}
		}
		return {
			index,
			scene: compiled.scene,
			sceneText: formatScene(compiled.scene),
			// minor findings are reported but never revised (spec §4.4).
			open: sceneIssues.filter((issue) => issue.severity !== 'minor'),
			failed,
			revised: false,
		}
	})

	// --- fix + verify loop per scene, verify rounds bounded -----------------
	const fixAbort = new AbortController()
	const fixSignal = AbortSignal.any([fixAbort.signal, ...parentSignals])
	const fixOptions = { ...options, signal: fixSignal }
	const contexts = {
		reviewer: reviewContext(options.reviewer, fixOptions),
		writer: reviewContext(options.writer, fixOptions, options.preset),
	}
	const { makeId, speakers, customMarks, ...scriptOptions } = options.script
	const script = {
		...scriptOptions,
		speakers: [...speakers],
		customMarks: customMarks ? [...customMarks] : undefined,
	}
	const fixScene = async (state: SceneState) => {
		for (let round = 1; round <= maxVerifyRounds; round++) {
			fixSignal.throwIfAborted()
			const paragraphs = sceneParagraphs(chapter, state.scene)
			const revisionInput: RevisionInput = {
				language: chapter.language,
				sceneText: state.sceneText,
				sourceText: taggedSource(paragraphs),
				issues: state.open.map((issue) => ({
					id: issue.id,
					category: issue.category,
					severity: issue.severity,
					lineIds: issue.scriptRef.lineIds,
					problem: issue.problem,
					...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
				})),
				lineIds: lineIdsOf(state.scene),
				// Compile settings participate in the revision journal's input hash.
				script: {
					...script,
					paragraphIds: paragraphs.map(({ id }) => id),
					sceneIds: state.scene.id ? [state.scene.id] : undefined,
				},
				...(options.preset
					? {
							preset: {
								...(options.preset.temperature !== undefined
									? { temperature: options.preset.temperature }
									: {}),
								...(options.preset.topP !== undefined
									? { topP: options.preset.topP }
									: {}),
								...(options.preset.maxTokens !== undefined
									? { maxTokens: options.preset.maxTokens }
									: {}),
								replacements: options.preset.replacements.map(
									({ find, replace }) => ({ find, replace }),
								),
							},
						}
					: {}),
			}
			const revision = await runStructured(
				{
					...revisionSpec(options.preset?.maxTokens),
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: state.scene.id,
						key: `review:fix:${chapter.chapterId}:${state.scene.id ?? state.scene.source.from}:r${round}`,
					},
				},
				revisionInput,
				contexts.writer,
			)
			fixSignal.throwIfAborted()
			if (revision.status === 'policy_blocked') {
				state.failed = true
				return { sceneId: state.scene.id }
			}
			const patched =
				revision.status === 'escalated' ? undefined : revision.value.patch
			if (!patched) {
				state.failed = true
				break
			}
			const trial = compileScript(patched, { ...revisionInput.script, makeId })
			if (!trial.ok || trial.scenes.length !== 1) {
				state.failed = true
				break
			}
			state.scene = trial.scenes[0].scene
			state.sceneText = formatScene(state.scene)
			state.revised = true

			const verification = await runStructured(
				{
					...verificationSpec(),
					scope: {
						workId: options.workId,
						stage: 'review',
						chapterId: chapter.chapterId,
						sceneId: state.scene.id,
						key: `review:verify:${chapter.chapterId}:${state.scene.id ?? state.scene.source.from}:r${round}`,
					},
				},
				{
					language: chapter.language,
					findings: state.open.map((issue) => ({
						id: issue.id,
						category: issue.category,
						severity: issue.severity,
						problem: issue.problem,
						...(issue.suggestedFix ? { suggestedFix: issue.suggestedFix } : {}),
						quote: issue.sourceRef.quote,
						paragraphId: issue.sourceRef.paragraphId,
					})),
					sceneText: state.sceneText,
					sourceText: taggedSource(paragraphs),
				} satisfies VerifyInput,
				contexts.reviewer,
			)
			fixSignal.throwIfAborted()
			if (verification.status === 'policy_blocked') {
				state.failed = true
				return { sceneId: state.scene.id }
			}
			if (verification.status === 'escalated') {
				state.failed = true
				break
			}
			const verdicts = new Map<string, VerdictValue>()
			for (const entry of verification.value.results)
				verdicts.set(entry.issueId, entry.status)
			// A missing verdict counts as open: the reviewer saw the finding in
			// its input and did not clear it.
			state.open = state.open.filter(
				(issue) => verdicts.get(issue.id) !== 'fixed',
			)
			if (!state.open.length) break
		}
	}
	const fixed = await Promise.allSettled(
		states
			.filter((state) => state.open.length)
			.map((state) =>
				lanes.run(
					async () => {
						try {
							return await fixScene(state)
						} catch (error) {
							fixAbort.abort(error)
							throw error
						}
					},
					{ signal: fixSignal },
				),
			),
	)
	fixAbort.signal.throwIfAborted()
	fixSignal.throwIfAborted()
	for (const result of fixed) {
		if (result.status === 'rejected') throw result.reason
		if (result.value) policyBlocked.push(result.value)
	}
	let needsAttention = states.some((state) => state.failed)

	// --- final chapter-wide compile with stable ids --------------------------
	const anyRevised = states.some((state) => state.revised)
	let finalScenes = draft.scenes
	if (anyRevised) {
		const text = states.map((state) => state.sceneText).join('\n\n')
		const compiled = compileScript(text, {
			...script,
			makeId,
			paragraphIds: chapter.paragraphs.map(({ id }) => id),
			previous: draft.scenes.map(({ scene }) => scene),
			sceneIds: draft.scenes
				.map(({ scene }) => scene.id)
				.filter((id): id is string => id !== undefined),
		})
		if (compiled.ok) {
			finalScenes = compiled.scenes
		} else {
			// The revision must never make the chapter worse: fall back to the
			// original scenes wholesale and flag the chapter.
			needsAttention = true
		}
	}

	const remainingBlockers: ReviewIssue[] = []
	for (const state of states)
		for (const issue of state.open) remainingBlockers.push(issue)
	if (remainingBlockers.some((issue) => issue.severity === 'blocker'))
		needsAttention = true

	return {
		scenes: finalScenes,
		issues: allIssues,
		remainingBlockers,
		revised: anyRevised && finalScenes !== draft.scenes,
		needsAttention,
		policyBlocked,
	}
}
