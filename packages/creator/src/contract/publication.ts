import {
	arr,
	bool,
	int,
	nullable,
	obj,
	type Static,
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
	'workflow.publication': {
		input: obj({ workId, chapterId: entityId }),
		output: publicationSchema,
	},
}
