import { createHash } from 'node:crypto'
import {
	arr,
	bool,
	int,
	lit,
	obj,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	biblePatchSchema,
	type ChapterPreview,
	entityId,
	glossaryPatchSchema,
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
	version,
} from '@novelive/format/model'
import { type ModelIdentityInput, modelIdentity } from '../agent/index.js'
import type { TextConnection } from '../models/text'
import type { Project } from '../project'
import { existing } from './patch/read'

/**
 * Volume synthesis preparation and fingerprinting: the persisted result
 * document schema, the input fingerprint that keys journal reuse, the series
 * chapter provenance validation, and the deterministic per-chapter progress
 * extraction. Everything here is deterministic — no model calls.
 */

const open = { open: true } as const
const resultSchema = obj(
	{
		...version,
		volumeId: entityId,
		overview: str(),
		chapters: arr(obj({ chapterId: entityId, progress: str() }, open)),
		biblePatch: biblePatchSchema,
		glossaryPatch: glossaryPatchSchema,
		conflicts: biblePatchSchema,
		glossaryConflicts: glossaryPatchSchema,
		arcs: opt(
			arr(
				obj(
					{
						id: entityId,
						title: str(),
						summary: str(),
						firstChapterId: entityId,
						lastChapterId: entityId,
					},
					open,
				),
			),
		),
		failures: opt(
			arr(
				obj(
					{ entityId: str(), kind: str(), status: str(), reason: str() },
					open,
				),
			),
		),
		bibleRevision: opt(str()),
		bibleBase: opt(arr(obj({ kind: str(), id: str(), revision: str() }, open))),
		quarantined: opt(bool()),
		skipped: opt(int()),
		inputFingerprint: opt(str()),
		baseVersion: opt(lit(1)),
	},
	open,
)
export type VolumeSynthesis = Static<typeof resultSchema>

export function synthesisFiles(volumeId: string) {
	const dir = projectFiles
		.skeleton(volumeId)
		.path.slice(0, -'skeleton.json'.length)
	return {
		result: {
			path: `${dir}synthesis.json`,
			schema: resultSchema,
		} satisfies ProjectDocument<VolumeSynthesis>,
	}
}

export interface SynthesisOptions {
	connection: TextConnection
	language: string
	requirements?: string
	incremental?: boolean
	/** Digests of earlier volumes, carried into the arcs pass as context. */
	previousDigests?: readonly { summary: string }[]
	scope?: ProjectScope
	/** Bypass journal reuse and re-run every unit (still records runs and events in the journal). */
	rerun?: boolean
	/** Text-stage parallelism; defaults to 6 like every other stage. */
	concurrency?: number
	signal?: AbortSignal
	fetch?: typeof globalThis.fetch
	commitPublication?: () => void
	/**
	 * Fired once per committed synthesis publication (same audited commit as
	 * `commitPublication`): the volume's bible patch is now visible and every
	 * open surface holding bible state should reload. The production runtime
	 * wires this to the `bible.changed` event with reason `synthesis`.
	 */
	notifyPublication?: (volumeId: string) => void
	progress?: SynthesisProgress
}

/** Live progress hook: units are synthesis model runs; `step` names the
 * current pipeline step (disambiguate/importance/cards/arcs) so the
 * preparation snapshot can show what the volume synthesis is doing. */
export type SynthesisProgress = {
	onUnit?: (outcome: 'ok' | 'degraded' | 'error') => void
	onStep?: (step: string) => void
}

export const hash = (value: unknown) =>
	createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function synthesisInputFingerprint(input: {
	previews: readonly ChapterPreview[]
	digestSummary: string
	previousDigests?: readonly { summary: string }[]
	language: string
	requirements?: string
	model: ModelIdentityInput
	incremental?: boolean
}): string {
	return hash({
		previews: input.previews,
		digestSummary: input.digestSummary,
		previousDigests: (input.previousDigests ?? []).map(
			(entry) => entry.summary,
		),
		language: input.language,
		requirements: input.requirements ?? '',
		model: modelIdentity(input.model),
		incremental: input.incremental ?? false,
	})
}

export function excerpt(text: string, limit = 280): string {
	return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

export async function seriesChapterIds(
	project: Project,
	volumeId: string,
	chapterIds: readonly string[],
) {
	const series = await project.read(projectFiles.series)
	const volumes = await Promise.all(
		series.volumeIds.map((id) =>
			existing(() => project.read(projectFiles.volume(id))),
		),
	)
	const indexed = await Promise.all(
		volumes.flatMap((volume) =>
			volume
				? [
						Promise.all(
							volume.workIds.map((id) =>
								project.read(projectFiles.work(volume.volumeId, id)),
							),
						).then((works) => ({
							volumeId: volume.volumeId,
							chapters: works.flatMap((work) => work.chapterIds),
						})),
					]
				: [],
		),
	)
	const current = indexed.find((volume) => volume.volumeId === volumeId)
	const currentIds = new Set(current?.chapters)
	if (current && chapterIds.some((id) => !currentIds.has(id)))
		throw new Error('Synthesis chapter IDs must belong to this volume')
	return new Set([
		...indexed.flatMap((volume) => volume.chapters),
		...chapterIds,
	])
}

type ProgressNote = { chapterId: string; progress: string }

/**
 * Deterministic per-chapter progress: the first timeline note when present
 * (the preview contract puts the decisive plot action first), otherwise the
 * first sentence of the chapter summary.
 */
export function chapterProgress(
	previews: readonly Pick<
		ChapterPreview,
		'chapterId' | 'summary' | 'timelineNotes'
	>[],
): ProgressNote[] {
	return previews.map((preview) => {
		const note = preview.timelineNotes[0]?.trim()
		if (note)
			return { chapterId: preview.chapterId, progress: excerpt(note, 400) }
		const summary = preview.summary.trim()
		const firstSentence =
			summary.split(/(?<=[。！？.!?])/u)[0]?.trim() || summary
		return {
			chapterId: preview.chapterId,
			progress: excerpt(firstSentence, 200),
		}
	})
}
