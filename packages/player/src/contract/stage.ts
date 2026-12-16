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
}
