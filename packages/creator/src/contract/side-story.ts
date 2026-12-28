import { arr, bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { releasedVersion } from '@novelive/format/package'
import { nonEmptyId } from './refs'

const index = int({ minimum: 0 })
const range = {
	workId,
	version: opt(releasedVersion),
	runId: str({ pattern: '^[0-9a-f-]{36}$' }),
	start: index,
	end: index,
}
const chapter = { workId, chapterId: entityId }
const revision = int({ minimum: 0 })
const fingerprint = str({ pattern: '^[0-9a-f]{64}$' })

export const sideStoryCommands = {
	'story.sidePreview': {
		input: obj(range),
		output: obj({
			fingerprint,
			lines: arr(
				obj({
					index,
					name: opt(nonEmptyId),
					private: opt(bool()),
					inner: opt(bool()),
					text: nonEmptyId,
					images: arr(index),
				}),
			),
			images: arr(
				obj({
					kind: oneOf(['cg', 'portrait', 'background']),
					thumbnail: opt(nonEmptyId),
				}),
			),
		}),
	},
	'story.sideCreate': {
		input: obj({
			...range,
			fingerprint,
			lines: arr(index, { uniqueItems: true, minItems: 1 }),
			images: arr(index, { uniqueItems: true }),
			title: str({ minLength: 1, maxLength: 100 }),
			folder: nonEmptyId,
			language: nonEmptyId,
		}),
		output: obj(chapter),
	},
	'story.sideStatus': {
		input: obj(chapter),
		output: obj({ eligible: bool(), revision }),
	},
	'story.sidePublish': {
		input: obj({ ...chapter, revision }),
		output: obj({}),
	},
}
