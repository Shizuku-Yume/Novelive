import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { ConfigStore } from '../../config'
import {
	hasTransparency,
	imageRenderer,
	imageSize,
	removeBackground,
	resolveImageCapabilities,
} from '../../models'
import type { ReplayOptions } from '../../replay'
import { scopedUsage } from '../../usage'
import type { CrewAppDependencies } from '../handlers'

/** 故事里随手画的插图：直接请图片模型画，用量照样记在作品上。 */
export function createPictureRenderer(
	config: ConfigStore,
	strictReplayOptions: () => ReplayOptions | undefined,
): NonNullable<CrewAppDependencies['drawPicture']> {
	return async (
		project,
		workId,
		{ prompt, references, transparent = false, signal },
	) => {
		const image = await config.resolveImageModel()
		if (!image.apiKey || !image.model.trim())
			throw { code: 'invalid_config', message: '还没有配置图片模型。' }
		const caps = resolveImageCapabilities(
			image.family,
			image.model,
			image.resolution,
		)
		const usage = scopedUsage(project.database, workId, randomUUID(), 'draw')
		const result = await imageRenderer(image, {
			signal,
			replay: strictReplayOptions(),
			confirmedTransientRetries: image.retries,
			onUncertainRetry: () => randomUUID(),
			onDispatch: () => usage.begin('draw', image.model, 'image', image),
		})(
			prompt,
			await Promise.all(
				references
					.slice(0, caps.referenceLimit)
					.map((bytes) => sharp(bytes).png().toBuffer()),
			),
			imageSize(caps, image.nativeMaxEdge, transparent),
			transparent,
		)
		if ('error' in result) throw result.error
		if (!transparent || (await hasTransparency(result.bytes)))
			return result.bytes
		return removeBackground(result.bytes, signal)
	}
}
