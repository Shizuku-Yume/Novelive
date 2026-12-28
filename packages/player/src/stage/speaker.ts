import type { CompiledAction } from '@novelive/format/script'
import { type Container, Sprite, Texture } from 'pixi.js'
import type { StageState } from '../contract/stage'

type Cue = {
	portrait: Container
	tint: number
	level: number
	target: number
}

function visibleSpeaker(
	state: StageState,
	actions: readonly CompiledAction[],
	portraits: ReadonlyMap<string, Container>,
) {
	const { text, camera } = state
	if (
		text?.kind !== 'dialogue' ||
		!text.speaker ||
		!portraits.has(text.speaker) ||
		portraits.size < 2 ||
		state.cg ||
		state.foreground ||
		camera.motion !== 'reset' ||
		camera.zoom.target !== 'stage' ||
		camera.zoom.scale !== 1 ||
		actions.some(({ name }) =>
			['camera', 'zoom', 'shake', 'move'].includes(name),
		)
	)
		return
	// 重叠站位、重复身份或加载失败时，不把被挡住的人当作在场的对话方。
	const positions = new Set<number>()
	for (const sprite of Object.values(state.sprites)) {
		if (positions.has(sprite.transform.x)) return
		positions.add(sprite.transform.x)
	}
	if (positions.size !== portraits.size) return
	for (const portrait of portraits.values()) {
		// 换脸时旧表情在下，最后一个才是当前表情。
		const current = portrait.children.at(-1)
		if (!(current instanceof Sprite) || current.texture === Texture.EMPTY)
			return
	}
	return text.speaker
}

function paint({ portrait, tint, level }: Cue) {
	// 在当前场景的原始光色上压暗听者；连续抢话时绝不累乘上帧结果。
	const brightness = 1 - (33 / 255) * level
	portrait.tint =
		(Math.round((tint >> 16) * brightness) << 16) |
		(Math.round(((tint >> 8) & 255) * brightness) << 8) |
		Math.round((tint & 255) * brightness)
}

/** 只随画面时钟推进，不占用演出的完成队列；抢话时从当前强度反向走。 */
export class SpeakerPresence {
	private cues = new Map<string, Cue>()
	private moving = false

	reset() {
		this.cues.clear()
		this.moving = false
	}

	/** 每拍传入新建且已着色的立绘容器，上一拍只继承同一角色的明暗进度。 */
	commit(
		state: StageState,
		actions: readonly CompiledAction[],
		portraits: ReadonlyMap<string, Container>,
		instant: boolean,
	) {
		const speaker = visibleSpeaker(state, actions, portraits)
		if (!speaker) {
			this.reset()
			return
		}
		const snap =
			instant ||
			globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches
		const previous = this.cues
		this.cues = new Map()
		this.moving = false
		for (const [id, portrait] of portraits) {
			const target = Number(id !== speaker)
			const level = snap ? target : (previous.get(id)?.level ?? 0)
			if (!target && !level) continue
			const cue = { portrait, tint: portrait.tint, target, level }
			this.cues.set(id, cue)
			if (level) paint(cue)
			this.moving ||= level !== target
		}
	}

	tick(seconds: number) {
		if (!this.moving) return
		this.moving = false
		const step = seconds / 0.22
		for (const cue of this.cues.values()) {
			if (cue.level === cue.target) continue
			cue.level = cue.target
				? Math.min(1, cue.level + step)
				: Math.max(0, cue.level - step)
			paint(cue)
			this.moving ||= cue.level !== cue.target
		}
	}
}
