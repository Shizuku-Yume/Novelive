import { join } from 'node:path'
import sharp from 'sharp'
import { expect, test } from 'vitest'
import {
	buildTextModel,
	createTextStream,
} from '../../packages/creator/src/models/text'
import {
	compileImagePrompt,
	type Drawing,
} from '../../packages/creator/src/pipeline/art/prompt'
import { auditImage } from '../../packages/creator/src/pipeline/art/review'
import { Project } from '../../packages/creator/src/project'
import { createReplayFetch } from '../../packages/creator/src/replay'
import { tempdir } from '../fixtures/tempdir'

// ---------------------------------------------------------------------------
// W5 replay: two real provider recordings of the per-item style audit,
// replayed under strict replay (no network).
//
// Run A audits the round-1 no-reference default-style baseline sprite of
// 爱蜜莉雅 against the four female yuzusoft style references: the real model
// failed `style` with `skin` and `shadowDepth` named in `feedback`. Run B
// audits the round-9 production sprite of 林夏 drawn with those same
// references: the real model passed every item. The recorded provider
// responses live in tests/fixtures/cassettes/art-review-style-items/; the raw
// audits and prompts live in the main checkout's evidence directory.
//
// Replay mechanism (see the cassette README): the cassette response bodies
// are the real provider verdicts, but the recorded request keys have been
// rebased onto the placeholder-image requests this test produces, because the
// real image bytes (proprietary yuzusoft references, generated sprites) can
// never enter the repository. The test regenerates the placeholder candidate
// and references bit-for-bit with the pinned sharp, drives the real
// `auditImage` pipeline path — same kernel, prompt, schema and message wire
// format as production — and the request it emits hashes to exactly the
// rebased key. Matching is unchanged: the strict replay key still covers the
// full canonical request body, image bytes included.
// ---------------------------------------------------------------------------

const directory = 'tests/fixtures/cassettes/art-review-style-items'

const connection = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'offline-placeholder',
	contextWindow: 1_000_000,
	format: 'openai-completions',
	compat: 'auto',
	model: 'gemini-4-neon',
	vision: true,
} as const

// The round-7/9 style text the audited painter rounds carried, copied
// verbatim from preset-r9/run.ts.
const style =
	'柚子社（ゆずソフト）美少女游戏立绘画风。线条细而清晰，颜色是很深的暖棕色，外轮廓略粗，衣服内部的线条少。上色干净、颜色饱满：每块颜色是纯净的底色加柔和的喷枪渐变，阴影边缘柔和但颜色明确，暗部画得够深；深色的衣服和头发就是深色，黑色接近黑，藏青就是浓的藏青。皮肤是健康温暖的淡桃色，阴影是清楚的粉橙色，脸颊有红晕。眼睛大，虹膜从上到下有鲜明的颜色渐变，瞳孔下方有亮的反光，上睫毛是一条粗的深色线。头发分成许多细长、发梢尖细的发束，前发自然垂到眼睛上；头发高光是柔和的带状渐变。衣服褶皱少而简洁。整体明快、清爽、对比清楚，没有灰雾感、没有褪色感、没有整体发白或蒙一层白纱。'

type Person = {
	key: string
	name: string
	costume: string
	anchors: readonly string[]
	colors: { hair: string; eyes: string; clothing: string }
	slots: { subject: string; pose: string; lighting: string; mood: string }
}

// Round-1 baseline sheet (爱蜜莉雅), verbatim from preset-r1/run.ts.
const emilia: Person = {
	key: 'emilia',
	name: '爱蜜莉雅',
	costume: '以白色为基调、造型简单的服装，外披绣着老鹰纹样的白色长袍',
	anchors: ['及腰银色长发做出编发造型', '蓝紫色双瞳，五官兼具艳丽与稚幼'],
	colors: { hair: '银色', eyes: '蓝紫色', clothing: '以白色为基调' },
	slots: {
		subject: '爱蜜莉雅穿着以白色为基调的简单服装，外披绣着老鹰纹样的白色长袍。',
		pose: '放松站立，双手轻轻交叠在身前，身体略微侧向画面左侧，脸朝向观者，眉眼柔和，嘴角微微上扬。',
		lighting: '白天柔和的自然光从左前方照来。',
		mood: '安静、温和。',
	},
}

// Round-9 production sheet (林夏), verbatim from preset-r9/run.ts.
const linxia: Person = {
	key: 'linxia',
	name: '林夏',
	costume: '白色短袖运动 T 恤，藏青色运动短裤，手腕上戴着橙色护腕',
	anchors: [
		'黑色长发扎成高马尾，额前有几缕碎发',
		'天蓝色眼睛，眉毛浓而上扬，身材修长结实',
	],
	colors: {
		hair: '黑色',
		eyes: '天蓝色',
		clothing: '白色 T 恤、藏青短裤、橙色护腕',
	},
	slots: {
		subject: '林夏穿着白色短袖运动 T 恤和藏青色运动短裤，手腕上戴着橙色护腕。',
		pose: '站得笔直，一只手叉腰，另一只手在脸旁比出 V 字，眼睛睁大看向观者，咧嘴笑露出牙齿。',
		lighting: '白天柔和的自然光从左前方照来。',
		mood: '活泼、元气满满。',
	},
}

function drawingFor(person: Person): Drawing {
	return {
		kind: 'character',
		description: `${person.name}：${person.costume}`,
		style,
		references: [0, 1, 2, 3].map((index) => ({
			role: 'style',
			path: `ref-${index + 1}.png`,
			label: `style reference ${index + 1}`,
		})),
		characters: [
			{
				id: person.key,
				name: person.name,
				appearance: {
					description: '',
					anchorFeatures: [...person.anchors],
					keyColors: { ...person.colors },
				},
			} as Drawing['characters'][number],
		],
		keep: [],
	}
}

// Placeholder images, regenerated bit-for-bit at replay time with the pinned
// sharp: a flat-colour alpha-capable candidate and four flat-colour opaque
// references. Their bytes are what the rebased cassette keys cover — the
// real art never enters the repository.
async function placeholderCandidate() {
	return sharp({
		create: {
			width: 64,
			height: 96,
			channels: 4,
			background: { r: 32, g: 64, b: 128, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
}

async function placeholderRef(index: number) {
	const colors = ['#7a4a3a', '#3a5a7a', '#6a3a5a', '#4a6a4a']
	return sharp({
		create: { width: 48, height: 128, channels: 3, background: colors[index] },
	})
		.png()
		.toBuffer()
}

// Audit image preprocessing, copied from pipeline/art/paint.ts
// (`boundAuditImage` / `auditPreview`) so the bytes hashed into the request
// key are exactly what the same code produces in production.
async function boundAuditImage(png: Buffer) {
	const image = sharp(png)
	const metadata = await image.metadata()
	let { width, height } = metadata
	const edge = 1536
	if (width > edge || height > edge) {
		const { data, info } = await image
			.resize({ width: edge, height: edge, fit: 'inside' })
			.png()
			.toBuffer({ resolveWithObject: true })
		png = data
		width = info.width
		height = info.height
	}
	return { png, width, height, hasAlpha: metadata.hasAlpha }
}

async function auditPreview(image: Buffer) {
	const { png, width, height, hasAlpha } = await boundAuditImage(image)
	if (!hasAlpha)
		return { png, transparencyHint: undefined as string | undefined }
	const tile = Math.max(1, Math.round(Math.min(width, height) / 24))
	const checkerboard = Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><pattern id="checker" width="${tile * 2}" height="${tile * 2}" patternUnits="userSpaceOnUse"><rect width="${tile * 2}" height="${tile * 2}" fill="#ddd"/><path d="M0 0h${tile}v${tile}H0z M${tile} ${tile}h${tile}v${tile}h-${tile}z" fill="#aaa"/></pattern></defs><rect width="100%" height="100%" fill="url(#checker)"/></svg>`,
	)
	return {
		png: await sharp(checkerboard)
			.composite([{ input: png }])
			.removeAlpha()
			.png()
			.toBuffer(),
		transparencyHint:
			'The gray checkerboard in Image 1 shows transparency; it is not part of the artwork.' as
				| string
				| undefined,
	}
}

async function auditWithPlaceholders(
	visualCtx: Parameters<typeof auditImage>[0],
	label: string,
	person: Person,
	workId: string,
) {
	const drawing = drawingFor(person)
	const refs = await Promise.all(
		[0, 1, 2, 3].map(
			async (index) => (await boundAuditImage(await placeholderRef(index))).png,
		),
	)
	const preview = await auditPreview(await placeholderCandidate())
	// paint.ts compiles the audit prompt with firstReference = 2 so Image 1
	// stays the candidate; for a character sprite the compiler-owned framing
	// replaces the camera slot exactly as in production.
	const auditDrawingPrompt = compileImagePrompt(
		drawing,
		{ ...person.slots, camera: 'fixed' },
		undefined,
		2,
	)
	return auditImage(
		visualCtx,
		[{ png: preview.png }, ...refs.map((png) => ({ png }))],
		{
			kind: 'character sprite',
			imagePrompt: auditDrawingPrompt,
			brief: `${person.name}：${person.costume}`,
			...(preview.transparencyHint
				? { transparencyHint: preview.transparencyHint }
				: {}),
		},
		`audit:${label}:0:0`,
		workId,
		`${label}/base/neutral`,
	)
}

async function visualContext(project: Project) {
	const stream = createTextStream({
		fetch: createReplayFetch({
			mode: 'strict',
			directory,
			fetch: async () => {
				throw new Error('strict replay must not hit the network')
			},
		}),
	})
	return {
		model: buildTextModel(connection),
		stream: ((current: unknown, context: unknown, streamOptions: unknown) =>
			stream(current as never, context as never, {
				...(streamOptions as object),
				apiKey: connection.apiKey,
			})) as never,
		apiKey: connection.apiKey,
		db: project.database,
	} satisfies Parameters<typeof auditImage>[0]
}

const workId = 'vd02-style-items-recording'

test('run A: round-1 no-reference baseline fails the style check with named items', async () => {
	const dir = await tempdir('vd02-style-items-a-')
	using project = await Project.create(join(dir, 'work'), {
		formatVersion: 1,
		seriesId: 'vd02-art-review',
		title: 'Style item audit replay',
		volumeIds: ['v1'],
	})
	const ctx = await visualContext(project)
	const audit = await auditWithPlaceholders(
		ctx,
		'baseline-emilia',
		emilia,
		workId,
	)

	// The real recording: style 0.38, skin and shadowDepth failing, feedback
	// naming both items.
	expect(audit.failedChecks).toContain('style')
	const failing = Object.entries(audit.styleItems).filter(
		([, item]) => !item.pass,
	)
	expect(failing.length).toBeGreaterThanOrEqual(1)
	for (const [, item] of failing) expect(item.reason.length).toBeGreaterThan(0)
	// `feedback` names every failing item so the painter knows exactly what
	// deviated.
	expect(failing.every(([name]) => audit.feedback.includes(name))).toBe(true)
})

test('run B: round-9 production sprite passes every style item', async () => {
	const dir = await tempdir('vd02-style-items-b-')
	using project = await Project.create(join(dir, 'work'), {
		formatVersion: 1,
		seriesId: 'vd02-art-review',
		title: 'Style item audit replay',
		volumeIds: ['v1'],
	})
	const ctx = await visualContext(project)
	const audit = await auditWithPlaceholders(
		ctx,
		'prod-linxia-1',
		linxia,
		workId,
	)

	expect(audit.failedChecks).toEqual([])
	for (const item of Object.values(audit.styleItems))
		expect(item.pass).toBe(true)
	expect(Object.keys(audit.styleItems).sort()).toEqual([
		'fragmentTexture',
		'lineWeight',
		'shadowDepth',
		'skin',
	])
})
