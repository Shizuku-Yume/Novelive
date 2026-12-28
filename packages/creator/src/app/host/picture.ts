import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { ConfigStore } from '../../config'
import { contentRevision, DomainProjectError } from '../../domain/project'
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
	const draw: NonNullable<CrewAppDependencies['drawPicture']> = async (
		project,
		workId,
		{
			prompt,
			references,
			transparent = false,
			signal,
			sample,
			configRevision,
			checkBasis,
		},
	) => {
		async function currentImage() {
			const image = await config.resolveImageModel()
			if (sample && configRevision !== contentRevision(image))
				throw new DomainProjectError('conflict', '绘图设置已变更，请重新确认。')
			return image
		}
		const image = await currentImage()
		if (!image.apiKey || !image.model.trim())
			throw { code: 'invalid_config', message: '还没有配置图片模型。' }
		const caps = resolveImageCapabilities(
			image.family,
			image.model,
			image.resolution,
		)
		const usage = scopedUsage(
			project.database,
			workId,
			sample?.taskId ?? randomUUID(),
			'draw',
			sample ? 'sample' : 'story',
		)
		const result = await imageRenderer(image, {
			signal: sample ? undefined : signal,
			dispatchSignal: sample ? signal : undefined,
			replay: strictReplayOptions(),
			requestKey: sample?.requestKey,
			onAccepted: sample?.onAccepted,
			confirmedTransientRetries: sample ? 0 : image.retries,
			beforeDispatch: sample
				? async () => {
						const checkDraft = await checkBasis?.()
						await currentImage()
						checkDraft?.()
					}
				: undefined,
			onDispatch: () => {
				const receipt = usage.begin(
					'draw',
					image.model,
					'image',
					image,
					sample?.requestKey,
				)
				sample?.onDispatch()
				return receipt
			},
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
		if ('error' in result) {
			if (!result.doNotRegenerate) sample?.onRefusal()
			throw result.error
		}
		if (!transparent || (await hasTransparency(result.bytes)))
			return result.bytes
		return removeBackground(result.bytes, sample ? undefined : signal)
	}
	// 指纹来自实际连接，包含预检行看不到的地址、账号和画幅设置；只传递摘要。
	draw.pin = async () => {
		const image = await config.resolveImageModel()
		return {
			revision: contentRevision(image),
			referenceLimit: resolveImageCapabilities(
				image.family,
				image.model,
				image.resolution,
			).referenceLimit,
		}
	}
	return draw
}
