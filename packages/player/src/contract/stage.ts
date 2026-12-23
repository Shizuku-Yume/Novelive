import type { AssetId } from '@novelive/format/playback'

export type {
	ActivePerformance,
	AssetId,
	SpriteState,
	StageSlot,
	StageSnapshot,
	StageState,
} from '@novelive/format/playback'

export const assetLookahead = { minimum: 20, default: 32 } as const

export interface PlayerResources {
	resolveAsset(assetId: AssetId): string | Promise<string>
	/** 角色身高相对普通成年人的比例；没有时按原尺寸显示。 */
	stature?(assetId: AssetId): number | undefined
}
