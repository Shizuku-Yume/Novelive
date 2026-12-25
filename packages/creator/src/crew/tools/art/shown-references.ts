import { originalCatalog, readOriginal } from '../../../domain/illustrations'
import { DomainProjectError, readAttachment } from '../../../domain/project'
import type { ArtPaintReference, ArtToolsContext } from './types'

/** 创作者给看的图用来照什么画：样子、构图或画法。 */
type ShownAs = 'look' | 'composition' | 'style'

const ATTACHED: Record<ShownAs, Pick<ArtPaintReference, 'role' | 'label'>> = {
	look: {
		role: 'identity',
		label:
			'design reference supplied by the creator: follow the look of its subject closely; take the drawing style only from the style references',
	},
	composition: {
		role: 'location',
		label:
			'layout reference supplied by the creator: take only the composition, camera angle and pose from it, never its people, colors or drawing style',
	},
	style: { role: 'style', label: '创作者给的画风参考' },
}

/** 创作者最近一次附在这个对话里的图。 */
export async function attachedReferences(
	ctx: ArtToolsContext,
	as: ShownAs,
): Promise<ArtPaintReference[]> {
	const entries = ctx.project.store
		.listSessionEntries(ctx.sessionId)
		.toReversed()
	// 流程派的活不带附图；以前聊天里附的是给别的画面看的。
	if (
		entries.find((e) => e.kind === 'message' && e.actor === 'user')?.origin ===
		'pipeline'
	)
		return []
	for (const entry of entries) {
		const context = entry.content.context as
			| { attachmentPaths?: string[] }
			| undefined
		if (!context?.attachmentPaths?.length) continue
		return Promise.all(
			context.attachmentPaths.map(async (path) => ({
				...ATTACHED[as],
				path,
				bytes: await readAttachment(ctx.project, path),
			})),
		)
	}
	return []
}

/** 点名要照着画的原书插图；资料员框过这个角色时只取他那一块。 */
export async function originalReferences(
	ctx: ArtToolsContext,
	{
		originals = [],
		attachedAs = 'look',
		characterId,
	}: {
		originals?: string[]
		attachedAs?: ShownAs
		characterId?: string
	},
): Promise<ArtPaintReference[]> {
	const catalog = originalCatalog(ctx.project, ctx.workId)
	return Promise.all(
		originals.map(async (id) => {
			const row = catalog.find((o) => o.id === id)
			if (!row)
				throw new DomainProjectError(
					'invalid_document',
					`没有「${id}」。先用 assets_read 的 originals 查原书插图编号。`,
				)
			const box = row.source.subjects?.find((s) => s.id === characterId)?.box
			return {
				...ATTACHED[attachedAs],
				label: `${ATTACHED[attachedAs].label}; page from the original book: ignore lettering, page background and anyone not described in the prompt`,
				path: row.path,
				bytes: await readOriginal(ctx.project, row.path, box),
			}
		}),
	)
}
