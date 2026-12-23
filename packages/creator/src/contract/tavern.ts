import {
	arr,
	bool,
	int,
	obj,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { nonEmptyId } from './refs'

const count = int({ minimum: 0 })
const tavernCharacter = obj({
	characterId: entityId,
	name: str(),
	identity: opt(str()),
	major: bool(),
	/** 已发布剧本里有几句台词；没有台词的角色导不出示例对话。 */
	lineCount: count,
	cachePath: opt(str()),
})
export type TavernCharacter = Static<typeof tavernCharacter>

export const tavernCommands = {
	'tavern.characters': {
		input: obj({ workId }),
		output: obj({ characters: arr(tavernCharacter), entryCount: count }),
	},
	'tavern.export': {
		input: obj({
			workId,
			directory: nonEmptyId,
			characterIds: arr(entityId, { maxItems: 200 }),
		}),
		output: obj({ files: arr(str()), entryCount: count }),
	},
}
