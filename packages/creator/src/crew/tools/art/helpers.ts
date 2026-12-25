import type { ProjectScope } from '@novelive/format/model'
import type { DomainProject } from '../../../domain/project'
import { assetPrefixOf } from './directives'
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
		const bytes = await project.readFile(relativePath)
		return bytes.length ? bytes : undefined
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

/** 有的模型会把可选字段全填上：不需要基准的画面填了还没画的编号，当作没填。 */
export const askedBase = (
	{ project, workId }: ArtToolsContext,
	{ kind, baseAssetId }: { kind: string; baseAssetId?: string },
) =>
	baseAssetId &&
	(kind === 'expression' ||
		kind === 'variant' ||
		project.store.getAsset(workId, baseAssetId)?.currentContent)
		? baseAssetId
		: undefined

// 工具参数不能覆盖登记过的派生关系。省略基准时与实际参考图解析使用相同规则。
export function manualPaintBase(
	ctx: ArtToolsContext,
	params: { assetId: string; kind: string; baseAssetId?: string },
) {
	const { project, workId } = ctx
	const { assetId } = params
	const existing = project.store.getAsset(workId, assetId)
	const kind =
		existing?.kind === 'variant' || existing?.kind === 'expression'
			? existing.kind
			: params.kind
	const base =
		existing?.baseAssetId ??
		askedBase(ctx, { kind, baseAssetId: params.baseAssetId }) ??
		(kind === 'expression'
			? `${assetPrefixOf(assetId)}/neutral`
			: kind === 'variant'
				? resolveLocationBaseAssetId(project, workId, assetId.split('/')[0])
				: undefined)
	return base === assetId ? undefined : base
}
