import { projectFiles, type Style } from '@novelive/format/model'
import type { createConfigStore } from '../../config'
import { existing, readBible } from '../../synthesis/patch'
import { validateStyleReferences } from '../../synthesis/style-references'
import type { Project } from '../index'
import type { ProductionStage } from '../production/types'
import { resolveBible } from '../series/resolve'

/**
 * Role model resolution for one production work: every pipeline role's
 * connection plus the writer preset and text concurrency.
 */
export async function productionModels(
	config: ReturnType<typeof createConfigStore>,
	presetId?: string,
	stages?: readonly ProductionStage[],
) {
	// reviewer-visual is the one production role whose resolution validates a
	// capability (vision); a run without the art stage never reviews images.
	// illustration-screening is deliberately NOT resolved here: it is the
	// vision role crop-bearing entity cards run on, but resolving it eagerly
	// would block every production whose visual slot is text-only — including
	// writing-only runs that never import an illustration. Preparation and
	// resynthesis resolve it themselves, tolerating the vision-required
	// rejection exactly like the crop pass does.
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

export type ProductionModels = Awaited<ReturnType<typeof productionModels>>

/**
 * Production bible assembly: the work-scoped bible with the confirmed style
 * (series-approved style wins over work candidates) resolved for the art
 * pipeline.
 */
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
