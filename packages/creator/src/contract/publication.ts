import {
	arr,
	bool,
	int,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { nonEmptyId } from './refs'
export const publicationSchema = obj({
	publicationId: nullable(nonEmptyId),
	chapterRevision: int(),
	published: bool(),
	playable: bool(),
	placeholderIds: arr(nonEmptyId),
	missingRefs: arr(nonEmptyId),
})
export type Publication = Static<typeof publicationSchema>
export const publicationCommands = {
	'editor.checkNameplates': {
		input: obj({ workId }),
		output: obj({
			impactRef: nonEmptyId,
			blockedChapters: arr(int()),
			changes: arr(
				obj({
					speakerId: entityId,
					from: str(),
					to: nonEmptyId,
					reason: oneOf(['glossary', 'character']),
					chapters: arr(int()),
					saved: int(),
					published: int(),
				}),
			),
		}),
	},
	'editor.unifyNameplates': {
		input: obj({ workId, impactRef: nonEmptyId }),
		output: obj({
			updates: arr(
				obj({
					chapterId: entityId,
					chapterRevision: int(),
					publicationId: opt(nonEmptyId),
				}),
			),
		}),
	},
	'workflow.publication': {
		input: obj({ workId, chapterId: entityId }),
		output: publicationSchema,
	},
}
