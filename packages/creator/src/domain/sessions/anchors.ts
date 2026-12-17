import type { ObjectRef } from '../../contract'
import { resolveInheritedBible } from '../bible'
import {
	type AnchorKind,
	type AssetRecord,
	type DomainProject,
	DomainProjectError,
	type MessageFocus,
	type SessionRecord,
} from '../project'
import { sourceImportId } from '../source'

type Anchor = Pick<SessionRecord, 'anchorKind' | 'anchorId'>
type AssetAnchorInput = Pick<AssetRecord, 'assetId' | 'kind'> &
	Partial<Pick<AssetRecord, 'metadata' | 'depicts'>> & {
		characterId?: string
		locationId?: string
		chapterId?: string
		anchorId?: string
		fallbackOwnerId?: string
	}

function required(id: unknown): string {
	if (typeof id !== 'string' || !id.trim())
		throw new DomainProjectError(
			'not_found',
			'缺少会话对象，请从具体对象进入。',
		)
	return id
}

/** 资产键不表示所有者；三处入口只认显式领域身份。 */
export function resolveAssetAnchor(
	workId: string,
	asset: AssetAnchorInput,
): Anchor {
	const { kind, metadata, depicts, anchorId } = asset
	switch (kind) {
		case 'style':
			return { anchorKind: 'style', anchorId: workId }
		case 'character':
		case 'expression':
			return {
				anchorKind: 'character',
				anchorId: required(
					anchorId ??
						asset.characterId ??
						metadata?.characterId ??
						(depicts?.characters?.length === 1
							? depicts.characters[0]
							: undefined) ??
						asset.fallbackOwnerId,
				),
			}
		case 'location':
		case 'variant':
			return {
				anchorKind: 'location',
				anchorId: required(
					anchorId ??
						asset.locationId ??
						metadata?.locationId ??
						depicts?.location ??
						asset.fallbackOwnerId,
				),
			}
		case 'cg':
		case 'illustration':
			return {
				anchorKind: 'chapter',
				anchorId: required(
					anchorId ??
						asset.chapterId ??
						metadata?.chapterId ??
						asset.fallbackOwnerId,
				),
			}
	}
}

export async function resolveSessionAnchor(
	project: DomainProject,
	input: Anchor &
		Pick<SessionRecord, 'workId' | 'role'> & {
			focus?: MessageFocus | null
			scopeRefs?: ObjectRef[]
		},
): Promise<Anchor & { assetId?: string }> {
	const { workId, role, anchorKind, anchorId, focus } = input
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。')
	if (role === 'producer') return { anchorKind: 'work', anchorId: workId }
	required(anchorId)
	if (
		anchorKind === 'import' &&
		anchorId !== sourceImportId(project.database, workId)
	)
		throw new DomainProjectError('not_found', '找不到指定的导入记录。')
	if (anchorKind === 'rule_topic') {
		if (!input.scopeRefs?.length)
			throw new DomainProjectError(
				'invalid_document',
				'请先明确专项讨论的范围。',
			)
		return { anchorKind, anchorId }
	}
	if (role === 'painter' || role === 'art_supervisor') {
		const assetId =
			focus?.assetId ??
			(focus?.kind === 'asset' || focus?.kind === 'cg'
				? focus.id
				: anchorKind === 'cg'
					? anchorId
					: undefined)
		if (assetId) {
			const asset = project.store.getAsset(workId, assetId)
			if (!asset)
				throw new DomainProjectError('not_found', '找不到指定的美术资产。')
			return { ...resolveAssetAnchor(workId, asset), assetId }
		}
	}
	if (
		(anchorKind === 'character' || anchorKind === 'location') &&
		!project.store.findSessionByAnchor(workId, role, anchorKind, anchorId)
	) {
		const known = project.store.listAssets(workId).some((asset) => {
			if (anchorKind === 'character')
				return (
					asset.metadata.characterId === anchorId ||
					asset.depicts?.characters?.includes(anchorId)
				)
			return (
				asset.metadata.locationId === anchorId ||
				asset.depicts?.location === anchorId
			)
		})
		if (!known) {
			const bible = await resolveInheritedBible(project, {
				level: 'work',
				volumeId: work.volumeId,
				workId,
			})
			if (!bible[anchorKind].some((item) => item.id === anchorId))
				throw new DomainProjectError('not_found', '找不到指定的角色或地点。')
		}
	}
	if (anchorKind === 'bible' || anchorKind === 'style')
		return { anchorKind, anchorId: workId }
	if (
		anchorKind === 'chapter' &&
		!project.store.getChapter(workId, anchorId) &&
		!readAnchorRedirect(project, workId, anchorKind, anchorId)
	)
		throw new DomainProjectError('not_found', '找不到指定章节。')
	if (
		anchorKind === 'volume' &&
		work.volumeId !== anchorId &&
		!project.store.listChapters(workId).some((c) => c.volumeId === anchorId)
	)
		throw new DomainProjectError('not_found', '找不到指定分卷。')
	return { anchorKind, anchorId }
}

/** 与调用方拆分、合并或删除对象的事务同生效；不改写历史会话的原锚点。 */
export function recordAnchorRedirect(
	project: Pick<DomainProject, 'database'>,
	input: {
		workId: string
		kind: AnchorKind
		oldId: string
		oldLabel: string
		successorIds: string[]
	},
) {
	const { workId, kind, oldId, oldLabel, successorIds } = input
	if (!project.database.isTransaction)
		throw new DomainProjectError(
			'conflict',
			'请在修改对象的同一事务中记录后继。',
		)
	project.database
		.prepare(`INSERT INTO anchor_redirect(work_id,kind,old_id,old_label,successor_ids)
		VALUES(?,?,?,?,?) ON CONFLICT(work_id,kind,old_id) DO UPDATE SET successor_ids=excluded.successor_ids`)
		.run(workId, kind, oldId, oldLabel, JSON.stringify(successorIds))
}

export function readAnchorRedirect(
	project: DomainProject,
	workId: string,
	kind: AnchorKind,
	oldId: string,
) {
	const row = project.database
		.prepare(
			'SELECT old_label,successor_ids FROM anchor_redirect WHERE work_id=? AND kind=? AND old_id=?',
		)
		.get(workId, kind, oldId)
	return row
		? {
				oldLabel: String(row.old_label),
				successorIds: JSON.parse(String(row.successor_ids)) as string[],
			}
		: undefined
}

// 历史记录仍指原章。打开时只在该章的实际后继中定位，不能新建同名会话。
export function successorChapterId(
	project: DomainProject,
	workId: string,
	successorIds: string[],
	preferred?: string,
) {
	if (
		preferred &&
		successorIds.includes(preferred) &&
		project.store.getChapter(workId, preferred)
	)
		return preferred
	const id = successorIds.find((id) => project.store.getChapter(workId, id))
	if (!id)
		throw new DomainProjectError('not_found', '原章节已变更，找不到后继章节。')
	return id
}
