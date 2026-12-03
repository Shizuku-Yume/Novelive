import { expect, test } from 'vitest'
import { hasWorkingTextModel } from '../../packages/ui/src/pages/welcome/WelcomePage'

// WLC-1：「完成，新建工程」之前的文本模型检查。image 槽位是出图模型——
// 旧版迁移会自动填上它（providers.ts 的 legacy 迁移），只配过出图的人
// 不能算「有可用文本模型」，否则制作在第一个文本任务上才失败。
function configWith(assignments: Record<string, unknown>) {
	return {
		models: {},
		assignments,
	} as never
}

test('WLC-1: an image-only assignment is not a working text model', () => {
	// 只有 image 槽位（出图模型）——检查必须失败。
	expect(
		hasWorkingTextModel(
			configWith({
				image: { providerId: 'p', modelId: 'm' },
			}),
		),
	).toBe(false)
	// 文本槽位（fast/main/writing/visual）任一即通过。
	for (const slot of ['fast', 'main', 'writing', 'visual']) {
		expect(
			hasWorkingTextModel(
				configWith({
					[slot]: { providerId: 'p', modelId: 'm' },
				}),
			),
			slot,
		).toBe(true)
	}
	// image 加文本槽位：通过的依据是文本槽位，不是 image。
	expect(
		hasWorkingTextModel(
			configWith({
				image: { providerId: 'p', modelId: 'm' },
				writing: { providerId: 'p', modelId: 'm' },
			}),
		),
	).toBe(true)
	// 空 assignments / 缺 providerId 或 modelId 都不算。
	expect(hasWorkingTextModel(configWith({}))).toBe(false)
	expect(hasWorkingTextModel(configWith({ main: { providerId: 'p' } }))).toBe(
		false,
	)
	// 没有 config（读取失败）同样不通过。
	expect(hasWorkingTextModel(undefined)).toBe(false)
})

test('WLC-1: legacy models slots still count when filled with model and key', () => {
	// 旧版 models 槽位（main/fast/writing/visual）填了模型与密钥是有效 fallback；
	// image 不在 legacy slots 里——旧版检查本来就只看四个文本槽位。
	const legacy = (slots: Record<string, unknown>) =>
		({ models: slots }) as never
	expect(
		hasWorkingTextModel(legacy({ fast: { model: 'm', apiKeyMasked: 'sk-…' } })),
	).toBe(true)
	expect(hasWorkingTextModel(legacy({ main: { model: 'm' } }))).toBe(false)
	expect(hasWorkingTextModel(legacy({}))).toBe(false)
})
