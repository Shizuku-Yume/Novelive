import {
	arr,
	int,
	nullable,
	obj,
	oneOf,
	opt,
	str,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { contentRefSchema, nonEmptyId, objectRefSchema } from './refs'
import { routeSchema } from './routes'
import { sourceAnchorSchema, sourceCitationSchema } from './source'

const position = {
	workId,
	volumeId: entityId,
	chapterId: entityId,
	chapterTitle: str(),
	paragraphId: nonEmptyId,
	chapterSeq: int({ minimum: 1 }),
	paragraphSeq: int({ minimum: 1 }),
}

const offset = int({ minimum: 0 })
const sourceEndpoint = obj({
	chapterId: entityId,
	paragraphId: nonEmptyId,
	offset,
})

export const sourceCommands = {
	'bibleAssets.sourcePage': {
		input: obj({
			workId,
			chapterId: opt(entityId),
			query: opt(str()),
			cursor: opt(str()),
			limit: opt(int({ minimum: 1, maximum: 50 })),
			anchor: opt(sourceAnchorSchema),
			before: opt(offset),
			after: opt(offset),
			scope: opt(oneOf(['work', 'series'])),
		}),
		output: obj({
			workId,
			chapters: arr(
				obj({ chapterId: entityId, title: str(), seq: int({ minimum: 1 }) }),
			),
			items: arr(
				obj({
					...position,
					text: str(),
					snippet: str(),
					anchor: sourceAnchorSchema,
					citation: sourceCitationSchema,
					images: arr(
						obj({
							contentRef: contentRefSchema,
							position: oneOf(['before', 'after']),
							order: offset,
							cachePath: opt(str()),
						}),
					),
				}),
			),
			nextCursor: nullable(str()),
			anchorIndex: opt(offset),
		}),
	},
	'source.captureCitation': {
		input: obj({ workId, from: sourceEndpoint, to: sourceEndpoint }),
		output: sourceCitationSchema,
	},
	'source.resolveCitation': {
		input: obj({
			workId,
			citation: sourceCitationSchema,
			returnRoute: opt(routeSchema),
		}),
		output: obj({
			route: routeSchema,
			returnRoute: opt(routeSchema),
			cursor: nonEmptyId,
			label: nonEmptyId,
			highlights: arr(
				obj({
					...position,
					anchor: sourceAnchorSchema,
					startOffset: offset,
					endOffset: offset,
					excerpt: str(),
				}),
				{ minItems: 1 },
			),
		}),
	},
}

export const bibleCitationSchema = obj({
	target: objectRefSchema,
	kind: oneOf(['evidence', 'term', 'translation']),
	citation: sourceCitationSchema,
})
