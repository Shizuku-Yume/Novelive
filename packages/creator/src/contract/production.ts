import {
	arr,
	bool,
	map,
	nullable,
	obj,
	oneOf,
	opt,
	str,
} from '@earendil-works/pi-schema'
import {
	assetId,
	assetRegistrySchema,
	chapterSchema,
	customMarksSchema,
	entityId,
	workId,
} from '@novelive/format/model'

import { publicationSchema } from './publication'

const work = { workId }

const playerChaptersSchema = arr(
	obj({
		chapterId: entityId,
		title: str(),
		published: bool(),
		playable: opt(bool()),
		publication: opt(publicationSchema),
		progress: str(),
	}),
)

export const productionCommands = {
	'production.playerStatus': {
		input: obj({ ...work, directory: opt(str({ minLength: 1 })) }),
		output: obj({ chapters: playerChaptersSchema }),
	},
	'production.playerChapter': {
		input: obj({
			...work,
			directory: opt(str({ minLength: 1 })),
			chapterId: opt(entityId),
		}),
		output: obj({
			linked: bool(),
			publication: opt(publicationSchema),
			chapters: playerChaptersSchema,
			script: str(),
			chapter: chapterSchema,
			registry: assetRegistrySchema,
			speakers: arr(entityId, { uniqueItems: true }),
			speakerNames: map(str()),
			music: opt(map(str())),
			customMarks: customMarksSchema,
			/** 作品主色：手动设置优先，否则取自主视觉。 */
			accent: opt(str({ pattern: '^#[0-9a-f]+$' })),
		}),
	},
	'production.resolveAsset': {
		input: obj({ ...work, assetId }),
		output: nullable(obj({ cachePath: str({ minLength: 1 }) })),
	},
	'production.keepStaleAsset': {
		input: obj({
			...work,
			assetId,
			scope: oneOf(['asset', 'cascade']),
		}),
		output: obj({ assetIds: arr(str(), { minItems: 1 }) }),
	},
}
