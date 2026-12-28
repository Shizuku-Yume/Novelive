import {
	Container,
	Matrix,
	type Renderer,
	RenderTexture,
	Sprite,
} from 'pixi.js'

/** 两张预乘透明度的立绘先在透明底上相加，再整体盖到背景上。
 * 直接叠到背景上时，两张半透明图会留下 25% 的背景。 */
export function dissolvePortrait(
	renderer: Renderer,
	portrait: Container,
	outgoing: Sprite,
	incoming: Sprite,
	screenScale: number,
) {
	// 只在立绘自己的坐标系里合成；站位、移动和镜头仍只作用在父容器上。
	const pair = new Container()
	pair.addChild(outgoing, incoming)
	const bounds = pair.getLocalBounds()
	// 镜头放大没有上限；中间纹理不必比原图还大。
	const nativeScale =
		Math.max(outgoing.texture.height, incoming.texture.height) / bounds.height
	const resolution = Math.max(1, Math.min(screenScale, nativeScale))
	const texture = RenderTexture.create({
		width: Math.ceil(bounds.width * resolution),
		height: Math.ceil(bounds.height * resolution),
	})
	const transform = new Matrix()
		.translate(-bounds.x, -bounds.y)
		.scale(resolution, resolution)
	const composite = portrait.addChild(new Sprite(texture))
	composite.position.set(bounds.x, bounds.y)
	composite.scale.set(1 / resolution)
	incoming.blendMode = 'add'
	return (p: number) => {
		if (p === 1) {
			incoming.alpha = 1
			incoming.blendMode = 'normal'
			portrait.addChild(incoming)
			composite.destroy({ texture: true, textureSource: true })
			pair.destroy({ children: true })
			return
		}
		// Pixi 将透明度截为字节，先取整再求补，保证不透明身体始终满 255。
		const alpha = Math.round(255 * p)
		outgoing.alpha = (255 - alpha) / 255
		incoming.alpha = alpha / 255
		renderer.render({
			container: pair,
			target: texture,
			transform,
			clear: true,
		})
	}
}
