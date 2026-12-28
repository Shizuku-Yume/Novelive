import {
	arr,
	bool,
	int,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	assetId,
	assetRegistrySchema,
	entityId,
	lineId,
	paragraphId,
	sceneId,
	workId,
} from '@novelive/format/model'

const text = str({ minLength: 1 })
const scenes = arr(
	obj({
		sceneId,
		sourceIds: arr(paragraphId, { minItems: 1, uniqueItems: true }),
		nvs: text,
	}),
	{ minItems: 1 },
)
const identity = { workId, chapterId: entityId }
const anchor = { sceneId, fromLineId: lineId, toLineId: lineId }
const selection = {
	...identity,
	...anchor,
	baseRevision: int({ minimum: 0 }),
	scenes,
}
const operation = obj({
	op: oneOf([
		'enter',
		'exit',
		'expression',
		'focus',
		'impact',
		'pause',
		'reset',
		'background',
		'cg',
		'adjust',
		'remove',
	]),
	atLineId: lineId,
	untilLineId: opt(lineId),
	target: opt(entityId),
	asset: opt(assetId),
	slot: opt(text),
	transition: opt(text),
	duration: opt(num({ minimum: 0, maximum: 10 })),
	strength: opt(num({ minimum: 0, maximum: 1 })),
	scale: opt(num({ minimum: 1, maximum: 3 })),
	pace: opt(oneOf(['slow', 'normal', 'fast'])),
	// Index in the native actions before this sentence, never the compiled actions. -1 addresses a timed wait itself.
	replace: opt(obj({ lineId, index: int({ minimum: -1 }) })),
})
const ops = arr(operation, { minItems: 1, maxItems: 16 })
const plan = { reason: text, ops }
const need = {
	assetId,
	kind: oneOf(['pose', 'expression', 'cg', 'background']),
	name: text,
	description: text,
	reason: text,
	baseAssetId: opt(assetId),
	characters: opt(arr(entityId, { uniqueItems: true })),
	locationId: opt(entityId),
}
export const directionReplySchema = obj({
	reason: text,
	needArt: arr(obj(need), { maxItems: 12 }),
	groups: arr(obj(plan), { maxItems: 12 }),
})
const group = obj({
	...plan,
	artId: opt(assetId),
	changes: arr(obj({ lineId, before: arr(str()), after: arr(str()) })),
	influence: opt(obj({ sceneId, lineId })),
})
const basis = text
const binding = { planId: entityId, revision: text }
export const directionNeedSchema = obj({
	...need,
	lineIds: arr(lineId, { minItems: 1, uniqueItems: true }),
})
const target = obj({
	assetId,
	status: oneOf([
		'missing',
		'drawing',
		'ready',
		'failed',
		'unknown',
		'changed',
	]),
	message: opt(str()),
	cachePath: opt(text),
	candidateId: opt(text),
})
const planFields = {
	...anchor,
	basis,
	reason: text,
	needArt: arr(directionNeedSchema, { maxItems: 12 }),
	groups: arr(group, { maxItems: 12 }),
}
export const directionArtPlanSchema = obj(planFields)
const art = obj({ ...binding, targets: arr(target) })
const preview = { scenes, registry: opt(assetRegistrySchema) }
const proposal = obj({ ...planFields, scenes, art: opt(art) })
const saved = obj({ ...planFields, art })
const picked = { ...selection, basis, groups: arr(group, { maxItems: 12 }) }
export const directionCommands = {
	'direction.propose': {
		input: obj({
			...selection,
			instruction: opt(str({ maxLength: 4000 })),
			manual: opt(ops),
		}),
		output: proposal,
	},
	'direction.preview': {
		input: obj({ ...picked, art: opt(obj(binding)) }),
		output: obj(preview),
	},
	'direction.openArt': {
		input: obj(identity),
		output: obj({ plans: arr(saved) }),
	},
	'direction.drawArt': {
		input: obj({
			...selection,
			...binding,
			assetIds: arr(assetId, { minItems: 1, maxItems: 12, uniqueItems: true }),
			imageRequests: int({ minimum: 1, maximum: 12 }),
			redraw: opt(bool()),
		}),
		output: saved,
	},
	'direction.arrangeArt': {
		input: obj({ ...selection, ...binding }),
		output: proposal,
	},
	'direction.adoptArt': {
		input: obj({ ...picked, ...binding }),
		output: obj({
			scenes,
			registry: assetRegistrySchema,
			pendingMaterialization: bool(),
		}),
	},
	'direction.dismissArt': {
		input: obj({ ...identity, ...binding }),
		output: obj({ dismissed: bool() }),
	},
}
export type DirectionRequest = Static<
	(typeof directionCommands)['direction.propose']['input']
>
export type DirectionProposal = Static<
	(typeof directionCommands)['direction.propose']['output']
>
export type DirectionGroup = Static<typeof group>
export type DirectionOp = Static<typeof operation>
export type DirectionReply = Static<typeof directionReplySchema>
export type DirectionNeed = Static<typeof directionNeedSchema>
export type DirectionArtPlan = Static<typeof directionArtPlanSchema>
export type DirectionArt = Static<typeof art>
export type DirectionSaved = Static<typeof saved>
