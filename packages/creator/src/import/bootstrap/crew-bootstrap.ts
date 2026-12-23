import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { persistUiCard, type UiCard } from '../../agent-runtime'
import {
	type CrewConfigLike,
	resolveCrewRoleModel,
	WORKFLOW_PRESETS,
	type WorkflowPresetName,
} from '../../crew'
import {
	assertProjectPathContained,
	type CrewRole,
	DocxImportError,
	DomainProject,
	DomainProjectError,
	EpubImportError,
	type ImportSourceResult,
	importSourceIntoProject,
	isFsError,
	MarkdownImportError,
	type OriginalExtension,
	PdfImportError,
	type SessionRecord,
	type SourceFormat,
	type TxtEncoding,
	TxtEncodingError,
	type WorkflowPlanRecord,
	type WorkflowStep,
} from '../../domain/project'
import { sourceImportId } from '../../domain/source'
import { seedImportedWorkInDomainDb } from '../../project'
import {
	detectSourceFormat,
	fileStem,
	folderName,
	volumeTitleOr,
} from './sources'

const SUPPORTED_FORMATS: readonly SourceFormat[] = [
	'txt',
	'epub',
	'md',
	'markdown',
	'docx',
	'pdf',
]

const FORMAT_LABELS: Record<OriginalExtension, string> = {
	txt: 'TXT 文本',
	epub: 'EPUB 电子书',
	md: 'Markdown 文档',
	docx: 'Word 文档',
	pdf: 'PDF 文档',
}

const PARSE_ERROR_MESSAGES: Record<string, string> = {
	invalid_epub: '无法读取这份 EPUB，文件可能已损坏。',
	epub_encrypted: '无法导入，这份 EPUB 有加密保护。',
	epub_limit_exceeded: '这份 EPUB 太大或太复杂，无法导入。',
	epub_doctype: '这份 EPUB 的格式不受支持，无法导入。',
	epub_no_text: '这份 EPUB 里没有可导入的正文。',
	invalid_docx: '无法读取这份 DOCX，文件可能已损坏。',
	missing_document: '这份 DOCX 缺少正文，无法导入。',
	invalid_xml: '无法读取这份文件，内容结构不完整。',
	docx_doctype: '这份 DOCX 的格式不受支持，无法导入。',
	no_extractable_text: '这份文件里没有可提取的正文。',
	invalid_pdf: '无法读取这份 PDF，文件可能已损坏。',
	markdown_encoding: '无法按所选编码读取这份 Markdown，请换一种编码后重试。',
	no_body_text: '这份文件里没有可导入的正文。',
	txt_encoding_unknown: '无法识别这份文本文件的编码，请在导入时手动选择编码。',
	txt_decoding_failed: '无法按所选编码读取这份文本文件，请换一种编码后重试。',
}

const GENERIC_PARSE_MESSAGE = '解析原文文件时出现问题，请确认文件完整后重试。'
const FOLDER_EXISTS_MESSAGE =
	'无法创建工程文件夹，同名文件或文件夹已存在，请换一个位置或作品名。'

export interface BootstrapModelIssue {
	role: CrewRole | 'image'
	severity: 'error' | 'warning'
	title: string
	message: string
	actionLabel: string
	redirectTarget: 'settings.models'
	canSkipSupervisor?: boolean
}

export interface BootstrapModelCheckResult {
	ready: boolean
	blockingIssues: BootstrapModelIssue[]
	warnings: BootstrapModelIssue[]
	summary: string
	redirectTarget?: 'settings.models'
}

function hasConfiguredImageModel(config: CrewConfigLike): boolean {
	const providers = config.providers ?? []
	const assigned = config.assignments?.image
	if (assigned) {
		const provider = providers.find((item) => item.id === assigned.providerId)
		const model = provider?.models.find((item) => item.id === assigned.modelId)
		if (provider && model?.kind === 'image' && provider.baseUrl.trim()) {
			return true
		}
	}
	return providers.some(
		(provider) =>
			Boolean(provider.baseUrl.trim()) &&
			provider.models.some((model) => model.kind === 'image'),
	)
}

export function checkBootstrapModelReadiness(
	config: CrewConfigLike | undefined,
	options?: { requireImageModel?: boolean; skipArtSupervisor?: boolean },
): BootstrapModelCheckResult {
	const effective: CrewConfigLike = config ?? {}
	const blockingIssues: BootstrapModelIssue[] = []
	const warnings: BootstrapModelIssue[] = []

	const producer = resolveCrewRoleModel(effective, 'producer')
	if (
		!producer.ok ||
		producer.source === 'unassigned' ||
		!producer.resolved.model.trim() ||
		!producer.resolved.baseUrl.trim()
	) {
		blockingIssues.push({
			role: 'producer',
			severity: 'error',
			title: '尚未配置主文本模型',
			message:
				'制片统筹与资料整理、编剧等环节都依赖主文本模型。请前往「设置 → 模型」配置主模型后再创建作品。',
			actionLabel: '前往模型设置',
			redirectTarget: 'settings.models',
		})
	}

	if (
		options?.requireImageModel !== false &&
		!hasConfiguredImageModel(effective)
	) {
		blockingIssues.push({
			role: 'image',
			severity: 'error',
			title: '尚未配置图像模型',
			message:
				'角色立绘、场景与章节插画都需要图像模型。请前往「设置 → 模型」配置图像模型后再创建作品。',
			actionLabel: '前往模型设置',
			redirectTarget: 'settings.models',
		})
	}

	if (!options?.skipArtSupervisor) {
		const supervisor = resolveCrewRoleModel(effective, 'art_supervisor')
		if (!supervisor.ok) {
			warnings.push({
				role: 'art_supervisor',
				severity: 'warning',
				title: '美术监修缺少视觉模型',
				message: supervisor.userMessage,
				actionLabel: '前往模型设置',
				redirectTarget: 'settings.models',
				canSkipSupervisor: true,
			})
		}
	}

	const ready = blockingIssues.length === 0
	let summary: string
	if (!ready) {
		summary = `创建作品前需要先完成模型配置：${blockingIssues
			.map((issue) => issue.title)
			.join('、')}。请前往「设置 → 模型」完成配置后再试。`
	} else if (warnings.length > 0) {
		summary = `模型配置基本就绪，但${warnings
			.map((issue) => issue.title)
			.join(
				'、',
			)}。可以继续创建作品，稍后前往「设置 → 模型」配置视觉模型，或在本作品中跳过美术监修。`
	} else {
		summary = '模型配置已就绪，可以开始创建作品。'
	}

	return {
		ready,
		blockingIssues,
		warnings,
		summary,
		...(blockingIssues.length > 0
			? { redirectTarget: 'settings.models' as const }
			: {}),
	}
}

export interface BootstrapCrewProjectInput {
	sourcePath?: string
	sourceBytes?: Uint8Array
	format?: SourceFormat
	fileName?: string
	folder: string
	projectDirName?: string
	title?: string
	workId?: string
	language?: string
	encoding?: TxtEncoding
	preset?: WorkflowPresetName
	config?: CrewConfigLike
	skipModelCheck?: boolean
	requireImageModel?: boolean
	skipArtSupervisor?: boolean
	signal?: AbortSignal
}

export type BootstrapCrewProjectResult =
	| {
			ok: true
			project: DomainProject
			projectRoot: string
			workId: string
			volumeId: string
			title: string
			format: OriginalExtension
			importResult: Extract<ImportSourceResult, { status: 'ready' }>
			workflowPlan: WorkflowPlanRecord
			producerSession: SessionRecord
			archivistSession: SessionRecord
			modelCheck?: BootstrapModelCheckResult
	  }
	| {
			ok: false
			reason: 'models_not_configured'
			userMessage: string
			modelCheck: BootstrapModelCheckResult
	  }
	| {
			ok: false
			reason:
				| 'unsupported_format'
				| 'unsupported_pdf'
				| 'cancelled'
				| 'folder_exists'
				| 'read_failed'
				| 'parse_failed'
			userMessage: string
	  }

function cancelledResult(): BootstrapCrewProjectResult {
	return { ok: false, reason: 'cancelled', userMessage: '已取消创建。' }
}

function localizeParseError(error: unknown): string {
	const code =
		error instanceof EpubImportError ||
		error instanceof DocxImportError ||
		error instanceof PdfImportError ||
		error instanceof MarkdownImportError ||
		error instanceof TxtEncodingError
			? error.code
			: undefined
	return (code && PARSE_ERROR_MESSAGES[code]) || GENERIC_PARSE_MESSAGE
}

function presetSteps(preset: WorkflowPresetName): WorkflowStep[] {
	return WORKFLOW_PRESETS[preset].map((item) => ({
		stepId: item.id,
		role: item.role,
		enabled: item.enabled,
		gate: item.gate,
		...(item.maxRetries !== undefined ? { maxRetries: item.maxRetries } : {}),
		options: {
			label: item.label,
			...(item.maxReviewRounds !== undefined
				? { maxReviewRounds: item.maxReviewRounds }
				: {}),
		},
	}))
}

export async function bootstrapCrewProject(
	input: BootstrapCrewProjectInput,
): Promise<BootstrapCrewProjectResult> {
	if (input.signal?.aborted) return cancelledResult()

	let modelCheck: BootstrapModelCheckResult | undefined
	if (!input.skipModelCheck && input.config) {
		modelCheck = checkBootstrapModelReadiness(input.config, {
			requireImageModel: input.requireImageModel,
			skipArtSupervisor: input.skipArtSupervisor,
		})
		if (!modelCheck.ready) {
			return {
				ok: false,
				reason: 'models_not_configured',
				userMessage: modelCheck.summary,
				modelCheck,
			}
		}
	}

	// 解析格式并读入原文字节。
	const format: SourceFormat | undefined =
		input.format ??
		(input.sourcePath ? detectSourceFormat(input.sourcePath) : undefined)
	if (!format || !SUPPORTED_FORMATS.includes(format)) {
		return {
			ok: false,
			reason: 'unsupported_format',
			userMessage:
				'无法导入这种格式的文件，请使用 TXT、EPUB、Markdown、DOCX 或 PDF 格式的原文。',
		}
	}

	let bytes: Uint8Array
	if (input.sourceBytes) {
		bytes = input.sourceBytes
	} else if (input.sourcePath) {
		try {
			bytes = await readFile(input.sourcePath)
		} catch {
			return {
				ok: false,
				reason: 'read_failed',
				userMessage: '无法读取所选原文文件，请确认文件存在且有读取权限后重试。',
			}
		}
	} else {
		return {
			ok: false,
			reason: 'read_failed',
			userMessage: '未选择要导入的原文文件。',
		}
	}

	if (input.signal?.aborted) return cancelledResult()

	// 推导作品标题与安全的工程文件夹名，并约束在目标父目录内。
	const stem = input.fileName
		? fileStem(input.fileName)
		: input.sourcePath
			? fileStem(input.sourcePath)
			: ''
	const title = input.title?.trim() || stem || '未命名作品'
	const dirName = folderName(input.projectDirName ?? title)

	await mkdir(input.folder, { recursive: true })
	let projectRoot: string
	try {
		projectRoot = await assertProjectPathContained(
			input.folder,
			dirName,
			'write',
		)
	} catch (error) {
		if (error instanceof DomainProjectError) {
			return {
				ok: false,
				reason: 'folder_exists',
				userMessage: FOLDER_EXISTS_MESSAGE,
			}
		}
		throw error
	}

	try {
		await lstat(projectRoot)
		return {
			ok: false,
			reason: 'folder_exists',
			userMessage: FOLDER_EXISTS_MESSAGE,
		}
	} catch (error) {
		if (!isFsError(error, 'ENOENT', 'ENOTDIR')) throw error
	}

	const workId = input.workId ?? randomUUID()
	const preset: WorkflowPresetName = input.preset ?? 'default'
	const seriesId = `series-${randomUUID()}`

	let project: DomainProject | undefined
	let created = false
	const cleanup = async () => {
		if (!created) return
		created = false
		try {
			project?.close()
		} catch {
			// 清理尽力而为，不能因为关闭失败而遗留目录。
		}
		project = undefined
		await rm(projectRoot, { recursive: true, force: true })
	}

	try {
		project = await DomainProject.create(projectRoot, {
			formatVersion,
			seriesId,
			title,
			volumeIds: [],
		})
		created = true

		// 写章节和建立原文索引会按同一卷号两次取值，必须复用首次分配的作品。
		const owners: Record<string, string> = {}
		let importResult: ImportSourceResult
		try {
			importResult = await importSourceIntoProject(project, {
				format,
				bytes,
				encoding: input.encoding,
				workForVolume(volumeId, index) {
					owners[volumeId] ??= index === 0 ? workId : randomUUID()
					return owners[volumeId]
				},
				workId,
				title,
			})
		} catch (error) {
			const userMessage = localizeParseError(error)
			await cleanup()
			return { ok: false, reason: 'parse_failed', userMessage }
		}

		if (importResult.status === 'unsupported') {
			await cleanup()
			return {
				ok: false,
				reason: 'unsupported_pdf',
				userMessage:
					'该 PDF 未包含可提取的正文文本，请先进行文字识别或改用其他格式导入。',
			}
		}

		if (input.signal?.aborted) {
			await cleanup()
			return cancelledResult()
		}

		const readyResult = importResult
		const volumes = readyResult.volumes
		const volumeIds = volumes.map((volume) => volume.volumeId)
		const firstVolumeId = volumeIds[0] ?? 'v0001'
		const chapterCount = readyResult.chapters.length
		const illustrationCount = readyResult.illustrations.length

		// 重写 series.json 为真实的卷清单，并落盘每卷 volume.json 与作品 work.json。
		await project.write(projectFiles.series, {
			formatVersion,
			seriesId,
			title,
			volumeIds,
		})
		for (const volume of volumes) {
			const owner = owners[volume.volumeId]
			await project.write(projectFiles.volume(volume.volumeId), {
				formatVersion,
				volumeId: volume.volumeId,
				title: volumeTitleOr(volume, volumes.length, title),
				workIds: [owner],
			})
			if (owner !== workId)
				seedImportedWorkInDomainDb(project.database, {
					workId: owner,
					volumeId: volume.volumeId,
					title,
					chapters: volume.chapters,
					sourceFormat: readyResult.format,
					volumeCount: volumeIds.length,
					preset,
					workflowSteps: presetSteps(preset),
				})
			await project.write(projectFiles.work(volume.volumeId, owner), {
				formatVersion,
				workId: owner,
				title,
				chapterIds: volume.chapters.map((chapter) => chapter.chapterId),
				version: 0,
				minReaderVersion: 1,
				appVersion: '0.1.0',
				language: input.language ?? 'zh-CN',
				settings: defaultWorkSettings(),
			})
		}

		// 落盘每章 chapter.json：段落 id 与导入时写入正文的顺序一致（p0001 起），
		// 场景与 CG 清单初始为空，后续由编剧/导演流程回填。
		for (const chapter of readyResult.chapters) {
			await project.write(
				projectFiles.chapter({
					volumeId: chapter.volumeId,
					workId: owners[chapter.volumeId],
					chapterId: chapter.chapterId,
				}),
				{
					formatVersion,
					chapterId: chapter.chapterId,
					title: chapter.title,
					sceneIds: [],
					paragraphIds: Array.from(
						{ length: chapter.paragraphCount },
						(_, index) => `p${String(index + 1).padStart(4, '0')}`,
					),
					cg: [],
				},
			)
		}

		// 作品元数据记录来源格式与规模，供作品卡与后续排产使用。
		const workRecord = project.store.getWork(workId)
		project.store.upsertWork({
			workId,
			volumeId: firstVolumeId,
			title,
			metadata: {
				...workRecord?.metadata,
				sourceFormat: readyResult.format,
				chapterCount: volumes[0].chapters.length,
				volumeCount: volumeIds.length,
				preset,
				...(illustrationCount > 0 ? { illustrationCount } : {}),
			},
		})

		const workflowPlan = project.store.upsertWorkflowPlan({
			workId,
			scopeKind: 'work',
			scopeId: workId,
			steps: presetSteps(preset),
			updatedBy: 'pipeline',
		})

		const producerSession = project.store.createSession({
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
			title: '制片主线',
			status: 'idle',
			origin: 'user',
		})
		const archivistSession = project.store.createSession({
			workId,
			role: 'archivist',
			anchorKind: 'import',
			anchorId: sourceImportId(project.database, workId),
			title: '资料员 · 原文导入与目录核对',
			status: 'idle',
			origin: 'pipeline',
		})

		const welcomeCard: UiCard = {
			kind: 'sync_notice',
			status: 'success',
			title: '原文导入完成，作品已创建',
			summary: `《${title}》已导入 ${volumeIds.length} 卷、共 ${chapterCount} 章${
				illustrationCount > 0 ? `，检测到 ${illustrationCount} 处插图` : ''
			}。制作流程已按「${
				preset === 'full_auto' ? '全自动' : '默认'
			}」预设就绪，可以从卷大纲与资料整理开始制作。`,
			fields: [
				{ label: '原文格式', value: FORMAT_LABELS[readyResult.format] },
				{ label: '卷数', value: String(volumeIds.length) },
				{ label: '章节数', value: String(chapterCount) },
				...(illustrationCount > 0
					? [{ label: '插图', value: `${illustrationCount} 处` }]
					: []),
			],
		}
		persistUiCard(project, producerSession.sessionId, welcomeCard)

		return {
			ok: true,
			project,
			projectRoot,
			workId,
			volumeId: firstVolumeId,
			title,
			format: readyResult.format,
			importResult: readyResult,
			workflowPlan,
			producerSession,
			archivistSession,
			...(modelCheck ? { modelCheck } : {}),
		}
	} catch (error) {
		await cleanup()
		throw error
	}
}
