import { chapterDisplayLabel, workAssetLabel } from '../../../domain/assets'
import { assetUses } from '../../../domain/bible'
import type { ArtToolsContext } from './types'

const chaptersUsing = (
	{ project, workId }: Pick<ArtToolsContext, 'project' | 'workId'>,
	assetId: string,
) => [
	...new Set(
		assetUses(project, workId, assetId).map((use) =>
			chapterDisplayLabel(project, workId, use.chapterId),
		),
	),
]

/** 没有场次用到这张图时说清楚：玩家看到的还是同一个角色或地点的哪几张。 */
export function usageNote(
	ctx: Pick<ArtToolsContext, 'project' | 'workId'>,
	assetId: string,
) {
	const usedIn = chaptersUsing(ctx, assetId)
	const [owner, look] = assetId.split('/')
	const asset = ctx.project.store.getAsset(ctx.workId, assetId)
	if (usedIn.length || !look || !asset || asset.kind === 'expression')
		return { usedIn, unused: '' }
	const showing = ctx.project.store
		.listAssets(ctx.workId)
		.filter((a) => a.assetId.startsWith(`${owner}/`) && a.assetId !== assetId)
		.flatMap((a) => {
			const chapters = chaptersUsing(ctx, a.assetId)
			return chapters.length
				? [
						`${workAssetLabel(ctx.project, ctx.workId, a.assetId)}（${a.assetId}，${chapters.join('、')}）`,
					]
				: []
		})
	return {
		usedIn,
		unused: showing.length
			? `现在没有哪一场用这张，玩家看到的仍是${showing.join('、')}。只是改样子，就重画正在用的那张；真要换成这一套，用 workflow_dispatch 的 restage_chapter 让导演把这几章换过来。`
			: '',
	}
}
