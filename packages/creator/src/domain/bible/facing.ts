import type { Character } from '@novelive/format/model'
import type { CommandInput } from '../../contract'
import {
	type DomainProject,
	DomainProjectError,
	withWorkAssetRegistryLock,
} from '../project'
import { biblePage } from './page'
import { saveCharacterOverride } from './write'

export function getCostumeFacing(
	character: Pick<Character, 'costumeFacings'>,
	assetId: string,
	contentId: string,
) {
	return character.costumeFacings?.find(
		(row) => row.assetId === assetId && row.contentId === contentId,
	)
}

export function setCostumeFacing(
	project: DomainProject,
	input: CommandInput<'bibleAssets.setCostumeFacing'>,
) {
	// Read the character after any concurrent costume adoption has committed.
	return withWorkAssetRegistryLock(project, input.workId, () =>
		saveFacing(project, input),
	)
}

async function saveFacing(
	project: DomainProject,
	{
		workId,
		volumeId,
		facing,
		field,
	}: CommandInput<'bibleAssets.setCostumeFacing'>,
) {
	const asset = project.store.getAsset(workId, facing.assetId)
	if (
		asset?.kind !== 'character' ||
		asset.status !== 'drawn' ||
		asset.currentContent?.contentId !== facing.contentId
	)
		throw new DomainProjectError('conflict', '立绘已变更，请刷新后重新核对。')
	const [objectId, costume] = facing.assetId.split('/')
	const { resolved, work } = biblePage(project, {
		workId,
		volumeId,
		domain: 'character',
		objectId,
	})
	const character = resolved.character[0]
	if (!character || !costume)
		throw new DomainProjectError('not_found', '找不到这套造型所属的角色。')
	// A second control may still be showing the archive from before the first save.
	const current = getCostumeFacing(character, facing.assetId, facing.contentId)
	if (field === 'direction' && current)
		facing = { ...current, direction: facing.direction }
	if (field === 'asymmetric')
		facing = { ...facing, direction: current?.direction ?? 'unknown' }
	const costumeFacings = (character.costumeFacings ?? []).filter(
		(pose) =>
			pose.assetId !== facing.assetId || pose.contentId !== facing.contentId,
	)
	costumeFacings.push(facing)
	const { changed } = await saveCharacterOverride(
		project,
		{ workId, volumeId },
		{ ...character, costumeFacings },
		{ expectedWorkRevision: work.revision, skipUnchanged: true, keepArt: true },
	)
	return { changed }
}
