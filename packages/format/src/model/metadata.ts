import {
	arr,
	bool,
	int,
	lit,
	map,
	num,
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
		autoFinalize: bool(),
		confirmFirstChapter: bool(),
		customMarks: customMarksSchema,
		outputResolution: oneOf(['2K', '4K']),
		// 作品主色：文档契约是「任意十六进制颜色」，且被当作
		// 原生 CSS 颜色消费（设置抽屉的色板、播放器皮肤）。持久层按
		// #RGB/#RRGGBB/#RRGGBBAA 校验，挡住 "red"、"url(javascript:…)"
		// 这类静默破坏换肤的脏值——Agent 通道与直调模块都过这份 schema。
		accent: opt(
			str({ pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$' }),
		),
		// 主色来源：'main-visual' 由主视觉自动取色写入，'manual' 为创作者手动设置；
		// 缺省表示尚未设置主色（或引入来源标记前的旧工程手动设定）。
		accentSource: opt(oneOf(['main-visual', 'manual'])),
	},
	open,
)
export const musicTrack = obj({
	id: str({ pattern: `^(?!none$)${idToken}$` }),
	title: str({
		minLength: 1,
		maxLength: 120,
		pattern: '^\\S(?:[^\\r\\n]*\\S)?$',
	}),
	mood: str({ maxLength: 120, pattern: '^(?:\\S(?:[^\\r\\n]*\\S)?)?$' }),
	contentId: str({ pattern: '^[0-9a-f]{64}$' }),
	extension: oneOf(['wav', 'mp3', 'ogg']),
	bytes: int({ minimum: 1, maximum: 32 * 1024 * 1024 }),
})
export type MusicTrack = Static<typeof musicTrack>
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
		music: opt(arr(musicTrack)),
		styleReference: opt(
			obj({
				styleId: str(),
				name: str(),
				version: int({ minimum: 1 }),
				description: str(),
				negativePrompts: arr(str()),
				samples: arr(
					obj({
						referenceId: str(),
						assetType: oneOf(['sprite', 'scene', 'cg']),
						contentRef: obj({ contentId: str(), path: str() }),
					}),
				),
			}),
		),
		sourceWorkId: opt(workId),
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
		sourceChapterId: opt(entityId),
		sourcePublicationId: opt(str()),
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
					/** 从角色设定带来的身高比例；没有时按原尺寸显示。 */
					stature: opt(num()),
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
		autoFinalize: false,
		confirmFirstChapter: true,
		customMarks: {},
		outputResolution: '2K',
	}
}

/**
 * 旧工程设置迁移（visual-direction 任务 06，decisions 2026-12-06
 * 「视觉设定工作台的定稿取代确认点 1，确认点 2 改为开关」）。
 *
 * 旧字段 `confirmWithReferences`（「已有参考图时停在确认点 1」，默认开）
 * 已随确认点 1 的废止删除；schema 是 open object，字段永不出现在类型里，
 * 但旧 work.json 的字节里还有它。映射规则（确定性的，逐字段）：
 *
 * - 旧 `confirmWithReferences: false`（不停在确认点 1，直接继续）→
 *   `autoFinalize: true`：准备阶段候选完成后自动定稿，与「不停」同义；
 * - 旧 `confirmWithReferences: true`（默认，停下等创作者）→
 *   `autoFinalize: false`：每张卡草稿，等创作者在工作台定稿；
 * - `confirmFirstChapter` 无对应旧字段：旧行为恒为「第一章做完后停下」，
 *   一律迁移为 `true`（新默认值），行为不变；
 * - 旧字段本身从结果中删除，不写回磁盘——下次保存设置时文件自然干净。
 *
 * 输入是 schema 校验通过后的值（open object 保留未知键），输出是完整的
 * 当前 `WorkSettings`。已是新形状的输入原样通过（幂等）。
 */
export function migrateWorkSettings(input: WorkSettings): WorkSettings {
	const legacy = input as unknown as Record<string, unknown>
	const output: Record<string, unknown> = { ...legacy }
	if ('confirmWithReferences' in output) {
		const stoppedAtConfirm = output.confirmWithReferences !== false
		delete output.confirmWithReferences
		// 只在新字段缺席时映射；两者同现（半迁移状态）以新字段为准。
		if (!('autoFinalize' in output)) output.autoFinalize = !stoppedAtConfirm
	}
	if (!('autoFinalize' in output)) output.autoFinalize = false
	if (!('confirmFirstChapter' in output)) output.confirmFirstChapter = true
	return output as unknown as WorkSettings
}
