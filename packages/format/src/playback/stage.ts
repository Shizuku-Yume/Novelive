import type { CompiledAction } from '../script'
import type { SpriteState, StageSlot, StageState } from './index'

export const slotX = { left: 240, center: 480, right: 720 } as const

export function cameraProjection({ motion, zoom }: StageState['camera']) {
	return {
		focus: zoom.target === 'stage' ? slotX.center : slotX[zoom.target],
		scale:
			zoom.scale * (motion === 'push-in' ? 1.12 : motion === 'sway' ? 1.03 : 1),
	}
}

type Rendered = (id: string) => boolean

export function stageCover(state: StageState, rendered?: Rendered) {
	const { foreground, cg } = state
	if (foreground && rendered?.(foreground) !== false) return foreground
	if (cg && rendered?.(cg) !== false) return cg
}

export interface StageView {
	cover?: string
	background?: string
	sprites: SpriteState[]
}

/** Settled layers only. A loaded placeholder can occlude another portrait
 * even if it cannot establish the occupant's identity or expression. */
export function stageView(state: StageState, rendered?: Rendered): StageView {
	if (state.filter?.effect === 'brightness' && state.filter.value === 0)
		return { sprites: [] }
	const cover = stageCover(state, rendered)
	if (cover) return { cover, sprites: [] }
	const { focus, scale } = cameraProjection(state.camera)
	const sprites: SpriteState[] = []
	for (const sprite of Object.values(state.sprites)) {
		const x = focus + (sprite.transform.x - focus) * scale
		if (x < 0 || x > slotX.center * 2 || rendered?.(sprite.assetId) === false)
			continue
		const index = sprites.findIndex((s) => s.transform.x === sprite.transform.x)
		if (index < 0) sprites.push(sprite)
		else if (sprites[index].layer <= sprite.layer) sprites[index] = sprite
	}
	const background = state.background?.assetId
	return {
		background:
			background && rendered?.(background) !== false ? background : undefined,
		sprites,
	}
}

export function emptyStage(): StageState {
	return {
		background: null,
		sprites: {},
		cg: null,
		foreground: null,
		camera: {
			motion: 'reset',
			zoom: { scale: 1, target: 'stage' },
			shake: null,
		},
		particle: null,
		mask: null,
		filter: null,
		text: null,
	}
}

export function direct(state: StageState, action: CompiledAction): StageState {
	const next = structuredClone(state)
	const a = action.args
	const slot = a.slot as StageSlot
	const asset = action.assets[0]?.id ?? null
	switch (action.name) {
		case 'bg':
			if (asset !== next.background?.assetId)
				next.background = asset
					? {
							assetId: asset,
							transition:
								a.transition === 'none'
									? null
									: {
											fromAssetId: next.background?.assetId ?? null,
											name: String(a.transition),
											durationSeconds: Number(a.duration),
										},
						}
					: null
			break
		case 'cg':
			next.cg = asset
			break
		case 'fg':
			next.foreground = asset
			break
		case 'show':
			if (asset) {
				// 同一个人只站一处：换位置登场时，原来的位置空出来。
				for (const [key, sprite] of Object.entries(next.sprites))
					if (
						key !== slot &&
						sprite.assetId.split('/')[0] === asset.split('/')[0]
					)
						delete next.sprites[key as StageSlot]
				next.sprites[slot] =
					next.sprites[slot]?.assetId.split('/')[0] === asset.split('/')[0]
						? { ...next.sprites[slot], assetId: asset }
						: {
								assetId: asset,
								position: slot,
								transform: {
									x: slotX[slot],
									y: 540,
									scaleX: 1,
									scaleY: 1,
									rotation: 0,
								},
								layer: Object.keys(slotX).indexOf(slot),
							}
			}
			break
		case 'shadow':
			for (const sprite of Object.values(next.sprites)) {
				if (sprite.assetId.split('/')[0] !== a.target) continue
				if (a.mode === 'on') sprite.shadow = true
				else delete sprite.shadow
			}
			break
		case 'face':
		case 'costume':
			for (const item of action.assets) {
				for (const [key, sprite] of Object.entries(next.sprites)) {
					if (
						item.slot
							? key === item.slot
							: sprite.assetId.split('/')[0] === item.id.split('/')[0]
					)
						sprite.assetId = item.id
				}
			}
			break
		case 'hide':
			for (const [key, sprite] of Object.entries(next.sprites))
				if (
					Object.hasOwn(slotX, String(a.target))
						? key === a.target
						: sprite.assetId.split('/')[0] === a.target
				)
					delete next.sprites[key as StageSlot]
			break
		case 'move':
			if (next.sprites[slot])
				next.sprites[slot].transform.x = slotX[a.target as StageSlot]
			break
		case 'camera':
			next.camera.motion = a.motion as StageState['camera']['motion']
			if (a.motion === 'reset') next.camera.zoom = { scale: 1, target: 'stage' }
			break
		case 'zoom':
			next.camera.zoom = {
				scale: Number(a.scale),
				target: a.target as StageSlot | 'stage',
			}
			break
		case 'shake':
			next.camera.shake = { strength: Number(a.strength) }
			break
		case 'particle':
			next.particle =
				a.effect === 'none'
					? null
					: {
							effect: a.effect as 'rain' | 'snow' | 'sakura',
							intensity: Number(a.intensity),
							speed: Number(a.speed),
							angle: Number(a.angle),
						}
			break
		case 'mask':
			next.mask =
				a.shape === 'none'
					? null
					: {
							shape: a.shape as 'vignette' | 'letterbox',
							strength: Number(a.strength),
						}
			break
		case 'filter':
			next.filter =
				a.effect === 'none'
					? null
					: {
							effect: a.effect as 'blur' | 'brightness' | 'sepia' | 'glitch',
							value: Number(a.value),
						}
			break
	}
	return next
}
