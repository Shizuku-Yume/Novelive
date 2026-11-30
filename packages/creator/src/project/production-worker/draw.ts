import { formatVersion } from '@novelive/format/model'
import { AgentRunError } from '../../agent/index.js'
import { TextModelError } from '../../models/text'
import { type ArtBible, type ArtJob, planArt } from '../../pipeline/art'
import type { CgReferences } from '../../pipeline/art/director'
import {
	type DrawContext,
	type DrawJob,
	ProductionTaskError,
} from '../../scheduler/chapter'
import { existing } from '../../synthesis/patch'
import type { ProductionAttempt } from '../production-checkpoint'
import { productionBible } from './models'
import type { WorkerState } from './state'
import { step } from './write-review'

export const drawing = (id: string) => `source/production/art/${id}.json`

export async function drawingMetadata(
	state: WorkerState,
	id: string,
): Promise<{ job: ArtJob; cg?: CgReferences }> {
	return JSON.parse((await state.project.readFile(drawing(id))).toString())
}

// Portraits picked at visual approval are registered without a drawing job.
export async function confirmedPortrait(assetId: string, bible: ArtBible) {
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

export async function isDrawn(
	state: WorkerState,
	_workId: string,
	job: DrawJob,
) {
	const item = (await state.art().registry()).entries.find(
		({ id }) => id === job.assetId,
	)
	return (
		item?.status === 'drawn' &&
		!!(await existing(() => state.project.readFile(item.path)))
	)
}

export function drawStep(state: WorkerState, job: DrawJob, ctx: DrawContext) {
	const { project, volumeId, work, replay } = state
	return step(async () => {
		const metadata = await drawingMetadata(state, job.assetId)
		return state
			.art(ctx.signal, undefined, replay, ctx.desensitized)
			.draw(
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
}

export function placeholder(
	state: WorkerState,
	job: DrawJob,
	issue: string,
	signal: AbortSignal,
) {
	return state.art(signal).savePlaceholder(job.assetId, issue)
}

export async function pickAssetCandidate(
	state: WorkerState,
	_workId: string,
	assetId: string,
	candidateId: string,
	attempt?: ProductionAttempt,
) {
	await state.art().pickCandidate(assetId, candidateId, attempt)
}
