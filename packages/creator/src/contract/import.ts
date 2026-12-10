import {
	arr,
	bool,
	int,
	lit,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { entityId, workId } from '@novelive/format/model'
import { encodings } from '../import/txt/encoding'
import { importErrorCodes } from './errors'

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
	metadata: obj({ title: opt(text), language: opt(text) }),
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

const fileImport = {
	input: obj({
		sourcePath: text,
		sourcePaths: opt(arr(text, { minItems: 1 })),
		folder: text,
		title: text,
		language: opt(text),
		encoding: opt(encoding),
		join: opt(importJoinTargetSchema),
	}),
	output: union([
		obj({
			status: lit('encoding'),
			candidates: arr(obj({ encoding, preview: str() }), { minItems: 2 }),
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
				candidates: arr(obj({ encoding, preview: str() }), { minItems: 2 }),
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
