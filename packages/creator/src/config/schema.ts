import {
	arr,
	bool,
	int,
	nullable,
	Optional,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { entityId } from '@novelive/format/model'

export const apiKeyMasked = '••••'

const connection = {
	baseUrl: str(),
	model: str(),
}
const textFields = {
	...connection,
	format: oneOf([
		'openai-completions',
		'openai-responses',
		'anthropic-messages',
	]),
	compat: oneOf([
		'auto',
		'openai',
		'deepseek',
		'qwen',
		'zhipu',
		'openrouter',
		'anthropic-compat',
	]),
	contextWindow: nullable(
		int({ minimum: 4096, maximum: Number.MAX_SAFE_INTEGER }),
	),
	maxOutputTokens: opt(
		nullable(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	),
}
export const textCatalogSchema = obj({
	model: textFields.model,
	format: textFields.format,
	compat: textFields.compat,
})
const imageFields = {
	...connection,
	concurrency: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
	retries: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	quality: oneOf(['high', 'medium', 'low']),
	nativeMaxEdge: oneOf([1536, 2048, 2560, 2816, 3840]),
	// Wire-protocol family the image endpoint speaks — an explicit operator or
	// preset declaration, never inferred from the hostname or model name. It
	// selects the size/reference capability table in models/image/size.ts.
	family: opt(oneOf(['openai', 'seedream'])),
	postProcess: oneOf(['off', 'single', 'double']),
	upscaleTier: oneOf(['anime', 'fast', 'detail']),
}
const appFields = {
	theme: oneOf(['light', 'dark', 'system']),
	language: oneOf(['zh-CN', 'zh-TW', 'en', 'ja']),
	projectDir: str(),
}

const textSlots = ['fast', 'main', 'writing', 'visual'] as const
export const roleModelDefaults = {
	organizer: 'fast',
	director: 'main',
	writer: 'writing',
	'reviewer-script': 'main',
	artist: 'main',
	'painter-portrait': 'main',
	'painter-scene': 'main',
	'painter-variant': 'fast',
	'reviewer-visual': 'visual',
	'illustration-screening': 'visual',
} as const satisfies Record<string, (typeof textSlots)[number]>
export type ProductionRole = keyof typeof roleModelDefaults

export const modelRefSchema = obj({
	providerId: str({ minLength: 1 }),
	modelId: str({ minLength: 1 }),
})

export const roleModelBindingSchema = union([oneOf(textSlots), modelRefSchema])
export type RoleModelBinding = Static<typeof roleModelBindingSchema>

const roleModels = obj({
	organizer: opt(roleModelBindingSchema),
	director: opt(roleModelBindingSchema),
	writer: opt(roleModelBindingSchema),
	'reviewer-script': opt(roleModelBindingSchema),
	artist: opt(roleModelBindingSchema),
	'painter-portrait': opt(roleModelBindingSchema),
	'painter-scene': opt(roleModelBindingSchema),
	'painter-variant': opt(roleModelBindingSchema),
	'reviewer-visual': opt(roleModelBindingSchema),
	'illustration-screening': opt(roleModelBindingSchema),
})
const writerReplacement = obj({
	name: opt(str()),
	find: str({ minLength: 1 }),
	flags: opt(str()),
	replace: str(),
	enabled: opt(bool()),
})
const writerPreset = obj({
	id: entityId,
	name: str({ minLength: 1 }),
	style: str(),
	constraints: str(),
	replacements: arr(writerReplacement),
})
const writerSettings = obj({
	defaultPresetId: entityId,
	presets: arr(writerPreset, { minItems: 1 }),
})
const productionFields = {
	roleModels,
	writer: writerSettings,
	textConcurrency: opt(int({ minimum: 1, maximum: 64 })),
}
const productionSettings = obj(productionFields)

export type WriterReplacement = Static<typeof writerReplacement>
export type WriterPreset = Static<typeof writerPreset>
export type WriterSettings = Static<typeof writerSettings>
export type ProductionSettings = Static<typeof productionSettings>

function modelFields<K extends Record<string, Schema>>(key: K) {
	const fast = { ...textFields, ...key }
	const inherited = { ...fast, inheritFast: bool() }
	return { fast, inherited, image: { ...imageFields, ...key } }
}

function configFields<K extends Record<string, Schema>>(key: K) {
	const { fast, inherited, image } = modelFields(key)
	return {
		...appFields,
		models: obj({
			fast: obj(fast),
			main: obj(inherited),
			writing: obj(inherited),
			visual: obj(inherited),
			image: obj(image),
		}),
	}
}
export const providerModelSchema = obj({
	id: str({ minLength: 1 }),
	name: str({ minLength: 1 }),
	label: opt(str()),
	kind: oneOf(['text', 'image']),
	vision: opt(bool()),
	contextWindow: opt(
		nullable(int({ minimum: 4096, maximum: Number.MAX_SAFE_INTEGER })),
	),
	maxOutputTokens: opt(
		nullable(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	),
	quality: opt(imageFields.quality),
	nativeMaxEdge: opt(imageFields.nativeMaxEdge),
	// Image models may pin the wire-protocol family explicitly; text models
	// never carry it. Same declaration semantics as the legacy image slot's
	// family field (see imageFields).
	family: imageFields.family,
})

function providerFields<K extends Record<string, Schema>>(key: K) {
	return {
		id: str({ minLength: 1 }),
		name: str({ minLength: 1 }),
		format: textFields.format,
		compat: textFields.compat,
		baseUrl: str(),
		...key,
		models: arr(providerModelSchema),
	}
}

export const modelAssignmentsSchema = obj({
	fast: opt(nullable(modelRefSchema)),
	main: opt(nullable(modelRefSchema)),
	writing: opt(nullable(modelRefSchema)),
	visual: opt(nullable(modelRefSchema)),
	image: opt(nullable(modelRefSchema)),
})

const privateFields = { apiKey: str() }
export const privateConfigSchema = obj({
	...configFields(privateFields),
	providers: opt(arr(obj(providerFields(privateFields)))),
	assignments: opt(modelAssignmentsSchema),
	production: opt(productionSettings),
})
// 配置文件读取失败的机器原因：UI 按枚举本地化，绝不直接展示后端句子。
export const configErrorReasons = [
	'unreadable',
	'invalid_json',
	'invalid_fields',
	'decrypt_failed',
] as const
export type ConfigErrorReason = (typeof configErrorReasons)[number]
const configErrorSchema = obj({
	configError: obj({ path: str(), reason: oneOf(configErrorReasons) }),
})

function optionalFields<T extends Record<string, Schema | Optional>>(
	fields: T,
) {
	return Object.fromEntries(
		Object.entries(fields).map(([key, schema]) => [
			key,
			schema instanceof Optional ? schema : opt(schema),
		]),
	) as {
		[K in keyof T]: T[K] extends Schema ? Optional<T[K]> : T[K]
	}
}

const fields = modelFields(privateFields)
const inheritedPatch = obj(optionalFields(fields.inherited))
export const configUpdateSchema = obj({
	...optionalFields(appFields),
	providers: opt(arr(obj(providerFields(privateFields)))),
	assignments: opt(modelAssignmentsSchema),
	production: opt(obj(optionalFields(productionFields))),
	models: opt(
		obj({
			fast: opt(obj(optionalFields(fields.fast))),
			main: opt(inheritedPatch),
			writing: opt(inheritedPatch),
			visual: opt(inheritedPatch),
			image: opt(obj(optionalFields(fields.image))),
		}),
	),
})

export { configErrorSchema }
export const secretStorageSchema = obj({ protected: bool() })
export const maskedConfigSchema = obj({
	...configFields({ apiKeyMasked: oneOf(['', apiKeyMasked]) }),
	providers: arr(
		obj(
			providerFields({
				apiKeyMasked: oneOf(['', apiKeyMasked]),
				// 已保存 Key 的字符数：界面据此画出等长的圆点，不暴露内容
				apiKeyLength: int({ minimum: 0 }),
			}),
		),
	),
	assignments: modelAssignmentsSchema,
	production: productionSettings,
	// 钥匙串状态：false 表示系统钥匙串不可用、API Key 仅被混淆保存；
	// 设置页据此提示，不暴露内部后端枚举。
	secretStorage: secretStorageSchema,
})
export type ProviderModel = Static<typeof providerModelSchema>
export type ModelRef = Static<typeof modelRefSchema>
export type ModelAssignments = Static<typeof modelAssignmentsSchema>
export type ModelProvider = NonNullable<Config['providers']>[number]
export type MaskedModelProvider = MaskedConfig['providers'][number]
export type ConfigUpdate = Static<typeof configUpdateSchema>
export type MaskedConfig = Static<typeof maskedConfigSchema>
export type ConfigError = Static<typeof configErrorSchema>
export type Config = Static<typeof privateConfigSchema>
export type TextSlot = Exclude<keyof Config['models'], 'image'>
export type ModelSlot = keyof Config['models']
