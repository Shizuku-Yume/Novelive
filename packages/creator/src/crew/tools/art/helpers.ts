import type { ProjectScope } from '@novelive/format/model'
import type { DomainProject } from '../../../domain/project'
import type { ArtToolsContext } from './types'

export function workScope(
	ctx: ArtToolsContext,
): Extract<ProjectScope, { level: 'work' }> {
	return {
		level: 'work',
		volumeId: ctx.volumeId,
		workId: ctx.workId,
	}
}

export async function readOptionalProjectBytes(
	project: DomainProject,
	relativePath: string,
): Promise<Buffer | undefined> {
	try {
		if (!(await project.exists(relativePath))) {
			return undefined
		}
		return await project.readFile(relativePath)
	} catch {
		return undefined
	}
}
export function resolveLocationBaseAssetId(
	project: DomainProject,
	workId: string,
	locationPrefix: string,
): string {
	const prefix = `${locationPrefix}/`
	const locationAssets = project.store
		.listAssets(workId, { kind: 'location' })
		.filter((asset) => asset.assetId.startsWith(prefix))
	const dayId = `${locationPrefix}/day`
	if (locationAssets.some((asset) => asset.assetId === dayId)) {
		return dayId
	}
	const defaultId = `${locationPrefix}/default`
	if (locationAssets.some((asset) => asset.assetId === defaultId)) {
		return defaultId
	}
	return locationAssets[0]?.assetId ?? dayId
}
export function defaultAssetFilePath(
	volumeId: string,
	workId: string,
	assetId: string,
): string {
	return `volumes/${volumeId}/works/${workId}/assets/${assetId}.webp`
}
