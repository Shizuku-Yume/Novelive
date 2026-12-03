import {
	arr,
	bool,
	int,
	lit,
	map,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'

export const formatVersion = 1
export const version = { formatVersion: lit(formatVersion) }
export const open = { open: true } as const
export const idToken = '[a-z0-9][a-z0-9_-]*'
export const idPattern = `^${idToken}$`
export const assetPathId = `${idToken}(?:/${idToken}){1,2}`
export const cgId = `cg-${idToken}`
export const assetId = str({ pattern: `^(?:${cgId}|${assetPathId})$` })
export const entityId = str({ pattern: idPattern })
export const paragraphIdPattern = '^p(?!0+$)[0-9]{4,}$'
export const paragraphId = str({ pattern: paragraphIdPattern })
export const sceneId = str({ pattern: '^[0-9a-f]{8}$' })
export const lineId = str({ pattern: '^[0-9a-f]{4}$' })
export const workId = str({
	pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$',
})
const heading = { title: str({ minLength: 1 }) }

export const seriesSchema = obj(
	{
		...version,
		seriesId: entityId,
		...heading,
		volumeIds: arr(entityId, { uniqueItems: true }),
	},
	open,
)
export const volumeSchema = obj(
	{
		...version,
		volumeId: entityId,
		...heading,
		workIds: arr(workId, { uniqueItems: true }),
	},
	open,
)
export const customMarksSchema = map(obj({ css: str(), perChar: bool() }, open))
export const workSettingsSchema = obj(
	{
		adaptation: oneOf(['faithful', 'balanced', 'condensed']),
		stagingDensity: oneOf(['loose', 'standard', 'aggressive']),
		requirements: str(),
		rules: arr(str()),
		chapterRules: map(arr(str())),
		writerPresetId: opt(entityId),
		fidelityReview: bool(),
		styleReview: bool(),
		confirmWithReferences: bool(),
		customMarks: customMarksSchema,
		outputResolution: oneOf(['2K', '4K']),
		// 作品主色：文档契约是「任意十六进制颜色」（docs/ux.md），且被当作
		// 原生 CSS 颜色消费（设置抽屉的色板、播放器皮肤）。持久层按
		// #RGB/#RRGGBB/#RRGGBBAA 校验，挡住 "red"、"url(javascript:…)"
		// 这类静默破坏换肤的脏值——Agent 通道与直调模块都过这份 schema。
		accent: opt(
			str({ pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$' }),
		),
	},
	open,
)
export const workSchema = obj(
	{
		...version,
		workId,
		...heading,
		chapterIds: arr(entityId, { uniqueItems: true }),
		version: int({ minimum: 0 }),
		derivedFrom: opt(obj({ workId, version: int({ minimum: 0 }) }, open)),
		minReaderVersion: int({ minimum: 1 }),
		appVersion: str({ minLength: 1 }),
		language: str({ minLength: 1 }),
		settings: workSettingsSchema,
	},
	open,
)
export const chapterSchema = obj(
	{
		...version,
		chapterId: entityId,
		...heading,
		sceneIds: arr(sceneId, { uniqueItems: true }),
		published: opt(bool()),
		paragraphIds: arr(paragraphId, { uniqueItems: true }),
		cg: arr(obj({ id: entityId, description: str() }, open)),
	},
	open,
)
export const assetRegistrySchema = obj(
	{
		...version,
		entries: arr(
			obj(
				{
					id: assetId,
					type: oneOf(['character', 'location', 'cg', 'expression', 'variant']),
					path: str({ minLength: 1 }),
					status: oneOf(['drawn', 'pending', 'placeholder', 'needs_attention']),
					mattingUnavailableIssue: opt(str({ minLength: 1 })),
					// Character ids (`ada` or `ada/uniform`) and the location id a CG
					// depicts, recorded at registration so staleness propagation can
					// invalidate it; absent on entries registered before the record
					// existed, which never go stale.
					depicts: opt(
						obj({ characters: arr(str()), location: opt(str()) }, open),
					),
					aliases: arr(str()),
				},
				open,
			),
		),
	},
	open,
)

export type Series = Static<typeof seriesSchema>
export type Volume = Static<typeof volumeSchema>
export type Work = Static<typeof workSchema>
export type WorkSettings = Static<typeof workSettingsSchema>
export type Chapter = Static<typeof chapterSchema>
export type AssetRegistry = Static<typeof assetRegistrySchema>

export function defaultWorkSettings(): WorkSettings {
	return {
		adaptation: 'balanced',
		stagingDensity: 'standard',
		requirements: '',
		rules: [],
		chapterRules: {},
		fidelityReview: true,
		styleReview: false,
		confirmWithReferences: true,
		customMarks: {},
		outputResolution: '2K',
	}
}
