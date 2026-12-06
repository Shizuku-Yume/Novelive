import type { ProductionSnapshot } from '@novelive/creator/contract'

/** 视觉工作台快照（`ProductionSnapshot.visual` 非空形态），切片间共享的契约类型。 */
export type Visual = NonNullable<ProductionSnapshot['visual']>
export type VisualCard = Visual['cards'][number]
export type VisualGroup = Visual['groups'][number]
export type VisualVersion = VisualGroup['versions'][number]
export type VisualCandidate = VisualVersion['candidates'][number]

/** 画风卡 / 角色卡组件的统一入参（s2 StyleCard、s3 CharacterCard、s4 CardHeader 共用）。 */
export interface CardProps {
	workId: string
	visual: Visual
	card: VisualCard
}
