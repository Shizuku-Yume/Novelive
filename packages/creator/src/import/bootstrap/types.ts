import type { ImportReport } from '@novelive/format/model'
import type { ExtractedBook, ImportJoinTarget } from '../../contract/import'
import type { CreationDefaults, WorkflowStepDto } from '../../contract/settings'
import type { TxtEncoding, TxtStructure } from '../../infra/import'
import type {
	StoredIllustration,
	WizardIllustration,
} from '../wizard/illustrations'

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

export type VisualIdeaUploadKind = 'character' | 'style' | 'mono'

export type VisualIdeaUploadClassification = {
	style: string[]
	character: string[]
	mono: string[]
}
export type IllustrationCropIndex = {
	illustrations: readonly {
		id: string
		colorMode: 'color' | 'mono'
		sightings: readonly unknown[]
	}[]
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

export interface ImportProjectOptions {
	parsedSources?: ParsedSource[]
	seriesId?: string
	readingOrder?: number
	creation?: CreationDefaults
	defaults?: CreationDefaults
	presets?: { name: string; steps: WorkflowStepDto[] }[]
	visualIdea?: VisualIdea
	participatesInAdaptation?: boolean
	sourcePath: string
	sourcePaths?: string[]
	folder: string
	/** 工程名；新建系列时是系列名。 */
	title: string
	/** 本书的名字，和工程名不同时才需要。 */
	workTitle?: string
	language?: string
	encoding?: TxtEncoding
	join?: ImportJoinTarget
	/** 取消信号：中断后工程目录整体回滚（IMP-3/IPC-11） */
	signal?: AbortSignal
	/** 阶段进度回调（IMP-3）：真实阶段名，经 import.progress 事件到达界面 */
	progress?: (stage: 'read' | 'parse' | 'build' | 'copy') => void
}

export type ParsedSource = {
	sourcePath: string
	format: ImportWizardView['format']
	bytes: Buffer
	encoding?: TxtEncoding
	book?: ExtractedBook
	structure: TxtStructure
	findings: { note: string }[]
}
