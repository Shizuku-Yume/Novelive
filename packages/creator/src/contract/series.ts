import {
	arr,
	bool,
	int,
	nullable,
	obj,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { nonEmptyId } from './refs'

const count = int({ minimum: 0 })
const readingOrder = int({ minimum: 1 })
const cover = nullable(obj({ src: nonEmptyId, revision: count }))
const chapter = obj({
	chapterId: entityId,
	title: str(),
	readingOrder,
	participatesInAdaptation: bool(),
	published: bool(),
})
const work = obj({
	workId,
	title: str(),
	readingOrder,
	cover,
	outlineRevision: readingOrder,
	hasArtwork: bool(),
	chapters: arr(chapter),
	characterIds: arr(entityId),
})
const volume = obj({
	volumeId: entityId,
	title: str(),
	readingOrder,
	cover,
	works: arr(work),
})
export const seriesViewSchema = obj({
	seriesId: entityId,
	title: str(),
	cover,
	volumes: arr(volume),
	characters: arr(
		obj({
			characterId: entityId,
			name: str(),
			workIds: arr(workId),
			workCount: count,
		}),
	),
	totals: obj({
		volumes: count,
		works: count,
		chapters: count,
		published: count,
		characters: count,
		images: count,
	}),
})
export type SeriesView = Static<typeof seriesViewSchema>
export const seriesCommands = {
	'crew.series': { input: obj({ workId }), output: seriesViewSchema },
	'work.rename': {
		input: obj({
			workId,
			title: nonEmptyId,
			expectedOutlineRevision: readingOrder,
		}),
		output: obj({ workId, title: nonEmptyId, outlineRevision: readingOrder }),
	},
}
