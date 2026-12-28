import type { ImageContent } from '@earendil-works/pi-ai'
import { prepareLlmImage } from '../../../models'

const background = '#e5e5e5'

export async function portraitPreview(bytes: Buffer): Promise<ImageContent> {
	const prepared = await prepareLlmImage(bytes, {
		flattenAlpha: true,
		background,
	})
	return {
		type: 'image',
		mimeType: prepared.mimeType,
		data: prepared.bytes.toString('base64'),
	}
}

export async function preparePortraitReview(
	candidate: Buffer,
	base?: Buffer,
	poseVariant = false,
) {
	const images = [await portraitPreview(candidate)]
	const notes = [
		'图 1 为本次候选。',
		`背景是否透明已由程序逐像素检查。预览在透明处铺了浅灰底（${background}）只为方便看图，不要评价背景、底色或抠图边缘。`,
	]
	if (base) {
		images.push(await portraitPreview(base))
		notes.push(
			poseVariant
				? '图 2 为姿势差分的底图。允许指定动作改变轮廓，核对动作和视线能否读懂、手指和道具有无错漏或重复。人物身份、服装、光照、头部位置、比例和取景应一致，切换时不能明显跳动。'
				: '图 2 为它的基准图。出图模型每次都会重画整张，发丝、褶皱和边缘有细微出入是正常的，人物大小和位置也已由程序核对过；只看表情对不对、是不是同一个人同一身衣服。',
		)
	}
	return { images, note: notes.join('\n') }
}
