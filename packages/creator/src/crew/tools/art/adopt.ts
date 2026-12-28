import { bool, obj, opt, str } from '@earendil-works/pi-schema'
import { defineCrewTool } from '../../../agent-runtime'
import {
	contentRefForBytes,
	DomainAssetError,
	getAssetCandidate,
	listAssetCandidates,
	rejectCandidateByUser,
	workAssetLabel,
} from '../../../domain/assets'
import { withAssetWriteLock } from '../../../domain/script'
import { artError } from './errors'
import type {
	ArtToolsContext,
	AssetAdoptionResult,
	AssetPublicationUpdate,
} from './types'
import { usageNote } from './usage-note'

const schema = obj({
	assetId: str({ minLength: 1 }),
	candidateId: opt(
		str({
			minLength: 1,
			description: '不填时指最新画好的那张。',
		}),
	),
	discard: opt(
		bool({ description: '创作者说不要这张时填 true：放弃它，继续用原来的。' }),
	),
})

export interface AssetsAdoptDetails {
	assetId: string
	versionId?: string
	staleAssetIds?: string[]
	outcome: 'adopted' | 'discarded' | 'unchanged'
	assetLabel?: string
	unchangedReason?:
		| 'already_in_use'
		| 'no_longer_pending'
		| 'no_pending'
		| 'stale_candidate'
		| 'already_decided'
	changed: boolean
	publication?: AssetPublicationUpdate
	summary?: string
	errorMessage?: string
}

/** 创作者在对话里说“就用这张”，与点「采用这张」走同一条写入。 */
export function createAssetsAdoptTool(ctx: ArtToolsContext) {
	const label = (id: string) => workAssetLabel(ctx.project, ctx.workId, id)
	const list = (ids: readonly string[]) =>
		ids.map((id) => `${label(id)}（${id}）`).join('、')
	/** 同一造型的表情必须跟着换，否则游玩时一换表情衣服就变回去；别的图由创作者定。 */
	const staleNote = (ids: readonly string[]) => {
		const { faces = [], others = [] } = Object.groupBy(ids, (id) =>
			ctx.project.store.getAsset(ctx.workId, id)?.kind === 'expression'
				? 'faces'
				: 'others',
		)
		return [
			faces.length > 0 &&
				`这套造型的 ${faces.length} 张表情还是旧样子，游玩时一换表情就会变回去：${list(faces)}。现在就用 art_paint 逐张照新图重画并采用（不填 change），全部换完再回复。`,
			others.length > 2
				? `还有 ${others.length} 张是照旧图画的。创作者已经要求一起换的，直接用 workflow_dispatch 的 repaint 一起重画；没提到的，问一句要不要重画。`
				: others.length > 0 &&
					`还有 ${others.length} 张是照旧图画的：${list(others)}。创作者已经要求一起换的，直接逐张调用 art_paint 重画；没提到的，问一句要不要按新图重画。`,
		]
			.filter(Boolean)
			.map((line) => `\n${line}`)
			.join('')
	}
	return defineCrewTool<typeof schema, AssetsAdoptDetails>({
		name: 'assets_adopt',
		label: '采用候选图',
		description:
			'把一张候选图换成正在使用的图，或放弃它。创作者说「就用这张」「换成新的」或「这张不要」时直接调用；没有表态时不要替对方选。',
		parameters: schema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, { assetId, candidateId, discard }, signal) {
			const candidates = listAssetCandidates(ctx.project, ctx.workId, assetId)
			const chosen = candidateId
				? candidates.find((c) => c.candidateId === candidateId)
				: (candidates.findLast((c) => c.state === 'pending') ??
					(discard
						? undefined
						: candidates.findLast((c) => c.state === 'adopted')))
			const unchanged = {
				assetId,
				versionId: chosen?.candidateId,
				outcome: 'unchanged' as const,
				changed: false,
			}
			if (!chosen || !ctx.adoptCandidate)
				return artError<AssetsAdoptDetails>(
					chosen
						? '当前会话不能更换正在使用的图。'
						: `「${label(assetId)}」没有${discard ? '待选' : '可以采用'}的候选图。`,
					unchanged,
				)
			const assetLabel = label(assetId)
			const name = `「${assetLabel}」`
			const reply = (
				details: AssetsAdoptDetails,
				summary: string,
				note = '',
			) => ({
				content: [{ type: 'text' as const, text: summary + note }],
				details: { ...details, assetLabel, summary },
			})
			// 上传替换不会改写历史候选的采用记录，只有内容相同才是正在用的图。
			const matchesCurrent = async () => {
				const bytes = await ctx.project.readFile(chosen.filePath)
				return (
					contentRefForBytes(chosen.filePath, bytes).contentId ===
					ctx.project.store.getAsset(ctx.workId, assetId)?.currentContent
						?.contentId
				)
			}
			const inUse = () =>
				reply(
					{ ...unchanged, unchangedReason: 'already_in_use' },
					`${name}正在使用这张图，未改动。`,
					discard
						? '要换回以前的图，先用 assets_read 的 list_candidates 找到那张，再采用它。'
						: '',
				)
			if (discard) {
				return withAssetWriteLock(
					ctx.project,
					ctx.workId,
					assetId,
					async () => {
						signal?.throwIfAborted()
						const current = getAssetCandidate(ctx.project, chosen.candidateId)
						if (current?.state === 'adopted' && (await matchesCurrent()))
							return inUse()
						if (current?.state !== 'pending')
							return reply(
								{ ...unchanged, unchangedReason: 'no_longer_pending' },
								`${name}的这张图已不在待选列表中，未改动。`,
							)
						rejectCandidateByUser(ctx.project, {
							workId: ctx.workId,
							assetId,
							candidateId: chosen.candidateId,
						})
						return reply(
							{
								assetId,
								versionId: chosen.candidateId,
								outcome: 'discarded',
								changed: true,
							},
							`已放弃${name}的这张候选图，正在用的图没有变。`,
						)
					},
				)
			}
			const revision =
				ctx.project.store.getAsset(ctx.workId, assetId)?.revision ?? 0
			if (chosen.state === 'adopted') {
				if (await matchesCurrent()) return inUse()
				if (!candidateId)
					return reply(
						{ ...unchanged, unchangedReason: 'no_pending' },
						`${name}没有待选的候选图，未改动。`,
					)
			}
			if (!candidateId && chosen.targetRevision !== revision)
				return reply(
					{ ...unchanged, unchangedReason: 'stale_candidate' },
					`${name}的素材已变更，未采用旧候选。`,
					'先用 assets_read 的 list_candidates 核对版本。',
				)
			let written: AssetAdoptionResult
			try {
				written = await ctx.adoptCandidate(
					assetId,
					chosen.candidateId,
					revision,
					chosen.state === 'pending',
				)
			} catch (error) {
				if (
					error instanceof DomainAssetError &&
					(error.code === 'candidate_closed' ||
						error.code === 'candidate_stale')
				)
					return artError<AssetsAdoptDetails>(error.message, unchanged)
				throw error
			}
			if (!written.changed)
				return reply(
					{ ...unchanged, unchangedReason: 'already_decided' },
					`${name}已有处理决定，本次未改动。`,
				)
			const { staleDependentAssetIds, publication } = written
			const { affected, updated, missingRefs } = publication
			const publicationNote = !affected
				? '还没有场次用到它。'
				: updated === affected
					? '游玩版已更新。'
					: `${updated ? `游玩版只更新了 ${updated}/${affected} 章` : '游玩版未更新'}${missingRefs.length ? `，还缺少画面：${missingRefs.map(label).join('、')}` : ''}。`
			return reply(
				{
					assetId,
					versionId: chosen.candidateId,
					outcome: 'adopted',
					changed: true,
					publication,
					staleAssetIds: staleDependentAssetIds,
				},
				`${name}的正式素材已更新。${publicationNote}`,
				`${affected ? '' : usageNote(ctx, assetId).unused}${staleNote(staleDependentAssetIds)}`,
			)
		},
		present(args, result, { status }) {
			const failed = status === 'error' || result?.isError
			return {
				kind: 'tool_result',
				status: failed ? 'error' : status,
				title: '采用候选图',
				summary: failed
					? (result?.details?.errorMessage ?? '处理候选图失败。')
					: (result?.details?.summary ??
						`处理「${label(args.assetId)}」的候选图。`),
			}
		},
	})
}
