import assert from 'node:assert/strict'
import { kernelRequest, kernelSse } from '../../kernel-sse'
import { connection } from './fixture'
import { referencePng, sampleWebp } from './images'

/**
 * Style-library cassette author. All responses are synthesized in-process:
 * the scripted vision model classifies by the uploaded bytes (each synthetic
 * reference PNG is distinct per key, so the responder can tell them apart),
 * the scripted describer answers the eight style items, and the scripted
 * image endpoint renders tiny sharp webp images. Nothing here can contact a
 * provider. Cassette rows are tagged `not-a-provider-recording`.
 *
 * Regenerate from the repository root:
 *   NL_REPLAY=strict pnpm exec tsx tests/fixtures/cassettes/style-library/author.ts
 *
 * (The author itself drives record mode through createReplayFetch; the
 * NL_REPLAY env only keeps incidental createReplayFetch() consumers off the
 * network.)
 */

const classifications: Record<
	string,
	{
		assetType: 'sprite' | 'scene' | 'cg'
		hasPerson: boolean
		gender?: 'male' | 'female'
		age?: 'child' | 'teen' | 'adult' | 'elder'
		colorMode: 'color' | 'mono'
		reason: string
	}
> = {
	heroine: {
		assetType: 'sprite',
		hasPerson: true,
		gender: 'female',
		age: 'teen',
		colorMode: 'color',
		reason: '制服少女全身立绘，背景透明。',
	},
	hero: {
		assetType: 'sprite',
		hasPerson: true,
		gender: 'male',
		age: 'teen',
		colorMode: 'color',
		reason: '制服少年全身立绘，背景透明。',
	},
	rival: {
		assetType: 'sprite',
		hasPerson: true,
		gender: 'female',
		age: 'adult',
		colorMode: 'color',
		reason: '成年女性半身立绘。',
	},
	ink: {
		assetType: 'sprite',
		hasPerson: true,
		gender: 'female',
		age: 'teen',
		colorMode: 'mono',
		reason: '黑白线稿立绘，只有灰阶。',
	},
	classroom: {
		assetType: 'scene',
		hasPerson: false,
		colorMode: 'color',
		reason: '白昼教室背景，无人。',
	},
	park: {
		assetType: 'scene',
		hasPerson: false,
		colorMode: 'color',
		reason: '傍晚公园背景，无人。',
	},
	festival: {
		assetType: 'cg',
		hasPerson: true,
		gender: 'female',
		age: 'teen',
		colorMode: 'color',
		reason: '祭典前的人群插画，多人镜头。',
	},
	rooftop: {
		assetType: 'cg',
		hasPerson: true,
		gender: 'male',
		age: 'teen',
		colorMode: 'color',
		reason: '天台独处的少年插画。',
	},
}

export const scriptedDescriptionItems = {
	lines: '线稿为纯黑细线，外轮廓略粗于内部细节，笔触干净无抖动。',
	coloring: '赛璐璐平涂，色块边界硬，饱和度高，肤色偏暖粉橙。',
	shading: '一层硬边阴影，阴影色相偏紫，暗部压到明度三成左右。',
	eyes: '瞳孔多层高光，上部深色渐变，睫毛眼线粗黑，眼睛占脸部比例大。',
	hair: '发束分组明确，发丝线密集，环形高光，发梢锐利，明暗差大。',
	clothes: '褶皱简化成几何块面，衣边有深色描线，图案平贴无纹理。',
	overall: '画面干净，完成度高，光感强，比默认动画风更鲜艳锐利。',
	avoid: '不要厚涂笔触，不要写实鼻翼，不要水彩纸纹，不要灰暗发色。',
}

/** The first describe answer of the `failing` scenario carries 柔和. */
function bannedDescription() {
	return { ...scriptedDescriptionItems, coloring: '赛璐璐平涂，整体柔和明亮。' }
}

/**
 * Map request-carried image bytes back to the reference key. Uploads use
 * `referencePng(key)` bytes; the responder compares against every key.
 */
async function keyOfBytes(bytes: Buffer): Promise<string | undefined> {
	for (const key of [
		'heroine',
		'hero',
		'rival',
		'ink',
		'classroom',
		'park',
		'festival',
		'rooftop',
	]) {
		const reference = await referencePng(key, { mono: key === 'ink' })
		if (reference.equals(bytes)) return key
	}
	return undefined
}

function imageParts(body: { messages?: { content?: unknown }[] }): Buffer[] {
	const buffers: Buffer[] = []
	for (const message of body.messages ?? []) {
		if (!Array.isArray(message.content)) continue
		for (const part of message.content) {
			if (!part || typeof part !== 'object') continue
			if ('image_url' in part) {
				const imageUrl = part.image_url
				if (
					imageUrl &&
					typeof imageUrl === 'object' &&
					'url' in imageUrl &&
					typeof imageUrl.url === 'string'
				)
					buffers.push(
						Buffer.from(imageUrl.url.replace(/^data:[^,]*,/, ''), 'base64'),
					)
			} else if (
				'type' in part &&
				part.type === 'image' &&
				'data' in part &&
				typeof part.data === 'string'
			) {
				buffers.push(Buffer.from(part.data, 'base64'))
			}
		}
	}
	return buffers
}

export type AuthorHooks = {
	onClassify?: (key: string | undefined) => void
	onDescribe?: () => void
	onImage?: (prompt: string) => void
}

/** The scripted provider: deterministic answers keyed on request content. */
export function syntheticProvider(
	hooks: AuthorHooks = {},
): typeof globalThis.fetch {
	return async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		assert.equal(url.origin, 'https://relay.invalid')
		if (url.pathname.includes('/images/')) {
			const isMultipart = request.headers
				.get('content-type')
				?.startsWith('multipart/')
			const body = isMultipart
				? Object.fromEntries(await request.formData())
				: await request.json()
			const prompt = String(body.prompt ?? '')
			hooks.onImage?.(prompt)
			const image = await sampleWebp(
				`out:${prompt.length}:${prompt.slice(0, 24)}`,
			)
			return Response.json({
				data: [{ b64_json: image.toString('base64') }],
				usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
			})
		}
		const body = await request.json()
		const kernel = kernelRequest(body)
		if (kernel.tools.includes('submit_classification')) {
			let key: string | undefined
			for (const bytes of imageParts(body)) {
				key = (await keyOfBytes(bytes)) ?? key
			}
			hooks.onClassify?.(key)
			const verdict = key
				? (classifications[key] ?? classifications.heroine)
				: classifications.heroine
			return kernelSse('submit_classification', verdict)
		}
		if (kernel.tools.includes('submit_style_description')) {
			hooks.onDescribe?.()
			// The deterministic banned-word retry: when the request text already
			// names the violation (the retry prompt points it out) the answer is
			// clean; otherwise the `failing` variant answers with the banned word.
			const retry = kernel.text.includes('禁用词')
			const banned =
				kernel.text.includes('scenario:failing') ||
				body.model === 'offline-style-visual-failing'
			return kernelSse(
				'submit_style_description',
				retry || !banned ? scriptedDescriptionItems : bannedDescription(),
			)
		}
		throw new Error(
			`Unexpected request: tools=${kernel.tools.join(',')} ${kernel.text.slice(0, 120)}`,
		)
	}
}

/** Vision connection with the model id varied per scenario to isolate keys. */
export function visionFor(scenario: string) {
	return {
		...connection,
		model:
			scenario === 'happy'
				? connection.model
				: `offline-style-visual-${scenario}`,
		vision: true as const,
	}
}
