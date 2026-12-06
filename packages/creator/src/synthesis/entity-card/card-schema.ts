import {
	arr,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { entityId, paragraphId } from '@novelive/format/model'

/**
 * Person tags the drawing pipeline matches style references against
 * (bible `figure`, task 01). The card author derives them from the source
 * text — never from the crop images (a drawn face is not evidence of age).
 */
const figureSubmission = obj(
	{
		gender: opt(oneOf(['male', 'female'])),
		age: opt(oneOf(['child', 'teen', 'adult', 'elder'])),
	},
	{ open: true },
)
/** Ids are asset names: lowercase latin, hyphenated (bible schema). */
const costumeId = entityId

const costumeSubmission = obj(
	{
		id: costumeId,
		description: str({ minLength: 1 }),
		fromChapter: opt(entityId),
	},
	{ open: true },
)
const evidenceRef = obj({ chapterId: entityId, paragraphId }, { open: true })
const relationSubmission = obj(
	{
		targetId: opt(entityId),
		targetName: str({ minLength: 1 }),
		description: str({ minLength: 1 }),
		evidence: arr(evidenceRef),
	},
	{ open: true },
)
const voiceSampleSubmission = obj(
	{ chapterId: entityId, paragraphId, quote: str({ minLength: 1 }) },
	{ open: true },
)
export const cardOutputSchema = obj(
	{
		aliases: arr(str()),
		description: str({ minLength: 1 }),
		figure: opt(figureSubmission),
		personality: opt(str()),
		evidence: arr(evidenceRef),
		relations: arr(relationSubmission),
		voice: opt(
			obj(
				{
					samples: arr(voiceSampleSubmission),
					notes: opt(str()),
				},
				{ open: true },
			),
		),
		visual: opt(
			obj(
				{
					anchors: arr(str(), { maxItems: 3 }),
					colors: opt(
						obj(
							{ hair: opt(str()), eyes: opt(str()), outfit: opt(str()) },
							{ open: true },
						),
					),
					costumes: opt(arr(costumeSubmission)),
				},
				{ open: true },
			),
		),
	},
	{ open: true },
)
export type EntityCardSubmission = Static<typeof cardOutputSchema>
