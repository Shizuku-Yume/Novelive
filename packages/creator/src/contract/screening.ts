import {
	arr,
	bool,
	int,
	map,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	assetRegistrySchema,
	lineId,
	paragraphId,
	sceneId,
} from '@novelive/format/model'
import { chapterTarget } from './shared'

const text = str({ minLength: 1 })
const range = obj({ sceneId, from: lineId, through: lineId })
const evidence = obj({
	sceneId,
	lineId,
	number: int({ minimum: 1 }),
	text: str(),
	speaker: str(),
	changes: arr(str()),
})
const problem = obj({
	key: text,
	kind: oneOf([
		'away',
		'misattributed',
		'unfocused',
		'state',
		'gaze',
		'flat',
		'idle',
		'mute',
		'reverted',
		'costume',
		'covered',
		'placeholder',
		'dark',
		'transition',
		'expression',
		'lingering',
		'reaction',
		'continuity',
		'pause',
		'replay',
		'sample',
	]),
	subject: str(),
	visibleNames: opt(arr(text)),
	entrant: opt(bool()),
	narration: opt(oneOf(['early', 'other'])),
	gaze: opt(
		obj({
			left: text,
			right: text,
			swap: opt(obj({ left: text, right: text })),
		}),
	),
	tail: opt(
		obj({
			slot: oneOf(['left', 'center', 'right']),
			beats: int({ minimum: 1 }),
		}),
	),
	probe: opt(oneOf(['setting', 'action'])),
	comparison: opt(obj({ actors: arr(text), source: oneOf(['pose', 'cg']) })),
	earlier: opt(range),
	sceneId,
	from: lineId,
	through: lineId,
	count: int({ minimum: 1 }),
	context: arr(evidence),
})
export type ScreeningFinding = Static<typeof problem>
const model = obj({ name: text, binding: text })
export const screeningVerdict = obj({
	issues: arr(
		obj({
			frame: int({ minimum: 1 }),
			seen: text,
			reason: text,
			suggestion: text,
		}),
	),
})
export const screeningCommands = {
	'screening.check': {
		input: obj({
			...chapterTarget,
			sceneId: opt(sceneId),
			range: opt(range),
			scenes: arr(obj({ sceneId, nvs: text })),
			registry: assetRegistrySchema,
			paragraphIds: arr(paragraphId),
			speakerNames: map(str()),
			customMarks: arr(str()),
		}),
		output: obj({
			findings: arr(problem),
			model: nullable(model),
			checked: int({ minimum: 0 }),
		}),
	},
	'screening.review': {
		input: obj({
			...chapterTarget,
			binding: text,
			language: text,
			compareToFirst: opt(int({ minimum: 2, maximum: 6 })),
			frames: arr(
				obj({
					phase: text,
					dialogue: str(),
					png: str({ pattern: '^data:image/png;base64,[A-Za-z0-9+/]+=*$' }),
				}),
				{ minItems: 1, maxItems: 6 },
			),
		}),
		output: screeningVerdict,
	},
}
