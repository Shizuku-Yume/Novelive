/**
 * 设定集字段编辑器的公开入口：原 BibleFields.tsx 按职责拆分为
 * valueFormat / StructuredValue / EntryChips / OtherFields / ChangeList / occurrences / 各分类视图。
 * 这里只re-export外部真正使用的名字，内部 helper 不对外暴露。
 */

export { ChangeList, ClampedText } from './ChangeList'
export { AskAgentButton, LayerChip, StatusChip } from './EntryChips'
export { EntryDetails } from './EntryDetails'
export { ForeshadowingView } from './ForeshadowingView'
export { GlossaryTable } from './GlossaryTable'
export { LocationCard } from './LocationCard'
export { OtherFields } from './OtherFields'
export { Occurrences } from './occurrences'
export { RelationCard } from './RelationCard'
export { StylesView } from './StylesView'
export { TimelineView } from './TimelineView'
export { formatConflictValue, labelFor } from './valueFormat'
