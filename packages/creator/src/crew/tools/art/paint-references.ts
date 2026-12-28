import type { Style } from '@novelive/format/model'
import type { ContentRef } from '../../../contract/refs'
import { contentRefForBytes } from '../../../domain/assets'
import { DomainProjectError } from '../../../domain/project'
import { savePaintInput } from './paint-delivery'
import type {
	ArtPaintReference,
	ArtPromptInput,
	ArtToolsContext,
} from './types'

export function selectStyleRefsForKind(
	style: Style | undefined,
	kind: ArtPromptInput['kind'],
	limit: number,
): ArtPaintReference[] {
	const isMain = (ref: { description: string }) =>
		ref.description.includes('主视觉')
	// 重画主视觉不拿旧主视觉当画风，否则越改越像原来那张。
	const refs = (style?.references ?? []).filter(
		(ref) => kind !== 'main-visual' || !isMain(ref),
	)
	const wantedAssetType =
		kind === 'character' || kind === 'expression'
			? 'sprite'
			: kind === 'location' || kind === 'variant'
				? 'scene'
				: kind === 'cg'
					? 'cg'
					: undefined

	const matching = wantedAssetType
		? refs.filter((ref) => !ref.assetType || ref.assetType === wantedAssetType)
		: refs
	const pool =
		matching.length || style?.source?.kind === 'library' ? matching : refs

	// 主视觉优先作为第一张风格参考，其余补充风格参考紧随其后（默认最多 3 张：主视觉 + 2 张补充参考）
	const sorted = [...pool].sort((a, b) => Number(isMain(b)) - Number(isMain(a)))

	return sorted.slice(0, limit).map((ref) => ({
		path: ref.path,
		role: 'style',
		label: ref.description,
	}))
}

export type StyleSnapshot = {
	selectByKind?: boolean
	style: Style | null
	references: { source: string; data: string }[]
}

export async function readFrozenBytes(ctx: ArtToolsContext, ref: ContentRef) {
	const bytes = await ctx.project.readFile(ref.path)
	if (contentRefForBytes(ref.path, bytes).contentId !== ref.contentId)
		throw new DomainProjectError(
			'invalid_document',
			'原绘制的参考资料与快照不一致。',
		)
	return bytes
}

export async function saveStyleSnapshot(
	ctx: ArtToolsContext,
	style: Style | undefined,
	refs: ArtPaintReference[],
	signal?: AbortSignal,
) {
	const snapshot = Buffer.from(
		JSON.stringify({
			style: style ?? null,
			references: refs.flatMap((ref) =>
				ref.role === 'style' && ref.bytes
					? [{ source: ref.path, data: ref.bytes.toString('base64') }]
					: [],
			),
		} satisfies StyleSnapshot),
	)
	const prefix = `volumes/${ctx.volumeId}/works/${ctx.workId}/inputs/image-style`
	const ref = contentRefForBytes(prefix, snapshot)
	ref.path = `${prefix}/${ref.contentId}.json`
	await savePaintInput(ctx, ref.path, snapshot, signal)
	return ref
}
