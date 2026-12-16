import { arr, int, obj, type Static, str } from '@earendil-works/pi-schema'

// 来源身份不含显示序号。重排、拆章、合卷只更新它指向的当前位置。
const id = str({ minLength: 1 })
export const sourceAnchorSchema = obj({
	sourceWorkId: id,
	importId: id,
	originalChapterId: id,
	originalParagraphId: id,
})
export type SourceAnchor = Static<typeof sourceAnchorSchema>

// 用户选区按选取时的文档顺序固定全部原段，偏移使用 JS 字符串的 UTF-16 单位，末端不含。
export const sourceCitationSchema = obj({
	anchors: arr(sourceAnchorSchema, { minItems: 1, uniqueItems: true }),
	startOffset: int({ minimum: 0 }),
	endOffset: int({ minimum: 0 }),
})
export type SourceCitation = Static<typeof sourceCitationSchema>
