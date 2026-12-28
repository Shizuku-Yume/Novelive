import {
	arr,
	bool,
	int,
	lit,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { importErrorCodes } from './errors'
import { creationDefaultsSchema } from './settings'

const encodings = [
	'utf-8',
	'gb18030',
	'big5',
	'shift_jis',
	'utf-16le',
	'utf-16be',
] as const

// Import failures reach the UI as command output with a machine-readable code;
// `detail` is the raw backend text for the details disclosure only.
export const importFailureSchema = obj({
	status: lit('error'),
	format: str({ minLength: 1 }),
	code: oneOf(importErrorCodes),
	detail: opt(str()),
})

const text = str({ minLength: 1 })
const encoding = oneOf(encodings)
const start = int({ minimum: 0 })
export const pictureRangeSchema = obj({ min: start, max: start })

// 每卷共用定调与首批造型。切换预设只需重组本地估算，不重新读原文。
export const setupPictures = { min: 3, max: 6 }
export function plannedPictureRange(
	full: Static<typeof pictureRangeSchema>,
	steps: readonly { stepId: string; enabled: boolean }[] | undefined,
) {
	const setup =
		steps?.find((s) => s.stepId === 'first_chapter_visual')?.enabled !== false
	const chapters =
		steps?.find((s) => s.stepId === 'chapter_paint')?.enabled !== false
	if (setup && chapters) return full
	if (chapters)
		return {
			min: full.min - setupPictures.min,
			max: full.max - setupPictures.max,
		}
	return setup ? setupPictures : { min: 0, max: 0 }
}

export const workVolumeLinkSchema = obj({
	seriesId: entityId,
	volumeId: entityId,
	workId,
})
export type WorkVolumeLink = Static<typeof workVolumeLinkSchema>

// A join appends a new volume; the target never names an existing volume.
export const importJoinTargetSchema = obj({
	projectDir: text,
	seriesId: entityId,
})
export type ImportJoinTarget = Static<typeof importJoinTargetSchema>

const extractedBook = {
	metadata: obj({ title: opt(text), author: opt(text), language: opt(text) }),
	volumes: arr(
		obj({
			title: text,
			chapters: arr(
				obj({
					title: text,
					paragraphs: arr(text, { minItems: 1 }),
					notes: arr(text),
				}),
				{ minItems: 1 },
			),
		}),
		{ minItems: 1 },
	),
}

const illustrationSchema = obj({
	archivePath: str({
		pattern:
			'^(?:(?!\\.{1,2}(?:/|$))[^/:\\\\\\x00-\\x1f]+/)*(?!\\.{1,2}$)[^/:\\\\\\x00-\\x1f]+$',
	}),
	volume: start,
	chapter: start,
	paragraph: opt(start),
	position: opt(oneOf(['before', 'after'])),
})

export const extractedBookSchema = union([
	obj({
		...extractedBook,
		format: lit('epub'),
		navigation: oneOf(['nav', 'ncx', 'heading', 'spine']),
		illustrations: arr(illustrationSchema),
	}),
	obj({
		...extractedBook,
		format: lit('docx'),
		illustrations: arr(illustrationSchema),
	}),
	obj({ ...extractedBook, format: oneOf(['markdown', 'pdf']) }),
])
export type ExtractedBook = Static<typeof extractedBookSchema>

export const importExtractionSchema = union([
	obj({ status: lit('ready'), book: extractedBookSchema }),
	obj({
		status: lit('unsupported'),
		format: lit('pdf'),
		reason: lit('no_extractable_text'),
	}),
])
export type ImportExtraction = Static<typeof importExtractionSchema>

const paragraphRangeSchema = obj({ start, end: start })
export type ParagraphRange = Static<typeof paragraphRangeSchema>

export const importLayoutSchema = obj({
	title: text,
	language: text,
	autoFinalize: bool(),
	confirmFirstChapter: bool(),
	chapters: arr(
		obj({
			title: text,
			start,
			end: opt(start),
			ranges: opt(arr(paragraphRangeSchema, { minItems: 1 })),
		}),
		{ minItems: 1 },
	),
	volumes: arr(obj({ title: text, start }), { minItems: 1 }),
})

// 视觉想法（spec「导入向导的视觉想法」）：画风库画风 id、一段补充画风
// 要求、拖入的参考图（工程内路径）。参考图在准备阶段走插图裁切路径
// 自动分类——认出书中角色的当人物参考，其余彩色图当画风参考；
// 向导只收图不分类（先收意图，再花钱）。
export const visualIdeaSchema = obj({
	styleId: opt(text),
	extraStyleText: opt(str()),
	references: arr(text, { maxItems: 50, uniqueItems: true }),
})
export type VisualIdea = Static<typeof visualIdeaSchema>

export const importWizardSchema = obj({
	status: lit('ready'),
	format: oneOf(['txt', 'epub', 'markdown', 'docx', 'pdf']),
	workIds: arr(workId, { minItems: 1 }),
	projectDir: text,
	workId,
	encoding: opt(encoding),
	paragraphs: start,
	layout: importLayoutSchema,
	suggested: importLayoutSchema,
	// Extraction-wide findings (bad nav, undecodable images) carry no paragraph.
	findings: arr(obj({ paragraph: opt(start), note: str() })),
	visualIdea: visualIdeaSchema,
	illustrations: arr(
		obj({
			id: text,
			volume: start,
			chapter: start,
			paragraph: opt(start),
			position: opt(oneOf(['before', 'after'])),
			// Every illustration is imported; only the first few render a
			// thumbnail, so preview is absent beyond the preview cap.
			preview: opt(
				str({ pattern: '^data:image/png;base64,', maxLength: 350000 }),
			),
		}),
	),
	selectedIllustrations: arr(text, { uniqueItems: true }),
})
const importJoinedSchema = obj({
	status: lit('joined'),
	format: oneOf(['txt', 'epub', 'markdown', 'docx', 'pdf']),
	projectDir: text,
	seriesId: entityId,
	workId,
	workIds: arr(workId, { minItems: 1 }),
	volumes: arr(
		obj({
			volumeId: entityId,
			workId,
			title: text,
			chapters: int({ minimum: 1 }),
		}),
		{ minItems: 1 },
	),
})
export type ImportJoined = Static<typeof importJoinedSchema>

const parseRef = str({ pattern: '^[a-f0-9]{64}$' })
const sourceFormat = oneOf(['txt', 'epub', 'markdown', 'docx', 'pdf'])
const candidateSchema = obj({
	encoding,
	preview: str(),
	confidence: num({ minimum: 0, maximum: 1 }),
})
const inspectionFields = {
	format: sourceFormat,
	title: text,
	author: nullable(str()),
	language: text,
	encoding: oneOf([...encodings, 'unicode']),
	confidence: num({ minimum: 0, maximum: 1 }),
	candidates: arr(candidateSchema),
	chapterCount: start,
	imageCount: start,
	preview: str(),
}
const importOptions = {
	parseRef: opt(parseRef),
	sourcePath: opt(text),
	seriesId: opt(entityId),
	readingOrder: opt(int({ minimum: 1 })),
	creation: opt(creationDefaultsSchema),
	participatesInAdaptation: opt(bool()),
	visualIdea: opt(visualIdeaSchema),
	sourcePaths: opt(arr(text, { minItems: 1 })),
	folder: text,
	title: text,
	workTitle: opt(text),
	language: opt(text),
	encoding: opt(encoding),
	join: opt(importJoinTargetSchema),
}
const fileImport = {
	input: union([
		obj({ ...importOptions, sourcePath: text }),
		obj({ ...importOptions, parseRef }),
	]),
	output: union([
		obj({
			status: lit('encoding'),
			candidates: arr(
				obj({
					encoding,
					preview: str(),
					confidence: opt(num({ minimum: 0, maximum: 1 })),
				}),
				{ minItems: 2 },
			),
		}),
		importWizardSchema,
		importJoinedSchema,
		obj({
			status: lit('unsupported'),
			format: lit('pdf'),
			reason: lit('no_extractable_text'),
		}),
		importFailureSchema,
	]),
}

export const importCommands = {
	'import.inspect': {
		input: obj({
			sourcePath: text,
			sourcePaths: opt(arr(text, { minItems: 1, uniqueItems: true })),
			encoding: opt(encoding),
		}),
		output: union([
			obj({
				status: lit('ready'),
				parseRef,
				pictures: pictureRangeSchema,
				...inspectionFields,
				files: arr(obj({ ...inspectionFields, sourcePath: text })),
				volumes: arr(obj({ title: text, chapters: arr(text) })),
			}),
			obj({
				status: lit('encoding'),
				format: lit('txt'),
				sourcePath: text,
				candidates: arr(candidateSchema, { minItems: 2 }),
			}),
			obj({
				status: lit('unsupported'),
				format: lit('pdf'),
				reason: lit('no_extractable_text'),
			}),
			importFailureSchema,
		]),
	},
	'import.discardParse': {
		input: obj({ parseRef }),
		output: obj({ discarded: bool() }),
	},
	'import.target': {
		input: obj({ projectDir: text }),
		output: obj({ projectDir: text, seriesId: entityId, title: str() }),
	},
	'import.file': fileImport,
	'import.revise': {
		input: obj({
			projectDir: text,
			layout: importLayoutSchema,
			selectedIllustrations: opt(arr(text, { uniqueItems: true })),
			visualIdea: opt(visualIdeaSchema),
		}),
		output: union([importWizardSchema, importFailureSchema]),
	},
	// IMP-1：恢复核对向导——工程在但核对没完成时重建 wizard 视图。
	'import.resume': {
		input: obj({ projectDir: text }),
		output: union([importWizardSchema, importFailureSchema]),
	},
	// 核对信息右侧正文查看器按段范围读取原文段落，避免整书正文随向导首屏一次性跨 IPC。
	'import.readParagraphs': {
		input: obj({
			projectDir: text,
			ranges: arr(paragraphRangeSchema, { minItems: 1 }),
		}),
		output: obj({
			paragraphs: arr(obj({ index: start, text: str() })),
		}),
	},
	// 向导回退第一步并修改文件/名称后清理未核对草稿工程，避免同名目录冲突。
	'import.discard': {
		input: obj({ projectDir: text }),
		output: obj({ discarded: bool() }),
	},
	// IMP-7：加入已有系列前的只读结构预览，不落盘、不注册。
	// TXT 编码多候选时与 import.file 一样先返回候选，选定后再预览。
	'import.previewJoin': {
		input: obj({
			sourcePath: text,
			sourcePaths: opt(arr(text, { minItems: 1 })),
			encoding: opt(encoding),
		}),
		output: union([
			obj({
				status: lit('preview'),
				format: oneOf(['txt', 'epub', 'markdown', 'docx', 'pdf']),
				volumes: arr(
					obj({ title: text, chapters: arr(text, { minItems: 1 }) }),
					{ minItems: 1 },
				),
			}),
			obj({
				status: lit('encoding'),
				candidates: arr(
					obj({
						encoding,
						preview: str(),
						confidence: opt(num({ minimum: 0, maximum: 1 })),
					}),
					{ minItems: 2 },
				),
			}),
			obj({
				status: lit('unsupported'),
				format: lit('pdf'),
				reason: lit('no_extractable_text'),
			}),
			importFailureSchema,
		]),
	},
}

// IMP-3：导入长操作的阶段进度。scopeId 是新建工程的项目目录或加入系列的
// 目标工程目录（事件打出去时还没有 workId 之外的稳定标识，目录就是当时
// 唯一双方都确定的键）。
export const importProgressEventSchema = obj({
	type: lit('import.progress'),
	payload: obj({
		projectDir: text,
		stage: oneOf(['read', 'parse', 'build', 'copy']),
	}),
})
export type ImportProgressEvent = Static<typeof importProgressEventSchema>

export const importEventSchemas = {
	'import.progress': importProgressEventSchema,
} as const satisfies Record<string, Schema>
