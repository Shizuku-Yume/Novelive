import { formatVersion, projectFiles } from '@novelive/format/model'
import type { CommandInput } from '../../contract'
import type { DomainProject } from '../project'
import { getCostumeFacing } from './facing'
import { biblePage } from './page'

type Facing = CommandInput<'bibleAssets.setCostumeFacing'>['facing']
export type PortraitReview = Facing & { candidateId: string }

/** A gated review belongs to one candidate, not its siblings or the current drawing. */
export function recordPortraitReview(
	project: DomainProject,
	{ candidateId, contentId }: Pick<PortraitReview, 'candidateId' | 'contentId'>,
	portrait?: Pick<Facing, 'direction' | 'asymmetric'>,
) {
	if (!portrait) {
		project.database
			.prepare('DELETE FROM asset_candidate_portrait WHERE candidate_id=?')
			.run(candidateId)
		return
	}
	project.database
		.prepare(
			`INSERT OR REPLACE INTO asset_candidate_portrait
			(candidate_id,content_id,direction,asymmetric) VALUES (?,?,?,?)`,
		)
		.run(
			candidateId,
			contentId,
			portrait.direction,
			portrait.asymmetric === undefined ? null : Number(portrait.asymmetric),
		)
}

/** Stage the character document in the same audited write as the formal drawing. */
export async function withPortraitReview<T>(
	project: DomainProject,
	{
		workId,
		volumeId,
		assetId,
		candidateId,
		contentId,
		portraitReview,
	}: {
		workId: string
		volumeId: string
		assetId: string
		candidateId: string
		contentId: string
		portraitReview?: PortraitReview
	},
	files: Map<string, string | Uint8Array | null>,
	commit: () => Promise<T>,
) {
	let facing: Facing
	if (portraitReview) {
		if (
			portraitReview.candidateId !== candidateId ||
			portraitReview.assetId !== assetId ||
			portraitReview.contentId !== contentId
		)
			return commit()
		const { direction, asymmetric } = portraitReview
		facing = { assetId, contentId, direction, asymmetric }
	} else {
		const row = project.database
			.prepare(
				`SELECT direction,asymmetric FROM asset_candidate_portrait
				WHERE candidate_id=? AND content_id=?`,
			)
			.get(candidateId, contentId)
		if (!row) return commit()
		facing = {
			assetId,
			contentId,
			direction: row.direction as Facing['direction'],
			...(row.asymmetric === null
				? {}
				: { asymmetric: Boolean(row.asymmetric) }),
		}
	}
	const [objectId, costume] = assetId.split('/')
	if (!costume) return commit()
	return project.locks.withLock(
		`bible:${workId}:character:${objectId}`,
		async () => {
			const { resolved } = biblePage(project, {
				workId,
				volumeId,
				domain: 'character',
				objectId,
			})
			const character = resolved.character[0]
			// An explicit correction, even “unknown”, wins on re-adoption.
			if (!character || getCostumeFacing(character, assetId, contentId))
				return commit()
			const doc = projectFiles.character(
				{ level: 'work', workId, volumeId },
				objectId,
			)
			const local = (await project.readOptional(doc)) ?? {
				formatVersion,
				entries: [],
			}
			character.costumeFacings ??= []
			character.costumeFacings.push(facing)
			const index = local.entries.findIndex((entry) => entry.id === objectId)
			if (index < 0) local.entries.push(character)
			else local.entries[index] = character
			files.set(doc.path, `${JSON.stringify(local, null, '\t')}\n`)
			return commit()
		},
	)
}
