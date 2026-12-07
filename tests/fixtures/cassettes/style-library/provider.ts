import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { prepareVisionImage } from '../../../../packages/creator/src/style-library/analysis/vision'
import { kernelRequest, kernelSse } from '../../kernel-sse'
import { connection } from './fixture'
import { referencePng, sampleWebp } from './images'

/**
 * Style-library cassette author provider. All responses are synthesized
 * in-process: classify-v2 verdicts, two-field describe (with banned-word and
 * effect-word retries), conversion reviews (pass / retry-pass / fail-drop),
 * fill-up character designs, trial prompt compose, and synthetic sharp images.
 *
 * Regenerate from repository root:
 *   pnpm exec tsx tests/fixtures/cassettes/style-library/author.ts
 */

type Classification = {
	assetType: 'sprite' | 'scene' | 'cg'
	colorMode: 'color' | 'mono'
	cleanSprite: boolean
	hasPerson: boolean
	gender?: 'male' | 'female'
	age?: 'child' | 'teen' | 'adult' | 'elder'
	characters: {
		locator: string
		gender: 'male' | 'female'
		age: 'child' | 'teen' | 'adult' | 'elder'
	}[]
	reason: string
}

const classifications: Record<string, Classification> = {
	heroine: {
		assetType: 'sprite',
		colorMode: 'color',
		cleanSprite: true,
		hasPerson: true,
		gender: 'female',
		age: 'teen',
		characters: [],
		reason: '制服少女全身干净立绘，背景透明。',
	},
	hero: {
		assetType: 'sprite',
		colorMode: 'color',
		cleanSprite: true,
		hasPerson: true,
		gender: 'male',
		age: 'teen',
		characters: [],
		reason: '制服少年全身干净立绘，背景透明。',
	},
	rival: {
		assetType: 'sprite',
		colorMode: 'color',
		cleanSprite: false,
		hasPerson: true,
		gender: 'female',
		age: 'adult',
		characters: [
			{
				locator: 'the character',
				gender: 'female',
				age: 'adult',
			},
		],
		reason: '坐姿成年女性插画，带椅子需立绘化。',
	},
	ink: {
		assetType: 'sprite',
		colorMode: 'mono',
		cleanSprite: false,
		hasPerson: true,
		gender: 'female',
		age: 'teen',
		characters: [
			{
				locator: 'the character',
				gender: 'female',
				age: 'teen',
			},
		],
		reason: '黑白线稿立绘，只有灰阶。',
	},
	classroom: {
		assetType: 'scene',
		colorMode: 'color',
		cleanSprite: false,
		hasPerson: false,
		characters: [],
		reason: '白昼教室背景，无人。',
	},
	park: {
		assetType: 'scene',
		colorMode: 'color',
		cleanSprite: false,
		hasPerson: false,
		characters: [],
		reason: '傍晚公园背景，无人。',
	},
	festival: {
		assetType: 'cg',
		colorMode: 'color',
		cleanSprite: false,
		hasPerson: true,
		gender: 'female',
		age: 'teen',
		characters: [
			{
				locator: 'the girl in the foreground wearing a yukata',
				gender: 'female',
				age: 'teen',
			},
			{
				locator: 'the girl on the right holding a lantern',
				gender: 'female',
				age: 'adult',
			},
		],
		reason: '祭典夜晚的两名少女插画。',
	},
	rooftop: {
		assetType: 'cg',
		colorMode: 'color',
		cleanSprite: false,
		hasPerson: true,
		gender: 'male',
		age: 'teen',
		characters: [
			{
				locator: 'the character',
				gender: 'male',
				age: 'teen',
			},
		],
		reason: '天台独处的少年插画。',
	},
}

export const scriptedDescription = {
	painting:
		'线稿为纯黑细线，外轮廓略粗于内部细节，笔触干净无抖动。赛璐璐平涂为主，色块边界硬，颜色饱和度高，暗部压到明度三成左右。阴影采用一层偏紫的硬边阴影，肤色偏暖粉橙。眼睛高光多层且上眼线粗黑，发束分组明确且发梢锐利。',
	avoid: ['不要厚涂笔触', '不要写实鼻翼', '不要水彩纸纹', '不要灰暗发色'],
}

function bannedDescription() {
	return {
		...scriptedDescription,
		painting: '线稿为纯黑细线，整体柔和明亮，赛璐璐平涂且肤色偏暖粉橙。',
	}
}

function effectDescription() {
	return {
		...scriptedDescription,
		painting: '线稿为纯黑细线，赛璐璐平涂且暗部深，画面散布白色光点和微尘。',
	}
}

function sha256(bytes: Buffer): string {
	return createHash('sha256').update(bytes).digest('hex')
}

async function keyOfBytes(bytes: Buffer): Promise<string | undefined> {
	for (const key of Object.keys(classifications)) {
		const raw = await referencePng(key, { mono: key === 'ink' })
		if (raw.equals(bytes)) return key
		const flat = await prepareVisionImage(raw, `${key}.png`)
		if (flat.bytes.equals(bytes)) return key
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
				) {
					buffers.push(
						Buffer.from(imageUrl.url.replace(/^data:[^,]*,/, ''), 'base64'),
					)
				}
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

const maleTemplates = [
	{
		name: '周屿',
		hair: '深蓝色短发微乱，额前几缕碎发',
		eyes: '灰绿色眼睛，眉骨偏平',
		build: '身形修长挺拔',
		costume: '白色立领衬衫与深灰针织马甲，黑色长裤',
		colors: { hair: '深蓝色', eyes: '灰绿色', clothing: '白色, 深灰色, 黑色' },
	},
	{
		name: '顾言',
		hair: '银灰色中短发向后偏分',
		eyes: '深琥珀色眼睛，细框眼镜',
		build: '肩宽适中的成年男子体格',
		costume: '藏青色西装外套内搭米白衬衫，暗红领带',
		colors: { hair: '银灰色', eyes: '深琥珀色', clothing: '藏青色, 米白色' },
	},
	{
		name: '陆沉',
		hair: '浅栗色短卷发',
		eyes: '天蓝色圆眼，表情沉静',
		build: '个子偏小但精神的体态',
		costume: '芥末黄连帽卫衣配卡其色背带短裤',
		colors: { hair: '浅栗色', eyes: '天蓝色', clothing: '芥末黄, 卡其色' },
	},
] as const

const femaleTemplates = [
	{
		name: '林晚',
		hair: '乌黑色及腰直发，发尾齐平',
		eyes: '紫罗兰色眼睛，睫毛纤长',
		build: '身姿纤细匀称',
		costume: '浅灰学院风百褶裙与白色水手领上衣，酒红领结',
		colors: {
			hair: '乌黑色',
			eyes: '紫罗兰色',
			clothing: '白色, 浅灰色, 酒红色',
		},
	},
	{
		name: '苏晴',
		hair: '浅亚麻色半扎发，脑后别银色发夹',
		eyes: '翠绿色眼睛，神色温和',
		build: '身高高挑的成年女性体态',
		costume: '米杏色风衣外套配黑色针织内搭与及膝长裙',
		colors: { hair: '浅亚麻色', eyes: '翠绿色', clothing: '米杏色, 黑色' },
	},
	{
		name: '叶芽',
		hair: '橘棕色双丸子头，鬓角垂落短发',
		eyes: '亮橙褐色大眼',
		build: '娇小轻盈的儿童体格',
		costume: '天蓝色灯笼袖连衣裙配白色短袜',
		colors: { hair: '橘棕色', eyes: '橙褐色', clothing: '天蓝色, 白色' },
	},
] as const

function buildFillDesigns(kernelText: string) {
	const matches = [
		...kernelText.matchAll(
			/\d+\.\s*gender=(male|female),\s*age=(child|teen|adult|elder)/g,
		),
	]
	let maleCursor = 0
	let femaleCursor = 0
	return matches.map((match) => {
		const gender = match[1] as 'male' | 'female'
		const age = match[2] as 'child' | 'teen' | 'adult' | 'elder'
		const template =
			gender === 'male'
				? maleTemplates[maleCursor++ % maleTemplates.length]
				: femaleTemplates[femaleCursor++ % femaleTemplates.length]
		return {
			name: template.name,
			gender,
			age,
			hair: template.hair,
			eyes: template.eyes,
			build: template.build,
			costume: template.costume,
			colors: { ...template.colors },
		}
	})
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
	const promptByImageHash = new Map<string, string>()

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
				`out:${prompt.length}:${prompt.slice(0, 48)}:${prompt.slice(-32)}`,
			)
			const prepared = await prepareVisionImage(image, 'candidate.webp')
			promptByImageHash.set(sha256(image), prompt)
			promptByImageHash.set(sha256(prepared.bytes), prompt)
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
			const retry = kernel.text.includes('禁用词')
			if (!retry && body.model === 'offline-style-visual-failing') {
				return kernelSse('submit_style_description', bannedDescription())
			}
			if (!retry && body.model === 'offline-style-visual-failing-effect') {
				return kernelSse('submit_style_description', effectDescription())
			}
			return kernelSse('submit_style_description', scriptedDescription)
		}

		if (kernel.tools.includes('submit_sample_review')) {
			const candidateBytes = imageParts(body)[1]
			const candidatePrompt = candidateBytes
				? promptByImageHash.get(sha256(candidateBytes))
				: undefined
			if (body.model === 'offline-style-visual-review-fail-drop') {
				return kernelSse('submit_sample_review', {
					pass: false,
					issues: ['发饰颜色与原图不符'],
				})
			}
			if (
				body.model === 'offline-style-visual-review-retry-pass' &&
				!candidatePrompt?.includes('Fix these issues')
			) {
				return kernelSse('submit_sample_review', {
					pass: false,
					issues: ['人物仍然坐着，还留着椅子'],
				})
			}
			return kernelSse('submit_sample_review', { pass: true, issues: [] })
		}

		if (kernel.tools.includes('submit_fill_designs')) {
			return kernelSse('submit_fill_designs', {
				characters: buildFillDesigns(kernel.text),
			})
		}

		if (kernel.tools.includes('submit_trial_prompt')) {
			const isPolish = kernel.text.includes('模式：polish')
			const isScene = kernel.text.includes('素材类型：scene')
			const isCg = kernel.text.includes('素材类型：cg')
			const prompt = isPolish
				? isScene
					? '午后安静的木质图书馆阅览室，长桌整洁，阳光透过高窗斜照在书架与地板上。'
					: isCg
						? '两名少女站在傍晚的天台栏杆边交谈，微风吹动发梢与衣角，远处是橙色晚霞。'
						: '一名少女穿着藏青色立领学院制服与白色衬衫，双手自然垂在身侧站在原地，神情平静地望向前方。'
				: isScene
					? '清晨空无一人的日式木造车站月台，铁轨向远方延伸，薄云天空透出柔和晨光。'
					: isCg
						? '一名少年靠在旧校舍走廊窗边低头翻看笔记本，午后阳光从窗格落在他肩上。'
						: '一名黑发扎成低马尾的少年穿着深灰色立领制服，自然站立面向观者，神情沉稳温和。'
			return kernelSse('submit_trial_prompt', { prompt })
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
