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
	union,
} from '@earendil-works/pi-schema'
import {
	paragraphId,
	sceneId,
	workId,
	workSettingsSchema,
} from '@novelive/format/model'
import { lineEdit } from './editor'
import { outlineSelectionSchema } from './outline'
import { decisionRefSchema, nonEmptyId, objectRefSchema } from './refs'
import { messageFocusSchema, routeSchema } from './routes'
import { sourceCitationSchema } from './source'

const offset = int({ minimum: 0 })
export const sessionCitationSchema = union([
	obj({
		label: nonEmptyId,
		excerpt: nonEmptyId,
		citation: sourceCitationSchema,
	}),
	obj({
		label: nonEmptyId,
		excerpt: nonEmptyId,
		target: objectRefSchema,
		startOffset: offset,
		endOffset: offset,
	}),
])
export type SessionCitation = Static<typeof sessionCitationSchema>

export const messageContext = {
	authority: opt(oneOf(['read_only', 'no_images', 'selected_lines'])),
	focus: opt(nullable(messageFocusSchema)),
	page: opt(routeSchema),
	replyToEntryId: opt(nonEmptyId),
	decisionRef: opt(decisionRefSchema),
	citations: opt(arr(sessionCitationSchema)),
}
export const messageContent = {
	...messageContext,
	text: opt(str()),
	attachmentPaths: opt(arr(nonEmptyId)),
}
export const draftContentSchema = obj({
	...messageContent,
	edits: opt(arr(obj({ sceneId, edit: lineEdit }))),
	scenes: opt(
		arr(
			obj({
				sceneId,
				nvs: str(),
				sourceIds: arr(paragraphId, { uniqueItems: true }),
			}),
			{ minItems: 1 },
		),
	),
	rewrite: opt(
		obj({
			sceneId,
			itemId: nonEmptyId,
			hunkIds: arr(nonEmptyId, { uniqueItems: true, minItems: 1 }),
			sourceIds: arr(paragraphId, { minItems: 1, uniqueItems: true }),
		}),
	),
	visual: opt(
		obj({
			assetId: nonEmptyId,
			candidateId: opt(nonEmptyId),
			notes: opt(str()),
			tags: opt(arr(str())),
			extra: opt(str()),
		}),
	),
	settings: opt(workSettingsSchema),
	outline: opt(outlineSelectionSchema),
	illustrations: opt(
		arr(
			obj({
				illustrationId: nonEmptyId,
				selected: bool(),
				category: opt(str()),
				note: opt(str()),
			}),
		),
	),
})
export type DraftContent = Static<typeof draftContentSchema>

const draftBase = {
	baseRevision: union([offset, nonEmptyId]),
	partId: opt(nonEmptyId),
}
const draftKey = {
	workId,
	kind: oneOf(['script', 'review', 'session', 'settings']),
	ownerId: nonEmptyId,
	...draftBase,
}
export const draftKeySchema = obj(draftKey)
export type DraftKey = Static<typeof draftKeySchema>
export const sessionDraftRefSchema = obj({ ...draftBase, draftId: nonEmptyId })
export const draftRecordSchema = obj({
	...draftKey,
	draftId: nonEmptyId,
	content: draftContentSchema,
	baseFields: opt(map(str())),
	updatedAt: offset,
})
export type DraftRecord = Static<typeof draftRecordSchema>

export const draftCommands = {
	'crew.draft.get': {
		input: draftKeySchema,
		output: obj({ draft: nullable(draftRecordSchema) }),
	},
	'crew.draft.put': {
		input: obj({
			...draftKey,
			baseFields: opt(map(str())),
			content: draftContentSchema,
			retarget: opt(bool()),
		}),
		output: obj({ draft: draftRecordSchema }),
	},
	'crew.draft.discard': {
		input: obj({
			...draftKey,
			expected: opt(obj({ draftId: nonEmptyId, updatedAt: offset })),
		}),
		output: obj({ discarded: bool() }),
	},
}
