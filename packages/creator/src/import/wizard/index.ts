import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import {
	formatVersion,
	type ImportReport,
	projectFiles,
	type WorkSettings,
} from '@novelive/format/model'
import {
	type ImportErrorCode,
	ImportFailureError,
	importFailure,
} from '../../contract/errors'
import type {
	ExtractedBook,
	ImportExtraction,
	ImportJoinTarget,
} from '../../contract/import'
import { isFsError } from '../../fs-error'
import type { TextConnection } from '../../models/text'
import type { ModelOptions } from '../../pipeline/art/models'
import { Project } from '../../project'
import { SpendBudgetError } from '../../usage/spend'
import { extractDocx } from '../docx'
import { extractEpub } from '../epub'
import {
	classifyIllustrations,
	decodeScreeningImages,
	journaledScreeningVerdicts,
} from '../epub/illustrations'
import { extractMarkdown } from '../markdown'
import { assertContainedPath } from '../paths'
import { extractPdf } from '../pdf'
import {
	decodeTxt,
	detectTxtEncoding,
	parseTxt,
	type TxtEncoding,
	TxtEncodingError,
	type TxtStructure,
	type TxtVolume,
	writeTxtLayout,
} from '../txt'
import {
	cropIllustrationCharacters,
	decodeCropInput,
	type IllustrationCropIndex,
	type IllustrationCropInput,
} from './illustration-crops'
import {
	importIllustrations,
	type StoredIllustration,
	type WizardIllustration,
} from './illustrations'
import { joinImportedVolumes, type RegisterImported } from './join'
import { indexOmittedSource } from './omitted-source'

export {
	indexOmittedSource,
	OMITTED_CHAPTER_PREFIX,
	type OmittedSourceSection,
	omittedOriginalChapters,
	projectOmittedSections,
} from './omitted-source'

/** 导入向导的持久状态（可恢复向导 / 未核对标记共用） */
type WizardState = {
	/** 核对是否完成：import.file 落盘为 false，核对路径的 import.revise 置 true。 */
	reviewed: boolean
}

function wizardStatePath(root: string) {
	return join(root, '.novelive', 'import-wizard.json')
}

async function readWizardState(root: string): Promise<WizardState | undefined> {
	try {
		const parsed: unknown = JSON.parse(
			await readFile(wizardStatePath(root), 'utf8'),
		)
		if (
			typeof parsed === 'object' &&
			parsed !== null &&
			'reviewed' in parsed &&
			typeof parsed.reviewed === 'boolean'
		)
			return { reviewed: parsed.reviewed }
		return undefined
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		if (error instanceof SyntaxError) return undefined
		throw error
	}
}

async function writeWizardState(root: string, state: WizardState) {
	await mkdir(join(root, '.novelive'), { recursive: true })
	await writeFile(
		wizardStatePath(root),
		`${JSON.stringify(state, null, 2)}\n`,
		'utf8',
	)
}

/**
 * 「导入尚未核对」判定（IMP-1）：作品由导入向导创建、核对从未完成，
 * 且制作从未开始（没有章节任务行）。书库列表用它给作品挂 reviewPending，
 * 制作开始后该标记自然消失，不再需要专门的清理步骤。
 */
export async function isImportReviewPending(
	project: Project,
	workId: string,
): Promise<boolean> {
	const state = await readWizardState(project.root)
	if (!state || state.reviewed) return false
	try {
		await project.read(projectFiles.importReport)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return false
		throw error
	}
	const started = project.database
		.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
		.get(workId)
	return !started
}

export interface ParagraphRange {
	start: number
	end: number
}

export interface ImportLayoutChapter {
	title: string
	start: number
	end?: number
	ranges?: ParagraphRange[]
}

export interface ImportLayout {
	title: string
	language: string
	autoFinalize: boolean
	confirmFirstChapter: boolean
	/** `start` is the chapter's first paragraph across the whole book; `end` (exclusive)
	 * or `ranges` allows deleting chapters or merging across deleted gaps. */
	chapters: ImportLayoutChapter[]
	/** `start` is the index of the volume's first chapter. */
	volumes: { title: string; start: number }[]
}

/**
 * 视觉想法（spec「导入向导的视觉想法」）：画风库画风 id、一段补充画风
 * 要求、拖入的参考图。向导只收图不分类——分类在准备阶段走插图裁切
 * 路径（认出书中角色的当人物参考，其余彩色图当画风参考）。
 * 持久化与向导视图里 `references` 都是工程内路径；`import.revise`
 * 输入里混着创作者本机的绝对路径（待复制）与已入库的工程内路径。
 */
export interface VisualIdea {
	styleId?: string
	extraStyleText?: string
	references: string[]
}

export interface ImportWizardView {
	status: 'ready'
	format: 'txt' | ExtractedBook['format']
	workIds: string[]
	projectDir: string
	workId: string
	encoding?: TxtEncoding
	paragraphs: number
	layout: ImportLayout
	suggested: ImportLayout
	findings: { paragraph?: number; note: string }[]
	visualIdea: VisualIdea
	illustrations: WizardIllustration[]
	selectedIllustrations: string[]
}

/** The persisted import-wizard document (`import-report.json`): extraction
 * facts plus the illustrations with their project-relative stored paths —
 * the only place the EPUB source-file layout is typed. */
export type WizardReport = ImportReport & {
	format?: ImportWizardView['format']
	encoding?: TxtEncoding
	structure: TxtStructure
	/** 旧工程的合并参考清单（externalReferences + 入选插图副本）：
	 * 只作读取迁移——新写入的核对结果不再带它，画风参考候选由
	 * selectedIllustrations 副本与 visualIdea 参考图按裁切分类现算。 */
	references?: string[]
	/** 旧工程的创作者上传参考图（未分类）：读取时并入 visualIdea.references，
	 * 下一次核对落盘即完成迁移。 */
	externalReferences?: string[]
	visualIdea?: VisualIdea
	illustrations?: StoredIllustration[]
	selectedIllustrations?: string[]
	layout?: ImportLayout
	/** Non-fatal extraction problems (bad nav, undecodable illustrations). */
	importFindings?: { note: string }[]
}

const referenceTypes = new Set(['.png', '.jpg', '.jpeg', '.webp'])

const invalid = (code: ImportErrorCode, message: string) =>
	new ImportFailureError(code, message)

function originals(structure: TxtStructure) {
	let start = 0
	return structure.volumes.flatMap((volume) =>
		volume.chapters.map((chapter) => {
			const item = { chapter, start }
			start += chapter.paragraphs.length
			return item
		}),
	)
}

/**
 * 创作者拖入的参考图清单（视觉想法）：新工程读 visualIdea.references，
 * 旧工程的 externalReferences（导入时未分类的上传）并入同一份清单——
 * 两者从此走同一条裁切分类路径。去重保序，visualIdea 优先。
 * 更旧的工程只有合并清单 references（上传 + 入选插图副本）：插图副本
 * 由 selectedIllustrations 现算、不属上传，按命名剔除后剩下的才是
 * 创作者上传——不迁移这批图等于把旧工程创作者给的参考图静默丢掉。
 */
export function visualIdeaReferences(report: WizardReport): string[] {
	return [
		...new Set([
			...(report.visualIdea?.references ?? []),
			...(report.externalReferences ?? []),
			...(report.references ?? []).filter(
				(path) => !path.startsWith('source/references/illustration-'),
			),
		]),
	]
}

/** 报告里的视觉想法（迁移视角）：旧工程没有 visualIdea 字段时由
 * externalReferences 合成一个——恢复向导与准备阶段读到的形状一致。 */
export function reportVisualIdea(report: WizardReport): VisualIdea {
	const references = visualIdeaReferences(report)
	const idea = report.visualIdea
	return {
		...(idea?.styleId ? { styleId: idea.styleId } : {}),
		...(idea?.extraStyleText ? { extraStyleText: idea.extraStyleText } : {}),
		references,
	}
}

/** 视觉想法参考图的工程内落点：`source/references/visual-NN.<ext>`。
 * 与插图副本（`illustration-N.png`）和旧上传（`NN.ext`）命名错开，
 * 下游按清单成员关系分类，不靠文件名猜。 */
export function visualReferencePath(index: number, extension: string) {
	return `source/references/visual-${String(index + 1).padStart(2, '0')}${extension}`
}

/** 判断一个 visualIdea 参考路径是否已经在工程内（恢复向导重新核对时
 * 已入库的参考图不再复制一遍）。 */
export const isStoredVisualReference = (path: string) =>
	path.startsWith('source/references/')

/** 同一参考图路径的判定（名单去重）：逐字相同，或同一本机文件的不同
 * 写法（`/a/./b.png` 与 `/a//b.png` 这类规范化等价）。工程内相对路径
 * 不做规范化：它们由本应用落盘，写法本身唯一。 */
function sameVisualReference(a: string, b: string) {
	if (a === b) return true
	if (isStoredVisualReference(a) || isStoredVisualReference(b)) return false
	return resolve(a) === resolve(b)
}

export function resolvedChapterRanges(
	chapters: readonly ImportLayoutChapter[],
	index: number,
	totalParagraphs: number,
): ParagraphRange[] {
	const chapter = chapters[index]
	if (chapter.ranges?.length) return chapter.ranges
	const end = chapter.end ?? chapters[index + 1]?.start ?? totalParagraphs
	return [{ start: chapter.start, end }]
}

function suggestedLayout(
	structure: TxtStructure,
	title: string,
	language: string,
	settings: Pick<WorkSettings, 'autoFinalize' | 'confirmFirstChapter'>,
): ImportLayout {
	const chapters = originals(structure)
	const volumes: ImportLayout['volumes'] = []
	let index = 0
	for (const volume of structure.volumes) {
		if (volume.chapters.length)
			volumes.push({ title: volume.title, start: index })
		index += volume.chapters.length
	}
	return {
		title,
		language,
		autoFinalize: settings.autoFinalize,
		confirmFirstChapter: settings.confirmFirstChapter,
		chapters: chapters.map(({ chapter, start }) => ({
			title: chapter.title,
			start,
			end: start + chapter.paragraphs.length,
		})),
		volumes,
	}
}

export function validateLayout(layout: ImportLayout, paragraphs: number) {
	const { chapters, volumes } = layout
	if (!layout.title.trim()) throw invalid('invalid_layout', '作品名不能为空')
	if (!chapters.length) throw invalid('invalid_layout', '至少保留一个章节')
	let prevEnd = 0
	for (const [i, chapter] of chapters.entries()) {
		if (!chapter.title.trim())
			throw invalid('invalid_layout', `第 ${i + 1} 章缺少标题`)
		const ranges = resolvedChapterRanges(chapters, i, paragraphs)
		if (!ranges.length) throw invalid('invalid_layout', '章节划分顺序无效')
		for (const range of ranges) {
			if (
				range.start < prevEnd ||
				range.end < range.start ||
				range.end > paragraphs
			)
				throw invalid('invalid_layout', '章节划分顺序无效')
			prevEnd = range.end
		}
	}
	if (!volumes.length || volumes[0].start !== 0)
		throw invalid('invalid_layout', '第一卷必须从第一章开始')
	for (const [i, volume] of volumes.entries()) {
		if (!volume.title.trim())
			throw invalid('invalid_layout', `第 ${i + 1} 卷缺少标题`)
		if (
			volume.start >= chapters.length ||
			(i && volume.start <= volumes[i - 1].start)
		)
			throw invalid('invalid_layout', '分卷顺序无效')
	}
}

/** Rebuilds volumes and chapters from the M1a structure; supports deleted chapters and exact paragraph ranges. */
export function applyLayout(
	structure: TxtStructure,
	layout: ImportLayout,
): TxtVolume[] {
	const sources = originals(structure)
	const paragraphs = sources.flatMap(({ chapter }) => chapter.paragraphs)
	validateLayout(layout, paragraphs.length)
	const { chapters } = layout
	const chapterRangeList = chapters.map((_, i) =>
		resolvedChapterRanges(chapters, i, paragraphs.length),
	)
	const notes = chapters.map(() => [] as string[])
	const lines = chapters.map(() => 1)
	const seen = new Map<number, number>()
	for (const { chapter, start } of sources) {
		const rank = seen.get(start) ?? 0
		seen.set(start, rank + 1)
		const exact = chapters.flatMap((item, i) =>
			item.start === start ? [i] : [],
		)
		let target = exact.length ? exact[Math.min(rank, exact.length - 1)] : -1
		if (target === -1) {
			target = chapterRangeList.findIndex((ranges) =>
				ranges.some((range) => start >= range.start && start < range.end),
			)
		}
		if (target === -1) continue
		notes[target].push(...chapter.notes)
		if (!rank && exact.length) lines[target] = chapter.line
	}
	return layout.volumes.map((volume, v) => ({
		volumeId: `v${String(v + 1).padStart(4, '0')}`,
		title: volume.title.trim(),
		chapters: chapters
			.slice(volume.start, layout.volumes[v + 1]?.start ?? chapters.length)
			.map((chapter, offset) => {
				const i = volume.start + offset
				const selectedParagraphs = chapterRangeList[i].flatMap((range) =>
					paragraphs.slice(range.start, range.end),
				)
				return {
					chapterId: `ch${String(i + 1).padStart(4, '0')}`,
					title: chapter.title.trim(),
					line: lines[i],
					paragraphs: selectedParagraphs.map((paragraph, p) => ({
						id: `p${String(p + 1).padStart(4, '0')}`,
						text: paragraph.text,
					})),
					notes: notes[i],
				}
			}),
	}))
}
function findingParagraphs(structure: TxtStructure) {
	const sources = originals(structure)
	return structure.findings.map((finding) => {
		const { chapter, start } =
			sources.findLast(({ chapter }) => chapter.line <= finding.line) ??
			sources[0]
		const offset = chapter.paragraphs.findIndex(
			(paragraph) => paragraph.text === finding.title.trim(),
		)
		return {
			paragraph: start + Math.max(offset, 0),
			note: finding.title ? `${finding.note}：${finding.title}` : finding.note,
			record: `${finding.code}: ${finding.note} (line ${finding.line}: ${finding.title})`,
		}
	})
}

async function workIds(project: Project) {
	const series = await project.read(projectFiles.series)
	return Promise.all(
		series.volumeIds.map(
			async (volumeId) =>
				(await project.read(projectFiles.volume(volumeId))).workIds[0],
		),
	)
}

async function firstSettings(project: Project) {
	const series = await project.read(projectFiles.series)
	const volumeId = series.volumeIds[0]
	const [workId] = (await project.read(projectFiles.volume(volumeId))).workIds
	return (await project.read(projectFiles.work(volumeId, workId))).settings
}

export async function readImportWizard(
	project: Project,
): Promise<ImportWizardView> {
	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const title = report.check?.title ?? ''
	const language = report.check?.language ?? 'zh-CN'
	const settings = await firstSettings(project)
	const ids = await workIds(project)
	const suggested = suggestedLayout(report.structure, title, language, settings)
	return {
		status: 'ready',
		format: report.format ?? 'txt',
		workIds: ids,
		projectDir: project.root,
		workId: ids[0],
		encoding: report.encoding,
		paragraphs: originals(report.structure).reduce(
			(sum, { chapter }) => sum + chapter.paragraphs.length,
			0,
		),
		layout: report.layout ?? suggested,
		suggested,
		findings: [
			...findingParagraphs(report.structure).map(({ paragraph, note }) => ({
				paragraph,
				note,
			})),
			...(report.importFindings ?? []),
		],
		visualIdea: reportVisualIdea(report),
		illustrations: (report.illustrations ?? []).map(
			({ cachePath: _cachePath, ...candidate }) => candidate,
		),
		selectedIllustrations: report.selectedIllustrations ?? [],
	}
}

/** Result of the EPUB illustration screening: every stored illustration
 * with its verdict (`recommended`, optional owning `characterId`), or the
 * fallback flag when screening could not classify them. */
export type IllustrationScreening = {
	fallback: boolean
	error?: string
	candidates: {
		id: string
		cachePath: string
		recommended: boolean
		characterId?: string | undefined
	}[]
}

export async function screenImportedIllustrations(
	project: Project,
	bible: string,
	connection: () => Promise<TextConnection>,
	options: ModelOptions & {
		concurrency?: number
		/** Live preparation progress: totals once the extraction is decoded,
		 * then one call per settled image. */
		onImageStart?: (total: number) => void
		onImageDone?: (failed: boolean) => void
		/** Verify-only mode for the zero-cost gate rebuild after a restart:
		 * verdicts come exclusively from journaled runs and a single miss
		 * returns undefined — the caller treats the screening as not freely
		 * restorable. No model connection is ever resolved, so reopening a
		 * project parked at the visual gate consumes nothing (docs/ux.md:
		 * preparation only starts by explicit action). */
		journaledOnly?: boolean
	},
	characterIds: readonly string[] = [],
) {
	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const candidates =
		report.format === 'epub' ? (report.illustrations ?? []) : []
	if (!candidates.length) return undefined
	const choices = candidates.map(({ id, cachePath }) => ({ id, cachePath }))
	const fallback = (error?: string) => ({
		fallback: true,
		...(error ? { error } : {}),
		candidates: choices.map((choice) => ({
			...choice,
			recommended: false,
			characterId: undefined,
		})),
	})
	try {
		const bytes = await project.readFile(projectFiles.original('epub'))
		const model = await connection()
		options.signal?.throwIfAborted()
		const extraction = await extractEpub(bytes)
		const ids = new Set(candidates.map(({ id }) => id))
		const illustrations = extraction.book.illustrations.filter((_, index) =>
			ids.has(`illustration-${index + 1}`),
		)
		if (illustrations.length !== candidates.length)
			throw new ImportFailureError(
				'illustration_mismatch',
				'EPUB illustration list does not match import',
			)
		const images = await decodeScreeningImages({
			...extraction,
			book: { ...extraction.book, illustrations },
		})
		options.onImageStart?.(images.length)
		const screeningWorkId = (await workIds(project))[0]
		// Every image is an independent structured run; the journal reuses
		// finished verdicts across attempts and model/prompt changes invalidate
		// naturally through the input hash. There is no bespoke cache file.
		// The verify-only rebuild reads the journal directly instead: a single
		// miss means the screening cannot be restored for free, and the caller
		// leaves the gate un-repopulated rather than burning a model call at
		// session open.
		const journaled = options.journaledOnly
			? (() => {
					const verdicts = journaledScreeningVerdicts(
						images,
						bible,
						model,
						project.database,
						screeningWorkId,
						characterIds,
					)
					return verdicts
						? { candidates: verdicts, failures: [] as never[] }
						: undefined
				})()
			: undefined
		if (options.journaledOnly && !journaled) return undefined
		const { candidates: results, failures } =
			journaled ??
			(await classifyIllustrations(
				images,
				bible,
				model,
				{
					replay: options.replay,
					signal: options.signal,
					concurrency: options.concurrency,
					db: project.database,
					workId: screeningWorkId,
					...(options.onImageDone
						? {
								onImageDone: (_archivePath: string, failed: boolean) => {
									options.onImageDone?.(failed)
								},
							}
						: {}),
				},
				characterIds,
			))
		options.signal?.throwIfAborted()
		const detail = failures.length
			? `插图筛选部分失败（${failures.length}/${images.length} 张）：${failures[0].archivePath}：${failures[0].message}`
			: undefined
		if (!results.length) return fallback(detail ?? '插图筛选没有可用结果')
		const byPath = new Map(
			results.map((result) => [result.location.archivePath, result]),
		)
		return {
			fallback: false,
			...(detail ? { error: detail } : {}),
			candidates: choices.map((choice, position) => {
				// The import list and the filtered extraction list are parallel
				// (both in extraction order, same survivors); the archive-path map
				// then ties each verdict to its illustration regardless of the
				// positions decode failures dropped.
				const result = byPath.get(illustrations[position].archivePath)
				const recommended =
					result !== undefined && result.label !== 'irrelevant'
				return {
					...choice,
					recommended,
					...(recommended && result.characterId
						? { characterId: result.characterId }
						: {}),
				}
			}),
		}
	} catch (error) {
		if (error instanceof SpendBudgetError) throw error
		options.signal?.throwIfAborted()
		return fallback(error instanceof Error ? error.message : String(error))
	}
}
export type VisualIdeaUploadKind = 'character' | 'style' | 'mono'

export type VisualIdeaUploadClassification = {
	style: string[]
	character: string[]
	mono: string[]
}

/**
 * Classify one visual-idea upload from the crop index (spec「导入向导的
 * 视觉想法」): recognizing any known bible character (regardless of `major`
 * or first-seen volume) marks it as `'character'`, a monochrome image with
 * no recognized characters marks it as `'mono'` (excluded from style), and
 * any remaining colour or unindexed image is `'style'`.
 */
export function classifyVisualIdeaUpload(
	path: string,
	cropIndex: IllustrationCropIndex | undefined,
): VisualIdeaUploadKind {
	const entry = cropIndex?.illustrations.find(({ id }) => id === path)
	if (entry && entry.sightings.length > 0) return 'character'
	if (entry?.colorMode === 'mono') return 'mono'
	return 'style'
}

/** Partition visual-idea uploads into style references, character
 * references, and monochrome non-style images using the crop index. */
export function classifyVisualIdeaUploads(
	references: readonly string[],
	cropIndex: IllustrationCropIndex | undefined,
): VisualIdeaUploadClassification {
	const style: string[] = []
	const character: string[] = []
	const mono: string[] = []
	for (const path of references) {
		const kind = classifyVisualIdeaUpload(path, cropIndex)
		if (kind === 'character') character.push(path)
		else if (kind === 'mono') mono.push(path)
		else style.push(path)
	}
	return { style, character, mono }
}
/**
 * 插图人物参考的框选 + 裁切（规格「插图裁切」）：筛选之后对每张入选插图
 * 跑一次视觉模型框选，`sharp` 按框裁进 `source/imports/illustrations/crops/`，
 * 结果索引（含每张插图的彩色 / 黑白标记）持久化在 crops/index.json。
 * 输入是入选插图加视觉想法的拖入参考图——裁切不关心来源（EPUB 导入的
 * 插图和创作者自己拖入的参考图都走这条路，来源只是输入里的 stable id）。
 * 拖入参考图的自动分类也由这里的结果决定：裁切认出书中角色的图是人物
 * 参考，一张都没认出的彩色图是画风参考。没有入选输入时返回 undefined；
 * 失败逐张记录在索引里，不中断整批（与筛选同一约定）。
 */
export async function cropSelectedIllustrations(
	project: Project,
	bible: string,
	roster: string,
	connection: () => Promise<TextConnection>,
	options: ModelOptions & {
		concurrency?: number
		/** 每张插图裁切落定（含失败）时回调一次——准备进度按它推进。 */
		onProgress?: () => void
	},
	characterIds: readonly string[] = [],
): Promise<IllustrationCropIndex | undefined> {
	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const stored = report.illustrations ?? []
	const selected = new Set(report.selectedIllustrations ?? [])
	const chosen = stored.filter(({ id }) => selected.has(id))
	const uploads = visualIdeaReferences(report)
	if (!chosen.length && !uploads.length) return undefined
	const images: IllustrationCropInput[] = []
	for (const illustration of chosen) {
		const png = await project.readFile(illustration.cachePath)
		images.push(
			await decodeCropInput(illustration.id, illustration.cachePath, png),
		)
	}
	for (const path of uploads) {
		// 拖入参考图可以是 png/jpg/webp：decodeCropInput 统一转成 PNG，
		// 裁切坐标与模型看到的图共享同一坐标系。id 用工程内路径——
		// 它在报告里唯一且稳定，裁切索引与分类消费都按它认图。
		// 解码失败（损坏或非图片字节）逐张跳过：与裁切失败同一约定，
		// 不中断整批；没有裁切记录的图在定稿时按画风参考候选处理。
		try {
			const bytes = await project.readFile(path)
			images.push(await decodeCropInput(path, path, bytes))
		} catch (error) {
			options.signal?.throwIfAborted()
			console.error(`参考图解码失败，跳过裁切：${path}`, error)
		}
	}
	if (!images.length) return undefined
	const model = await connection()
	options.signal?.throwIfAborted()
	const workId = (await workIds(project))[0]
	return await cropIllustrationCharacters(
		project,
		images,
		model,
		bible,
		roster,
		characterIds,
		{
			...(options.replay ? { replay: options.replay } : {}),
			...(options.signal ? { signal: options.signal } : {}),
			...(options.concurrency !== undefined
				? { concurrency: options.concurrency }
				: {}),
			...(options.onProgress ? { onProgress: options.onProgress } : {}),
			db: project.database,
			workId,
		},
	)
}

/**
 * 恢复导入向导（IMP-1）：工程已创建但核对尚未完成（或从未开始核对）时，
 * 从导入报告完整重建向导视图。制作已开始的工程不能再回到向导——布局已经
 * 被制作消费，重新划分会让章节文本与生成结果脱节。
 */
export async function resumeImportWizard(projectDir: string) {
	let project: Project
	try {
		project = await Project.open(projectDir)
	} catch (error) {
		if (isFsError(error, 'ENOENT'))
			return importFailure(
				'txt',
				invalid('invalid_join_target', '工程文件夹不存在'),
			)
		throw error
	}
	try {
		using opened = project
		let report: WizardReport
		try {
			report = (await opened.read(projectFiles.importReport)) as WizardReport
		} catch (error) {
			if (isFsError(error, 'ENOENT'))
				return importFailure(
					'txt',
					invalid('invalid_join_target', '这个文件夹不是导入向导创建的工程'),
				)
			throw error
		}
		const ids = await workIds(opened)
		const started = opened.database
			.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
			.get(ids[0])
		if (started)
			return importFailure(
				report.format ?? 'txt',
				invalid('relayout_volume_added', '制作已经开始，不能再回到导入核对'),
			)
		// 核对已完成的工程拒绝回到向导（IMP-1 只面向未完成的核对）：
		// 重新划分会整体重写每章正文，还可能覆盖创作者首轮核对时手工
		// 合并的划分。陈旧标签页/书签里的 ?resume= 由界面解释这句话并
		// 指路到作品页，而不是默默付一次重写。
		const state = await readWizardState(opened.root)
		if (state?.reviewed)
			return importFailure(
				report.format ?? 'txt',
				invalid('import_reviewed', '这部作品的导入核对已经完成'),
			)
		return await readImportWizard(opened)
	} catch (error) {
		if (error instanceof ImportFailureError) return importFailure('txt', error)
		throw error
	}
}

/** 读取指定段落范围的正文（核对页右侧内容查看器按章按需加载）。 */
export async function readImportParagraphs(
	projectDir: string,
	ranges: readonly ParagraphRange[],
): Promise<{ paragraphs: { index: number; text: string }[] }> {
	using project = await Project.open(projectDir)
	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const all = originals(report.structure).flatMap(({ chapter }) =>
		chapter.paragraphs.map((paragraph) => paragraph.text),
	)
	const result: { index: number; text: string }[] = []
	for (const range of ranges) {
		const from = Math.max(0, Math.min(range.start, all.length))
		const to = Math.max(from, Math.min(range.end, all.length))
		for (let index = from; index < to; index++) {
			result.push({ index, text: all[index] })
		}
	}
	return { paragraphs: result }
}

/** 清理未完成核对且未开始制作的导入草稿工程（向导回退第一步改文件后重新导入用）。 */
export async function discardImportDraft(
	projectDir: string,
	release?: (workIds: string[]) => Promise<void>,
): Promise<{ discarded: boolean }> {
	let ids: string[] = []
	try {
		using project = await Project.open(projectDir)
		const state = await readWizardState(project.root)
		if (!state || state.reviewed) return { discarded: false }
		ids = await workIds(project)
		for (const id of ids) {
			const started = project.database
				.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
				.get(id)
			if (started) return { discarded: false }
		}
	} catch (error) {
		if (isFsError(error, 'ENOENT', 'ENOTDIR')) return { discarded: false }
		throw error
	}
	await release?.(ids)
	await rm(projectDir, { recursive: true, force: true })
	return { discarded: true }
}

const genericVolumeTitles: Record<string, true> = {
	'': true,
	正文: true,
	全文: true,
	contents: true,
	内容: true,
	第一卷: true,
	前言: true,
}

function detectSourceFormat(
	sourcePath: string,
): ImportWizardView['format'] | undefined {
	const extension = extname(sourcePath).toLowerCase()
	const format =
		extension === '.md' || extension === '.markdown'
			? 'markdown'
			: extension.slice(1)
	if (['txt', 'epub', 'markdown', 'docx', 'pdf'].includes(format))
		return format as ImportWizardView['format']
	return undefined
}

function fileStem(sourcePath: string) {
	const name = basename(sourcePath)
	const ext = extname(name)
	return (ext ? name.slice(0, -ext.length) : name).trim() || name
}

type ParsedSource = {
	sourcePath: string
	format: ImportWizardView['format']
	bytes: Buffer
	encoding?: TxtEncoding
	book?: ExtractedBook
	structure: TxtStructure
	findings: { note: string }[]
}

async function parseOneSource(
	sourcePath: string,
	encoding: TxtEncoding | undefined,
	signal: AbortSignal | undefined,
): Promise<
	| { status: 'ok'; source: ParsedSource }
	| {
			status: 'encoding'
			candidates: { encoding: TxtEncoding; preview: string }[]
	  }
	| { status: 'unsupported'; format: 'pdf'; reason: 'no_extractable_text' }
	| ReturnType<typeof importFailure>
> {
	const format = detectSourceFormat(sourcePath)
	if (!format)
		return importFailure(
			extname(sourcePath).slice(1) || 'txt',
			invalid('unsupported_source_format', '不支持的原文格式'),
		)
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	const bytes = await readFile(sourcePath)
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	if (format === 'txt') {
		if (!encoding) {
			const candidates = detectTxtEncoding(bytes)
			if (!candidates.length)
				return importFailure(
					'txt',
					invalid('unknown_encoding', '无法识别原文编码'),
				)
			if (candidates.length > 1)
				return {
					status: 'encoding',
					candidates: candidates.map(({ encoding, preview }) => ({
						encoding,
						preview,
					})),
				}
		}
		let decoded: ReturnType<typeof decodeTxt>
		try {
			decoded = decodeTxt(bytes, encoding)
		} catch (error) {
			if (error instanceof TxtEncodingError)
				return importFailure(format, invalid(error.code, error.message))
			throw error
		}
		const structure = parseTxt(decoded.text)
		return {
			status: 'ok',
			source: {
				sourcePath,
				format,
				bytes,
				encoding: decoded.encoding,
				structure,
				findings: [],
			},
		}
	}
	let extraction: ImportExtraction
	try {
		extraction = await {
			epub: extractEpub,
			markdown: extractMarkdown,
			docx: extractDocx,
			pdf: extractPdf,
		}[format](bytes)
	} catch (error) {
		return importFailure(format, error)
	}
	if (extraction.status === 'unsupported') return extraction
	const book = extraction.book
	const findings: { note: string }[] = []
	if (format === 'epub' && 'findings' in extraction) {
		findings.push(
			...(extraction.findings as { note: string }[]).map(({ note }) => ({
				note,
			})),
		)
	}
	let chapterIndex = 0
	const structure: TxtStructure = {
		findings: [],
		volumes: book.volumes.map((volume, v) => ({
			volumeId: `v${String(v + 1).padStart(4, '0')}`,
			title: volume.title,
			chapters: volume.chapters.map((chapter) => ({
				chapterId: `ch${String(++chapterIndex).padStart(4, '0')}`,
				title: chapter.title,
				line: chapterIndex,
				paragraphs: chapter.paragraphs.map((text, p) => ({
					id: `p${String(p + 1).padStart(4, '0')}`,
					text,
				})),
				notes: chapter.notes,
			})),
		})),
	}
	return {
		status: 'ok',
		source: {
			sourcePath,
			format,
			bytes,
			book,
			structure,
			findings,
		},
	}
}

function combineStructures(sources: readonly ParsedSource[]): {
	structure: TxtStructure
	volumeOffsets: number[]
	chapterOffsets: number[]
} {
	const multi = sources.length > 1
	const volumes: TxtVolume[] = []
	const findings: TxtStructure['findings'] = []
	const volumeOffsets: number[] = []
	const chapterOffsets: number[] = []
	let volumeCounter = 0
	let chapterCounter = 0
	let lineOffset = 0
	for (const source of sources) {
		volumeOffsets.push(volumeCounter)
		chapterOffsets.push(chapterCounter)
		const stem = fileStem(source.sourcePath)
		const singleVolume = source.structure.volumes.length === 1
		for (const finding of source.structure.findings) {
			findings.push({ ...finding, line: finding.line + lineOffset })
		}
		let maxLineInSource = 0
		for (const volume of source.structure.volumes) {
			volumeCounter++
			const rawTitle = volume.title.trim()
			const volumeTitle =
				multi && singleVolume && genericVolumeTitles[rawTitle.toLowerCase()]
					? stem
					: rawTitle || stem
			const chapters = volume.chapters.map((chapter) => {
				chapterCounter++
				if (chapter.line > maxLineInSource) maxLineInSource = chapter.line
				return {
					...chapter,
					chapterId: `ch${String(chapterCounter).padStart(4, '0')}`,
					line: chapter.line + lineOffset,
				}
			})
			volumes.push({
				volumeId: `v${String(volumeCounter).padStart(4, '0')}`,
				title: volumeTitle,
				chapters,
			})
		}
		lineOffset += Math.max(maxLineInSource, 1) + 10
	}
	return {
		structure: { volumes, findings },
		volumeOffsets,
		chapterOffsets,
	}
}

/**
 * 加入已有系列前的只读结构预览（IMP-7）：把原文（支持多文件）按提取/标题规则拆成
 * 卷与章节，让创作者在确认前看到将要新增的划分。不落盘、不注册。
 */
export async function previewJoinStructure(options: {
	sourcePath: string
	sourcePaths?: string[]
	encoding?: TxtEncoding
	signal?: AbortSignal
}) {
	const paths = options.sourcePaths?.length
		? options.sourcePaths
		: [options.sourcePath]
	const parsedSources: ParsedSource[] = []
	for (const path of paths) {
		const parsed = await parseOneSource(path, options.encoding, options.signal)
		if (parsed.status !== 'ok') return parsed
		parsedSources.push(parsed.source)
	}
	const { structure } = combineStructures(parsedSources)
	return {
		status: 'preview' as const,
		format: parsedSources[0].format,
		volumes: structure.volumes.map((volume) => ({
			title: volume.title,
			chapters: volume.chapters.map((chapter) => chapter.title),
		})),
	}
}

function folderName(title: string) {
	return (
		title
			.trim()
			.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
			.replace(/[. ]+$/, '') || 'novelive'
	)
}

export async function importTxtProject(
	options: {
		sourcePath: string
		sourcePaths?: string[]
		folder: string
		title: string
		language?: string
		encoding?: TxtEncoding
		join?: ImportJoinTarget
		/** 取消信号：中断后工程目录整体回滚（IMP-3/IPC-11） */
		signal?: AbortSignal
		/** 阶段进度回调（IMP-3）：真实阶段名，经 import.progress 事件到达界面 */
		progress?: (stage: 'read' | 'parse' | 'build' | 'copy') => void
	},
	register?: RegisterImported,
) {
	return importProject(options, register)
}

export async function importFileProject(
	options: Parameters<typeof importTxtProject>[0],
	register?: RegisterImported,
) {
	return importProject(options, register)
}

async function importProject(
	options: Parameters<typeof importTxtProject>[0],
	register?: RegisterImported,
) {
	// 取消贯穿四个真实阶段（IMP-3）：读文件 / 解析提取 / 写入工程 / 复制素材。
	const { signal, progress } = options
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	const paths = options.sourcePaths?.length
		? options.sourcePaths
		: [options.sourcePath]
	progress?.('read')
	progress?.('parse')
	const parsedSources: ParsedSource[] = []
	for (const path of paths) {
		const parsed = await parseOneSource(path, options.encoding, signal)
		if (parsed.status !== 'ok') return parsed
		parsedSources.push(parsed.source)
	}
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	const primaryFormat = parsedSources[0].format
	const { structure, volumeOffsets, chapterOffsets } =
		combineStructures(parsedSources)
	if (options.join) {
		try {
			progress?.('build')
			const combinedVolumes = structure.volumes.map((volume) => ({
				title: volume.title,
				chapters: volume.chapters.map((chapter) => ({
					title: chapter.title,
					paragraphs: chapter.paragraphs.map((p) => p.text),
					notes: chapter.notes,
				})),
			}))
			const result = await joinImportedVolumes(
				options,
				parsedSources[0].bytes,
				primaryFormat,
				{
					format: 'markdown',
					metadata: { language: options.language },
					volumes: combinedVolumes,
				},
				register,
			)
			if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
			progress?.('copy')
			return result
		} catch (error) {
			if (error instanceof ImportFailureError)
				return importFailure(primaryFormat, error)
			throw error
		}
	}
	progress?.('build')
	const root = join(options.folder, folderName(options.title))
	// F3b containment: the destination folder is user input, but any symlinked
	// component in its chain — or a pre-planted symlink at the target — must
	// not let the project land outside the canonical destination. The root
	// does not exist yet, so the walk examines the target itself, verifies
	// the nearest existing ancestor and treats the missing tail lexically.
	await assertContainedPath(options.folder, root)

	let project: Project
	try {
		project = await Project.create(root, {
			formatVersion,
			seriesId: 'series',
			title: options.title.trim(),
			volumeIds: [],
		})
	} catch (error) {
		if (isFsError(error, 'EEXIST'))
			return importFailure(
				primaryFormat,
				invalid('project_folder_exists', `该位置已有同名文件夹：${root}`),
			)
		throw error
	}
	try {
		using opened = project
		// 向导可恢复（IMP-1/IPC-11）：工程一旦落盘就标记「尚未核对」，
		// 核对路径的 import.revise 完成时置回 true；中途退出/崩溃都能从
		// readImportWizard 完整还原继续核对。
		await writeWizardState(root, { reviewed: false })
		if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
		const title = options.title.trim()
		const firstEncoding = parsedSources.find((s) => s.encoding)?.encoding
		// 目标语言优先使用向导传入的应用语言，不再盲目猜测原著语言。
		const language = options.language?.trim() || 'zh-CN'
		await writeTxtLayout(opened, structure.volumes, {
			title,
			language,
			signal,
		})
		await opened.writeFile(
			projectFiles.original(
				primaryFormat === 'markdown' ? 'md' : primaryFormat,
			),
			parsedSources[0].bytes,
		)
		if (parsedSources.length > 1) {
			for (const [index, source] of parsedSources.entries()) {
				const ext = source.format === 'markdown' ? 'md' : source.format
				await opened.writeFile(
					`source/originals/${String(index + 1).padStart(2, '0')}-${folderName(fileStem(source.sourcePath))}.${ext}`,
					source.bytes,
				)
			}
		}
		const series = await opened.read(projectFiles.series)
		await opened.write(projectFiles.series, {
			...series,
			volumeIds: structure.volumes.map((volume) => volume.volumeId),
		})
		progress?.('copy')
		if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
		const allIllustrations: StoredIllustration[] = []
		const importFindings: { note: string }[] = []
		let previewRemaining = 120
		for (const [index, source] of parsedSources.entries()) {
			importFindings.push(...source.findings)
			if (!source.book) continue
			const imported = await importIllustrations(
				opened,
				source.bytes,
				source.book,
				{
					idStart: allIllustrations.length,
					volumeOffset: volumeOffsets[index],
					chapterOffset: chapterOffsets[index],
					previewRemaining,
				},
			)
			const withPreviews = imported.illustrations.filter(
				(item) => item.preview !== undefined,
			).length
			previewRemaining = Math.max(0, previewRemaining - withPreviews)
			allIllustrations.push(...imported.illustrations)
			importFindings.push(...imported.findings)
		}
		const allChapters = structure.volumes.flatMap((volume) => volume.chapters)
		const report: WizardReport = {
			formatVersion,
			format: primaryFormat,
			...(firstEncoding ? { encoding: firstEncoding } : {}),
			structure,
			volumeSuggestions: structure.volumes
				.filter((volume) => volume.chapters.length)
				.map((volume) => ({
					title: volume.title,
					firstChapterId: volume.chapters[0].chapterId,
					lastChapterId: volume.chapters[volume.chapters.length - 1].chapterId,
				})),
			check: {
				title,
				language,
				chapterFindings: findingParagraphs(structure).map((finding) => ({
					chapterId: allChapters[0]?.chapterId ?? 'ch0001',
					note: finding.record,
				})),
			},
			illustrations: allIllustrations,
			// 默认选中全部提取出的原书插画，作为人物与设计的核心参考；用户可按需取消不需要的图。
			selectedIllustrations: allIllustrations.map((item) => item.id),
			...(importFindings.length ? { importFindings } : {}),
		}
		await opened.write(projectFiles.importReport, report)
		const result = await readImportWizard(opened)
		await register?.(result.workIds, result.projectDir)
		return result
	} catch (error) {
		// 取消（AbortError）与失败共享同一条回滚路径：撤销半个工程，
		// 然后把中断转成类型化 cancelled 抛给命令层（IMP-3）。
		await rm(root, { recursive: true, force: true })
		if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
		if (error instanceof ImportFailureError)
			return importFailure(primaryFormat, error)
		throw error
	}
}

export async function reviseTxtProject(
	projectDir: string,
	layout: ImportLayout,
	selectedIllustrations?: string[],
	release?: (workIds: string[]) => Promise<void>,
	signal?: AbortSignal,
	visualIdea?: VisualIdea,
) {
	try {
		return await reviseProject(
			projectDir,
			layout,
			selectedIllustrations,
			release,
			signal,
			visualIdea,
		)
	} catch (error) {
		if (error instanceof ImportFailureError) return importFailure('txt', error)
		throw error
	}
}

async function reviseProject(
	projectDir: string,
	layout: ImportLayout,
	selectedIllustrations?: string[],
	release?: (workIds: string[]) => Promise<void>,
	signal?: AbortSignal,
	visualIdea?: VisualIdea,
) {
	// 取消一律转成类型化 cancelled：命令层与界面按 code 识别，不认 DOMException。
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	using project = await Project.open(projectDir)

	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const selected = selectedIllustrations ?? report.selectedIllustrations ?? []
	const illustrations = report.illustrations ?? []
	if (new Set(selected).size !== selected.length)
		throw invalid('invalid_illustration_selection', '插图选择无效')
	const selectedCandidates = selected.map((id) => {
		const candidate = illustrations.find((candidate) => candidate.id === id)
		if (!candidate)
			throw invalid('invalid_illustration_selection', '插图选择无效')
		return candidate
	})
	// 不再限制原书插图选择数量：所有勾选插图都会在准备阶段进入裁切与人物对应。
	// 视觉想法（spec「导入向导的视觉想法」）：输入缺省时沿用报告里的现状
	// （核对中途的恢复不丢已落盘的选择）；给了就以输入为准整份替换。
	// references 里混着两种路径：已入库的工程内路径（恢复向导重新核对时
	// 原样保留）与创作者本机的绝对路径（这里复制进工程）。复制按名单
	// 顺序落 `visual-NN.<ext>`，去掉不再引用的旧 visual-* 文件。
	const ideaInput = visualIdea ?? reportVisualIdea(report)
	const ideaReferences: string[] = []
	// 序号占用按序号而不是完整路径算：visual-01.png 与 visual-01.jpg 共享
	// 序号 01——一个序号一张图，否则移除其中一张后另一张的序号语义就乱了，
	// 名单重跑也不再收敛到同一批文件名。占用先扫目录实物再叠名单里的已
	// 入库路径：上次核对在复制途中中断时多复制/少引用的文件报告里没有
	// 记录，只看报告会把新图盖到它们头上。
	const usedIndices = new Set<number>()
	// 复制开始之前扫一次目录实物：序号占用与复制后的孤儿清理共用同
	// 一份扫描——复制窗口里中断的上一次核对留下的文件既占序号又待
	// 清理，而本次复制新落的文件全部在名单内，晚扫不会改变结论。
	const storedReferences = await readdir(
		join(project.root, 'source/references'),
	).catch((error: unknown) => {
		if (isFsError(error, 'ENOENT', 'ENOTDIR')) return [] as string[]
		throw error
	})
	for (const file of storedReferences) {
		const onDisk = /^visual-(\d+)\.[^.]+$/.exec(file)
		if (onDisk) usedIndices.add(Number(onDisk[1]))
	}
	// 目录里已落盘的 visual-* 文件同样占住序号——上次核对中断留下的
	// 文件报告里没有，不避开它们新图就会盖写/挤占同一序号；复用同一
	// 文件只允许经「已入库路径」分支（创作者原样保留名单里的路径）。
	const allocateIndex = () => {
		let index = 0
		while (usedIndices.has(index + 1)) index++
		usedIndices.add(index + 1)
		return index
	}
	// 去重保序：同一路径（逐字相同或规范化等价的变相写法）只有第一份
	// 是真实上传或保留，多余的出现不再复制——同一张图复制两遍既浪费
	// 空间也让「移除参考图」语义错乱（删掉一行，文件因为另一行还在而
	// 留着）。契约层已经按 uniqueItems 拒收逐字重复的输入，这里是直接
	// 调用路径的同一规则。上传在名单阶段一次读入内存：复制用的是读时
	// 的字节，本机文件在读与写之间被换掉也不会复制进另一张图。
	const hostPaths: string[] = []
	const uploads: { target: string; bytes: Buffer }[] = []
	for (const entry of ideaInput.references) {
		if (hostPaths.some((kept) => sameVisualReference(kept, entry))) continue
		if (isStoredVisualReference(entry)) {
			ideaReferences.push(entry)
			const stored = /^source\/references\/visual-(\d+)\.[^.]+$/.exec(entry)
			if (stored) usedIndices.add(Number(stored[1]))
			continue
		}
		if (!referenceTypes.has(extname(entry).toLowerCase()))
			throw invalid(
				'unsupported_reference_format',
				`不支持的参考图格式：${basename(entry)}`,
			)
		hostPaths.push(entry)
		// 新图落最低的空闲序号：已入库文件占住的序号跳过，同一份输入
		// 名单每次都收敛到同一批文件名，恢复向导重跑不复制第二遍。
		const extension = extname(entry).toLowerCase()
		const target = visualReferencePath(allocateIndex(), extension)
		uploads.push({ target, bytes: await readFile(entry) })
		ideaReferences.push(target)
	}
	if (ideaReferences.length > 50)
		throw invalid('reference_limit', '参考图最多 50 张')
	const volumes = applyLayout(report.structure, layout)
	const ids = await workIds(project)
	if (
		ids.length !==
		(report.layout?.volumes.length ?? report.structure.volumes.length)
	)
		throw invalid('relayout_volume_added', '系列已添加新卷，不能重新划分原文')
	// 取消贯穿核对重写（IMP-3/IPC-11）：每个阶段边界都检查信号。搬开
	// volumes/source/chapters 之前的取消什么都不用恢复；之后的取消走
	// 同一条搬回路径——工程保持重写前的状态，reviewed 不落盘。
	const checkAborted = () => {
		if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	}
	checkAborted()
	for (const candidate of selectedCandidates) {
		const path = `source/references/${candidate.id}.png`
		await project.writeFile(path, await project.readFile(candidate.cachePath))
		checkAborted()
	}
	if (uploads.length)
		await mkdir(join(project.root, 'source/references'), { recursive: true })
	for (const upload of uploads) {
		await writeFile(join(project.root, upload.target), upload.bytes)
		checkAborted()
	}
	const keptReferences = new Set(ideaReferences)
	// 被移出名单的旧 visual-* 参考图删除文件——cropping 输入以报告名单为准，
	// 留下孤儿文件只会占空间（它们从未进过任何画风/人物参考）。扫描以目录
	// 实物为准而不是报告名单：上次核对在复制途中取消/崩溃时，多复制的文件
	// 从未进过报告，按报告清理永远碰不到它们；下一次核对走到这里把上一轮
	// 的孤儿一并清掉，重跑收敛到与名单完全一致的一盘文件。
	for (const file of storedReferences)
		if (
			/^visual-\d+\.[^.]+$/.test(file) &&
			!keptReferences.has(`source/references/${file}`)
		)
			await rm(join(project.root, 'source/references', file), { force: true })
	const settings = {
		...(await firstSettings(project)),
		autoFinalize: layout.autoFinalize,
		confirmFirstChapter: layout.confirmFirstChapter,
	}
	const title = layout.title.trim()
	const staged = ['volumes', 'source/chapters'].map((path) => [
		join(project.root, path),
		join(project.root, `${path}.previous`),
	])
	checkAborted()
	// CON-2 顺序：卷合并丢弃的作品必须在 volumes/source/chapters 搬动
	// 之前就完成释放（blocked + invalidated + 在途加载 settle）。否则
	// 重写窗口里读到一半的播放器加载撞上被搬走的文件，裸 ENOENT 穿过
	// trackPlayerLoad 的 typed-cancelled 折算——作废先于文件交换时，
	// 在途加载的结局只剩两种：落地早于作废的完整释放前数据，或
	// typed cancelled，绝不泄漏文件系统竞态。释放先于重写是安全的：
	// 被作废的加载由 UI 的 latest-wins 生成计数丢掉，可以重试。
	await release?.(ids.slice(volumes.length))
	let swapped = false
	try {
		for (const [path, previous] of staged) {
			await rm(previous, { recursive: true, force: true })
			await rename(path, previous)
		}
		swapped = true
		checkAborted()
		await writeTxtLayout(project, volumes, {
			title,
			language: layout.language,
			workIds: ids,
			settings,
			signal,
		})
		checkAborted()
	} catch (error) {
		// 取消与失败共享同一条搬回路径：只要 volumes/source/chapters 被
		// 搬开过就原样搬回——取消落进这个窗口时，工程内容与核对状态都
		// 跟重写前一致，「取消像什么都没发生」对 revise 同样成立。
		if (swapped)
			for (const [path, previous] of staged) {
				await rm(path, { recursive: true, force: true })
				await rename(previous, path)
			}
		throw error
	}
	for (const [, previous] of staged)
		await rm(previous, { recursive: true, force: true })
	// 复制窗口里中断（取消或崩溃）的孤儿 visual-* 文件在上文已按目录
	// 清理完毕，这里落盘的报告名单因此与磁盘始终一致——重跑核对时
	// 报告里的路径全部真实存在，不存在「引用了却被中断吃掉」的半份
	// 复制。
	const chapters = volumes.flatMap((volume) => volume.chapters)
	const starts = layout.chapters.map((chapter) => chapter.start)
	const next: WizardReport = {
		...report,
		// 旧字段迁移到此为止：合并清单与未分类上传不再写回——画风参考
		// 候选由入选插图副本与 visualIdea 参考图按裁切分类现算（session
		// 的 confirmSeriesStyleReferences），上传统一进 visualIdea.references。
		references: undefined,
		externalReferences: undefined,
		visualIdea: {
			...(ideaInput.styleId ? { styleId: ideaInput.styleId } : {}),
			...(ideaInput.extraStyleText?.trim()
				? { extraStyleText: ideaInput.extraStyleText.trim() }
				: {}),
			references: ideaReferences,
		},
		selectedIllustrations: selected,
		check: {
			title,
			language: layout.language,
			chapterFindings: findingParagraphs(report.structure).map((finding) => ({
				chapterId:
					chapters[
						Math.max(
							starts.findLastIndex((start) => start <= finding.paragraph),
							0,
						)
					]?.chapterId ?? chapters[0].chapterId,
				note: finding.record,
			})),
		},
		layout: { ...layout, title },
	}
	await project.write(projectFiles.importReport, next)
	const series = await project.read(projectFiles.series)
	await project.write(projectFiles.series, {
		...series,
		title,
		volumeIds: volumes.map((volume) => volume.volumeId),
	})
	// 删除的章节/分卷只影响编排顺序与展示内容；把未纳入展示目录的原书片段同步写入
	// SourceIndex，保证后续通读、设定集整理与所有 Agent 始终掌握完整原文。
	await indexOmittedSource(project)
	// writeTxtLayout reuses work ids by volume index, so merging volumes drops
	// the trailing works along with their files — 它们已在文件交换之前
	// 释放完毕（见上方的 CON-2 顺序说明）。
	// 核对完成：wizard 状态落盘，书库不再显示「导入尚未核对」。
	await writeWizardState(project.root, { reviewed: true })
	return readImportWizard(project)
}
