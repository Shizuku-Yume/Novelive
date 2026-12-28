import { cameraProjection, type slotX } from '@novelive/format/playback'
import type { CompiledAction } from '@novelive/format/script'
import {
	Application,
	BlurFilter,
	ColorMatrixFilter,
	Container,
	Graphics,
	Particle,
	ParticleContainer,
	RendererType,
	Sprite,
	Texture,
} from 'pixi.js'
import { AdjustmentFilter, GlitchFilter } from 'pixi-filters'
import type { SpriteState, StageState } from '../contract/stage'
import type { AssetWindow } from './assets'
import { portraitShadow, portraitTint } from './lighting'
import { dissolvePortrait } from './motion'
import { SpeakerPresence } from './speaker'
import { captureThumbnail } from './thumbnail'

type Tween = {
	elapsed: number
	duration: number
	update: (progress: number) => void
	finish: () => void
}

function eased(progress: number, name: string) {
	if (name === 'linear') return progress
	if (name === 'ease-in') return progress * progress
	if (name === 'ease-out') return 1 - (1 - progress) ** 2
	return progress * progress * (3 - 2 * progress)
}

/**
 * 立绘都从膝上画满整幅，同台时靠身高比例分大小：成年人略小于满幅，给更高的人留出余地；
 * 不到半人高的角色画的是全身，悬在画面中段，不沉到对话框后面。
 */
export function figure(stature: number | undefined) {
	if (stature === undefined) return { scale: 1, lift: 0 }
	const scale =
		stature >= 1
			? Math.min(1, 0.94 + (stature - 1) * 0.2)
			: 0.94 * (0.35 + 0.65 * stature)
	return { scale, lift: stature < 0.5 ? 150 : 0 }
}

function stand(sprite: Sprite, item: SpriteState, assets: AssetWindow) {
	const { scale, lift } = figure(assets.stature(item.assetId))
	sprite.position.set(0, 0 - lift)
	sprite.scale.x *= item.transform.scaleX * scale
	sprite.scale.y *= item.transform.scaleY * scale
	sprite.rotation = item.transform.rotation
}

export class PixiStage {
	readonly app = new Application()
	private world = new Container()
	private pictures = new Container()
	private weather = new ParticleContainer({
		dynamicProperties: { position: true, rotation: true, color: true },
	})
	private masks = new Graphics()
	private tweens: Tween[] = []
	private particles: Particle[] = []
	private particleTexture: Texture | undefined
	private state: StageState | undefined
	private time = 0
	private observer: ResizeObserver | undefined
	private canvasFilter = 'none'
	private portraits = new Map<string, Container>()
	private readonly speaker = new SpeakerPresence()
	private readonly shaded = new Map<Sprite, Texture>()
	private lighting = true
	private background?: Sprite
	private outgoingPictures?: Container
	private actions: readonly CompiledAction[] = []

	set characterLighting(enabled: boolean) {
		if (enabled === this.lighting) return
		this.lighting = enabled
		for (const [sprite, original] of this.shaded)
			sprite.texture = enabled ? portraitShadow(original) : original
		if (!enabled && this.outgoingPictures)
			this.tintPortraits(this.outgoingPictures, 0xffffff)
		this.lightPortraits(true)
	}

	// 换表情和转场时新旧立绘会同时在画面上，切换设置时两张都要更新。
	private shade(sprite: Sprite) {
		const original = sprite.texture
		if (original === Texture.EMPTY) return
		this.shaded.set(sprite, original)
		sprite.once('destroyed', () => this.shaded.delete(sprite))
		if (this.lighting) sprite.texture = portraitShadow(original)
	}

	private tintPortraits(pictures: Container, tint: number) {
		// 背景与插图是直接挂载的 Sprite，立绘容器包含整组换装、表情。
		for (const layer of pictures.children)
			if (!(layer instanceof Sprite)) layer.tint = tint
	}

	private lightPortraits(instant: boolean) {
		if (!this.state || !this.portraits.size) {
			this.speaker.reset()
			return
		}
		const { text } = this.state
		if (
			!this.lighting ||
			this.portraits.size < 2 ||
			text?.kind !== 'dialogue' ||
			!text.speaker ||
			!this.portraits.has(text.speaker)
		) {
			this.speaker.reset()
			this.tintPortraits(this.pictures, 0xffffff)
			return
		}
		this.tintPortraits(
			this.pictures,
			portraitTint(this.background?.texture, this.state),
		)
		this.speaker.commit(this.state, this.actions, this.portraits, instant)
	}

	/** 立绘随呼吸极轻地起伏。 */
	breathing = false

	async mount(host: HTMLElement) {
		await this.app.init({
			width: 960,
			height: 540,
			preference: 'webgl',
			backgroundAlpha: 0,
		})
		this.world.addChild(this.pictures, this.weather)
		this.app.stage.addChild(this.world, this.masks)
		host.append(this.app.canvas)
		this.observer = new ResizeObserver(() => {
			const { width, height } = host.getBoundingClientRect()
			const scale = Math.max(width / 960, height / 540)
			this.app.renderer.resize(width, height)
			this.app.stage.scale.set(scale)
			this.app.stage.position.set(
				(width - 960 * scale) / 2,
				(height - 540 * scale) / 2,
			)
			this.drawMask()
			Object.assign(this.app.canvas.style, {
				position: 'absolute',
				width: `${width}px`,
				height: `${height}px`,
				left: '0',
				top: '0',
				objectFit: 'fill',
			})
		})
		this.observer.observe(host)
		this.app.ticker.add((ticker) => this.tick(ticker.deltaMS / 1000))
	}

	private animate(
		duration: number,
		update: Tween['update'],
		finish = () => {},
	) {
		if (!duration) {
			update(1)
			finish()
			return
		}
		this.tweens.push({ elapsed: 0, duration, update, finish })
		update(0)
	}

	/**
	 * 回到与刚挂载时一致的空舞台：结束所有补间（走正常收尾，悬挂的提交
	 *  Promise 得以兑现），再清掉画面、粒子、滤镜、遮罩与相机变换。
	 *  状态重置为 undefined，下一次 commit 与全新挂载的首帧行为一致。
	 */
	reset() {
		this.complete()
		this.speaker.reset()
		this.background = undefined
		this.actions = []
		const pictures = new Container()
		this.world.addChildAt(pictures, 0)
		this.pictures.destroy({ children: true })
		this.portraits.clear()
		this.pictures = pictures
		this.weather.removeParticles()
		this.particles = []
		for (const filter of this.world.filters ?? []) filter.destroy()
		this.world.filters = []
		this.canvasFilter = 'none'
		this.app.canvas.style.filter = 'none'
		this.masks.clear()
		this.world.scale.set(1)
		this.world.position.set(0, 0)
		this.world.rotation = 0
		this.state = undefined
	}

	complete() {
		for (const tween of this.tweens) {
			tween.update(1)
			tween.finish()
		}
		this.tweens = []
	}

	thumbnail(visibleHeight = 1) {
		this.app.render()
		return captureThumbnail(this.app.canvas, visibleHeight, this.canvasFilter)
	}

	commit(
		state: StageState,
		assets: AssetWindow,
		actions: readonly CompiledAction[] = [],
		instant = false,
		beatActions = actions,
	) {
		this.complete()
		const previous = this.state
		this.state = structuredClone(state)
		const old = this.pictures
		const pictures = new Container()
		this.world.addChildAt(pictures, this.world.getChildIndex(old) + 1)
		this.pictures = pictures
		this.portraits.clear()
		const image = (texture: Texture, layer: Container, portrait = false) => {
			const sprite = new Sprite(texture)
			sprite.anchor.set(0.5, portrait ? 1 : 0.5)
			const scale = portrait
				? Math.min(540 / sprite.texture.height, 960 / sprite.texture.width)
				: Math.max(960 / sprite.texture.width, 540 / sprite.texture.height)
			sprite.scale.set(scale)
			sprite.position.set(480, portrait ? 540 : 270)
			layer.addChild(sprite)
			return sprite
		}
		this.actions = beatActions
		this.background = state.background
			? image(assets.get(state.background.assetId), pictures)
			: undefined
		for (const [slot, item] of Object.entries(state.sprites).sort(
			(a, b) => a[1].layer - b[1].layer,
		)) {
			const portrait = new Container()
			pictures.addChild(portrait)
			portrait.position.set(item.transform.x, item.transform.y)
			const character = item.assetId.split('/')[0]
			this.portraits.set(character, portrait)
			const sprite = image(assets.get(item.assetId), portrait, true)
			stand(sprite, item, assets)
			if (item.shadow) this.shade(sprite)
			const prior = previous?.sprites[slot as keyof typeof slotX]
			const portraitChange = actions.find(
				(action) =>
					['face', 'costume'].includes(action.name) &&
					action.assets.some((asset) => asset.id === item.assetId),
			)
			const duration = Number(portraitChange?.args.duration)
			if (
				prior &&
				prior.assetId !== item.assetId &&
				duration > 0 &&
				prior.assetId.split('/')[0] === character &&
				!instant &&
				sprite.texture !== Texture.EMPTY &&
				!state.cg &&
				!state.foreground &&
				!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches
			) {
				const texture = assets.get(prior.assetId)
				if (texture !== Texture.EMPTY) {
					const outgoing = image(texture, portrait, true)
					stand(outgoing, prior, assets)
					if (item.shadow) this.shade(outgoing)
					this.animate(
						duration,
						dissolvePortrait(
							this.app.renderer,
							portrait,
							outgoing,
							sprite,
							this.app.stage.scale.x *
								Math.max(this.world.scale.x, state.camera.zoom.scale),
						),
					)
				}
			}
			const move = actions.find(
				(action) => action.name === 'move' && action.args.slot === slot,
			)
			if (move && previous?.sprites[slot as keyof typeof slotX] && !instant) {
				const from =
					previous.sprites[slot as keyof typeof slotX]?.transform.x ??
					item.transform.x
				this.animate(Number(move.args.duration), (p) => {
					portrait.x =
						from +
						(item.transform.x - from) * eased(p, String(move.args.easing))
				})
			}
		}
		if (this.lighting) this.lightPortraits(instant)
		if (state.cg) image(assets.get(state.cg), pictures)
		if (state.foreground) image(assets.get(state.foreground), pictures)
		const change = actions.find(
			(action) =>
				['bg', 'show', 'hide'].includes(action.name) &&
				action.args.transition !== 'none',
		)
		if (change && !instant && previous) {
			this.outgoingPictures = old
			const duration = Number(change.args.duration)
			const transition = String(change.args.transition ?? 'fade')
			const clip = new Graphics()
			this.world.addChild(clip)
			if (transition.startsWith('wipe-') || transition === 'iris')
				pictures.mask = clip
			this.animate(
				duration,
				(p) => {
					if (transition.startsWith('wipe-')) {
						clip.clear()
						const horizontal =
							transition === 'wipe-left' || transition === 'wipe-right'
						const width = horizontal ? 960 * p : 960
						const height = horizontal ? 540 : 540 * p
						clip
							.rect(
								transition === 'wipe-left' ? 960 - width : 0,
								transition === 'wipe-up' ? 540 - height : 0,
								width,
								height,
							)
							.fill(0xffffff)
					} else if (transition === 'iris')
						clip
							.clear()
							.circle(480, 270, 551 * p)
							.fill(0xffffff)
					else if (transition === 'slide' || transition === 'push') {
						pictures.x = 960 * (1 - p)
						if (transition === 'push') old.x = -960 * p
					} else {
						pictures.alpha = transition === 'fade' ? Math.max(0, p * 2 - 1) : p
						if (transition === 'fade') old.alpha = Math.max(0, 1 - p * 2)
						if (transition === 'zoom') {
							pictures.scale.set(1.2 - 0.2 * p)
							pictures.position.set(-96 * (1 - p), -54 * (1 - p))
						}
					}
				},
				() => {
					pictures.mask = null
					clip.destroy()
					old.destroy({ children: true })
					this.outgoingPictures = undefined
				},
			)
		} else old.destroy({ children: true })
		if (JSON.stringify(previous?.filter) !== JSON.stringify(state.filter))
			this.setFilter(state)
		if (JSON.stringify(previous?.particle) !== JSON.stringify(state.particle))
			this.setParticles(state)
		this.drawMask()
		const { focus, scale } = cameraProjection(state.camera)
		const from = this.world.scale.x
		const camera = actions.find(
			(action) => action.name === 'zoom' || action.name === 'camera',
		)
		this.animate(instant ? 0 : Number(camera?.args.duration ?? 0), (p) => {
			const current =
				from +
				(scale - from) * eased(p, String(camera?.args.easing ?? 'linear'))
			this.world.scale.set(current)
			this.world.position.set(focus * (1 - current), 270 * (1 - current))
		})
		const shake = actions.find((action) => action.name === 'shake')
		if (shake && !instant) {
			const cameraX = () => focus * (1 - this.world.scale.x)
			this.animate(
				Number(shake.args.duration),
				(p) => {
					this.world.x =
						cameraX() +
						Math.sin(p * 90) * Number(shake.args.strength) * 24 * (1 - p)
				},
				() => {
					this.world.x = cameraX()
				},
			)
		}
		return new Promise<void>((resolve) =>
			this.animate(
				instant
					? 0
					: Math.max(0, ...this.tweens.map((tween) => tween.duration)),
				() => {},
				resolve,
			),
		)
	}

	/** 立绘按绘制顺序叠放，重叠时命中最上层。全屏插画遮住的人物从列表选。 */
	characterAt(clientX: number, clientY: number) {
		if (this.state?.cg || this.state?.foreground || !this.portraits.size) return
		const rect = this.app.canvas.getBoundingClientRect()
		if (
			clientX < rect.left ||
			clientX >= rect.right ||
			clientY < rect.top ||
			clientY >= rect.bottom
		)
			return
		const x = ((clientX - rect.left) / rect.width) * this.app.screen.width
		const y = ((clientY - rect.top) / rect.height) * this.app.screen.height
		let hit: string | undefined
		for (const [character, portrait] of this.portraits) {
			const bounds = portrait.getBounds()
			if (
				x >= bounds.minX &&
				x <= bounds.maxX &&
				y >= bounds.minY &&
				y <= bounds.maxY
			)
				hit = character
		}
		return hit
	}
	/** 台上某个人的小动作：发抖、吓一跳、点头。 */
	gesture(character: string, motion: 'shake' | 'jump' | 'nod') {
		const portrait = this.portraits.get(character)
		if (!portrait || portrait.destroyed) return
		const { x, y } = portrait
		this.animate(
			motion === 'nod' ? 0.6 : 0.45,
			(p) => {
				if (portrait.destroyed) return
				if (motion === 'shake') portrait.x = x + Math.sin(p * 25) * 7 * (1 - p)
				else
					portrait.y =
						y + Math.sin(p * Math.PI) * (motion === 'jump' ? -16 : 13)
			},
			() => {
				if (!portrait.destroyed) portrait.position.set(x, y)
			},
		)
	}

	private drawMask() {
		this.masks.clear()
		const mask = this.state?.mask
		if (!mask) return
		const width = this.app.screen.width / this.app.stage.scale.x
		const height = this.app.screen.height / this.app.stage.scale.y
		const x = (960 - width) / 2
		const y = (540 - height) / 2
		if (mask.shape === 'letterbox') {
			const bar = height * mask.strength * 0.185
			this.masks
				.rect(x, y, width, bar)
				.rect(x, y + height - bar, width, bar)
				.fill(0x000000)
		} else
			for (let i = 0; i < 24; i++) {
				const inset = (i * height) / 135
				this.masks
					.rect(x + inset, y + inset, width - inset * 2, height - inset * 2)
					.stroke({
						width: height / 67.5,
						color: 0x000000,
						alpha: mask.strength * (1 - i / 24) * 0.2,
					})
			}
	}

	private setFilter(state: StageState) {
		for (const filter of this.world.filters ?? []) filter.destroy()
		const filter = state.filter
		if (this.app.renderer?.type === RendererType.CANVAS) {
			this.world.filters = []
			this.canvasFilter = !filter
				? 'none'
				: filter.effect === 'brightness'
					? `brightness(${filter.value})`
					: filter.effect === 'blur'
						? `blur(${filter.value * 10}px)`
						: filter.effect === 'sepia'
							? `sepia(${Math.min(1, filter.value)})`
							: 'none'
			this.app.canvas.style.filter = this.canvasFilter
			return
		}
		if (!filter) {
			this.world.filters = []
			return
		}
		switch (filter.effect) {
			case 'blur':
				this.world.filters = [new BlurFilter({ strength: filter.value * 10 })]
				break
			case 'brightness':
				this.world.filters = [
					new AdjustmentFilter({ brightness: filter.value }),
				]
				break
			case 'glitch':
				this.world.filters = [new GlitchFilter({ offset: filter.value * 40 })]
				break
			case 'sepia': {
				const matrix = new ColorMatrixFilter()
				matrix.sepia(false)
				matrix.alpha = Math.min(1, filter.value)
				this.world.filters = [matrix]
				break
			}
		}
	}

	private setParticles(state: StageState) {
		this.weather.removeParticles()
		this.particles = []
		if (!state.particle) return
		if (!this.particleTexture) {
			const canvas = document.createElement('canvas')
			canvas.width = canvas.height = 8
			const context = canvas.getContext('2d')
			if (!context) throw new Error('无法创建粒子纹理')
			context.fillStyle = '#ffffff'
			context.beginPath()
			context.ellipse(4, 4, 4, 3, 0, 0, Math.PI * 2)
			context.fill()
			this.particleTexture = Texture.from(canvas, true)
		}
		for (let i = 0; i < Math.round(state.particle.intensity * 160); i++) {
			const randomX = Math.sin((i + 1) * 127.1) * 43758.5453
			const randomY = Math.sin((i + 1) * 311.7) * 96453.9127
			const particle = new Particle({
				texture: this.particleTexture,
				x: (randomX - Math.floor(randomX)) * 960,
				y: (randomY - Math.floor(randomY)) * 540,
				scaleX: (state.particle.effect === 'rain' ? 1 : 5) / 8,
				scaleY: (state.particle.effect === 'rain' ? 18 : 5) / 8,
				tint: state.particle.effect === 'sakura' ? 0xffb7d5 : 0xffffff,
				alpha: 0.7,
			})
			this.particles.push(particle)
			this.weather.addParticle(particle)
		}
	}

	private tick(seconds: number) {
		this.speaker.tick(seconds)
		this.time += seconds
		if (this.state?.camera.motion === 'sway')
			this.world.rotation = Math.sin(this.time * 1.5) * 0.008
		else this.world.rotation = 0
		if (this.breathing)
			for (const portrait of this.portraits.values())
				if (!portrait.destroyed)
					portrait.scale.y = 1 + (1 + Math.sin(this.time * 1.25)) * 0.0018
		for (const tween of [...this.tweens]) {
			tween.elapsed += seconds
			const p = Math.min(1, tween.elapsed / tween.duration)
			tween.update(p)
			if (p === 1) {
				tween.finish()
				this.tweens.splice(this.tweens.indexOf(tween), 1)
			}
		}
		const weather = this.state?.particle
		if (weather)
			for (const particle of this.particles) {
				const velocity =
					seconds * weather.speed * (weather.effect === 'rain' ? 500 : 70)
				particle.y =
					(particle.y +
						velocity * Math.cos((weather.angle * Math.PI) / 180) +
						540) %
					540
				particle.x =
					(particle.x +
						velocity * Math.sin((weather.angle * Math.PI) / 180) +
						960) %
					960
				if (weather.effect === 'sakura') particle.rotation += seconds
			}
	}

	destroy() {
		this.complete()
		this.speaker.reset()
		this.portraits.clear()
		this.background = undefined
		this.actions = []
		this.observer?.disconnect()
		this.app.destroy({ removeView: true }, { children: true })
		this.particleTexture?.destroy(true)
	}
}
