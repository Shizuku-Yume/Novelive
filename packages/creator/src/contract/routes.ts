import {
	int,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'

import {
	anchorKindSchema,
	contentRefSchema,
	crewRoleSchema,
	decisionRefSchema,
	nonEmptyId,
	objectRefSchema,
	publicationRefSchema,
} from './refs'

/**
 * 路由/焦点/导航引用分片：消息与会话指向界面位置的引用类型
 * （`messageFocus*` 一族）在这里定义并被各能力分片引用；新增导航定位
 * 相关的引用类型应挂在本文件，而不是散落在会话或编辑部契约中。
 * 基础件（`nonEmptyId` 等）来自 `./refs` 叶子分片。
 */

export const messageFocusKinds = [
	'chapter',
	'scene',
	'sentence',
	'paragraph',
	'asset',
	'character',
	'location',
	'cg',
	'style',
	'glossary',
	'timeline',
	'relation',
	'foreshadowing',
	'rule',
	'custom',
] as const
export const messageFocusKindSchema = oneOf(messageFocusKinds)
export type MessageFocusKindDto = Static<typeof messageFocusKindSchema>

export const messageFocusSchema = obj({
	kind: messageFocusKindSchema,
	id: nonEmptyId,
	label: opt(str()),
	chapterId: opt(str()),
	sceneId: opt(str()),
	sentenceId: opt(str()),
	assetId: opt(str()),
	field: opt(str()),
	contentRef: opt(contentRefSchema),
	objectRevision: opt(union([int({ minimum: 0 }), nonEmptyId])),
	decisionRef: opt(decisionRefSchema),
})
export type MessageFocusDto = Static<typeof messageFocusSchema>

export const routeSchema = obj({
	workId: nonEmptyId,
	view: nonEmptyId,
	itemId: opt(nonEmptyId),
	proposalId: opt(nonEmptyId),
	cardId: opt(nonEmptyId),
	requestKey: opt(nonEmptyId),
	sessionId: opt(nonEmptyId),
	role: opt(crewRoleSchema),
	anchorKind: opt(anchorKindSchema),
	anchorId: opt(nonEmptyId),
	focus: opt(messageFocusSchema),
	chapterId: opt(nonEmptyId),
	resultRef: opt(objectRefSchema),
	publicationRef: opt(publicationRefSchema),
})
export type Route = Static<typeof routeSchema>
