import {
	arr,
	nullable,
	obj,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	entityId,
	lineId,
	paragraphId,
	sceneId,
	workId,
} from '@novelive/format/model'

/**
 * 契约共享叶子模块：editor 与 chat 两个命令域都依赖的目标/修订/改写
 * 基础 schema。独立成叶是为了让 editor.ts 可以反向引用 chat.ts 的
 * proposalSchema（bible.get 内嵌候选）而不产生模块循环——chat.ts 与
 * editor.ts 都从本模块取这些基础件，彼此不再互相依赖。
 */

const text = str({ minLength: 1 })
const nvsLine = str({ minLength: 1, pattern: '^[^\\r\\n]+$' })

export const revisionSchema = text
export const workTarget = { workId }
export const chapterTarget = { ...workTarget, chapterId: entityId }
export const sceneTarget = { ...chapterTarget, sceneId }

export const rewriteRequestSchema = obj({
	...sceneTarget,
	expectedRevision: revisionSchema,
	instruction: text,
	sourceIds: opt(arr(paragraphId, { minItems: 1, uniqueItems: true })),
})
export const rewriteProposalSchema = obj({
	...sceneTarget,
	proposalId: text,
	expectedRevision: revisionSchema,
	hunks: arr(
		obj({
			id: text,
			afterLineId: nullable(lineId),
			before: arr(nvsLine),
			after: arr(nvsLine),
			// Hunks touching stage directions (演出指令) are anchored at the
			// beat whose directions they change: `directiveBeat` is the line id
			// of the text line the directions belong to, or null when the beat
			// itself is added or removed. Apply requires every `after` line of
			// such a hunk to compile as a valid directive.
			directiveBeat: opt(nullable(lineId)),
		}),
		{ minItems: 1 },
	),
})
export type RewriteRequest = Static<typeof rewriteRequestSchema>
export type RewriteProposal = Static<typeof rewriteProposalSchema>

/**
 * 把联合类型折叠成交叉类型：commands.ts 与 event-assembly.ts 的装配泛型
 * 共用这一份定义。
 */
export type UnionToIntersection<U> = (
	U extends unknown
		? (value: U) => void
		: never
) extends (value: infer I) => void
	? I
	: never
