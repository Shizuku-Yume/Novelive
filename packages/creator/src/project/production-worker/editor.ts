import { compileScript } from '@novelive/format/script'
import type { AgentEvent } from '../../agent/index.js'
import { writeOneScene } from '../../pipeline/writing'
import { ProductionTaskError } from '../../scheduler/chapter'
import { existing } from '../../synthesis/patch'
import { withUsage } from '../../usage'
import { confirmedPortrait, drawingMetadata } from './draw'
import { input } from './input'
import { productionBible } from './models'
import type { WorkerState } from './state'
import { step } from './write-review'

/**
 * Editor operations on a published chapter: single-scene rewrites ride the
 * same scene.write kernel as the production write; redraw re-runs one asset's
 * drawing job, optionally with fresh image-generation recording.
 */
export function rewriteScene(
	state: WorkerState,
	chapterId: string,
	scene: { sourceIds: readonly string[]; nvs: string; instruction: string },
	signal: AbortSignal,
	events?: (event: AgentEvent) => void,
) {
	const { project, work, models, fetch } = state
	return withUsage(project, work.workId, 'write', () =>
		step(async () => {
			const shared = await input(
				state,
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
			const positions = shared.writeInput.paragraphs.flatMap(({ id }, index) =>
				sourceIds.includes(id) ? [index] : [],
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
					...(events ? { events } : {}),
				},
			)
			signal.throwIfAborted()
			if (outcome.policyBlocked)
				throw new ProductionTaskError('moderation', '场景重写被内容审核拦截。')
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
	)
}

export async function redraw(
	state: WorkerState,
	assetId: string,
	target: { path: string; instruction?: string },
	signal: AbortSignal,
) {
	const { project, volumeId, work, replay } = state
	const bible = (await productionBible(project, volumeId, work.workId)).art
	const metadata =
		(await existing(() => drawingMetadata(state, assetId))) ??
		(await confirmedPortrait(assetId, bible))
	const imageGenerationReplay =
		(replay?.mode ?? process.env.NL_REPLAY) === 'record'
			? { ...replay, reuseRecorded: false }
			: undefined
	return state
		.art(signal, imageGenerationReplay)
		.redraw(metadata.job, bible, metadata.cg, target)
}

export function adoptImage(
	state: WorkerState,
	...args: Parameters<ReturnType<WorkerState['art']>['adopt']>
) {
	return state.art().adopt(...args)
}
