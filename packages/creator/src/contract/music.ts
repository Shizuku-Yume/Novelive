import { arr, lit, obj, opt, str } from '@earendil-works/pi-schema'
import { musicTrack, workId } from '@novelive/format/model'
import { nonEmptyId } from './refs'

export const catalogue = obj({ music: arr(musicTrack) })
const label = str({ maxLength: 120 })

export const musicCommands = {
	'music.list': { input: obj({ workId }), output: catalogue },
	'music.import': {
		input: obj({
			workId,
			path: nonEmptyId,
			contentId: str({ pattern: '^[0-9a-f]{64}$' }),
			title: opt(label),
			mood: opt(label),
			authorized: lit(true),
		}),
		output: catalogue,
	},
	'music.update': {
		input: obj({ workId, id: nonEmptyId, title: label, mood: label }),
		output: catalogue,
	},
	'music.remove': {
		input: obj({ workId, id: nonEmptyId }),
		output: catalogue,
	},
}
