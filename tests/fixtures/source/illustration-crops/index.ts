import { readFileSync } from 'node:fs'
import sharp from 'sharp'
import type { IllustrationCropInput } from '../../../../packages/creator/src/import/wizard/illustration-crops'
import type { TextConnection } from '../../../../packages/creator/src/models/text'

// 合成裁切用例（详见同目录 README）：三张程序绘制的小型 PNG，模型 id
// `offline-illustration-crops` 永不触达真实供应商；cassette.jsonl 的响应体
// 是纯本地 SSE 脚本（not-a-provider-recording），键由录制线束一次性对齐
// 后固定。这些用例只验证裁切管线的代码行为，不证明模型视觉质量。
export const cropFixtureDirectory = 'tests/fixtures/source/illustration-crops'

export const cropConnection: TextConnection = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'offline',
	model: 'offline-illustration-crops',
	format: 'openai-completions',
	compat: 'auto',
	vision: true,
	contextWindow: 128_000,
}

export const cropBible = 'Ada is a red-haired student. Bob is a tall swordsman.'
export const cropRosterText =
	'- ada: Ada (red hair, blue uniform)\n- bob: Bob (tall swordsman)'
export const cropCharacterIds = ['ada', 'bob'] as const

/** The three scripted crop verdicts, keyed by fixture illustration id —
 * the exact payloads the cassette rows answer with, in the model-facing
 * wire contract: boxes on the normalized 0–1000 grid as
 * `{ymin, xmin, ymax, xmax}` (solo.png is 400x600, duo.png 640x480,
 * plain.png 320x320). Tests asserting on the crop pass read these instead
 * of duplicating box literals. */
export const cropFixtureVerdicts = {
	solo: {
		colorMode: 'color',
		characters: [
			{
				characterId: 'ada',
				// pixels (100, 60, 220x500) of the 400x600 solo image.
				body: { ymin: 100, xmin: 250, ymax: 933, xmax: 800 },
				// pixels (130, 70, 140x140).
				face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
				confidence: 0.9,
			},
		],
	},
	duo: {
		colorMode: 'mono',
		characters: [
			{
				characterId: 'ada',
				// pixels (30, 40, 170x420) of the 640x480 duo image.
				body: { ymin: 83, xmin: 47, ymax: 958, xmax: 313 },
				// pixels (50, 50, 120x110).
				face: { ymin: 104, xmin: 78, ymax: 333, xmax: 266 },
				confidence: 0.6,
			},
			{
				characterId: 'bob',
				// pixels (390, 40, 170x420).
				body: { ymin: 83, xmin: 609, ymax: 958, xmax: 875 },
				// pixels (410, 50, 120x110).
				face: { ymin: 104, xmin: 641, ymax: 333, xmax: 828 },
				confidence: 0.95,
			},
		],
	},
	plain: { colorMode: 'color', characters: [] },
} as const

export async function cropFixtureImages(): Promise<IllustrationCropInput[]> {
	const images: IllustrationCropInput[] = []
	for (const id of ['solo', 'duo', 'plain'] as const) {
		const png = readFileSync(`${cropFixtureDirectory}/${id}.png`)
		const metadata = await sharp(png).metadata()
		images.push({
			id,
			cachePath: `source/imports/illustrations/${id}.png`,
			png,
			width: metadata.width ?? 0,
			height: metadata.height ?? 0,
		})
	}
	return images
}
