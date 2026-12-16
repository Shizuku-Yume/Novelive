import type { DatabaseSync } from 'node:sqlite'
import { ProjectStore, type WorkflowStep } from '../../domain/project'
import { sourceImportId } from '../../domain/source'

const FORMAT_LABELS: Record<string, string> = {
	txt: 'TXT 文本',
	epub: 'EPUB 电子书',
	md: 'Markdown 文档',
	markdown: 'Markdown 文档',
	docx: 'Word 文档 (.docx)',
	pdf: 'PDF 文档',
}

export interface SeedImportedWorkInput {
	workId: string
	volumeId: string
	title: string
	chapters: readonly { chapterId: string; title: string }[]
	sourceFormat?: string
	volumeCount?: number
	illustrationCount?: number
	preset?: string
	/** Evaluated workflow steps, produced by the caller (`createPresetWorkflowSteps`). */
	workflowSteps: readonly WorkflowStep[]
}

export function seedImportedWorkInDomainDb(
	database: DatabaseSync,
	input: SeedImportedWorkInput,
): void {
	const store = new ProjectStore(database)
	const preset = input.preset ?? 'default'
	const existingWork = store.getWork(input.workId)
	const normalizedFormat =
		input.sourceFormat === 'markdown' ? 'md' : input.sourceFormat

	store.upsertWork({
		workId: input.workId,
		volumeId: input.volumeId,
		title: input.title,
		status: existingWork?.status ?? 'idle',
		metadata: {
			...existingWork?.metadata,
			...(normalizedFormat ? { sourceFormat: normalizedFormat } : {}),
			chapterCount: input.chapters.length,
			...(input.volumeCount !== undefined
				? { volumeCount: input.volumeCount }
				: {}),
			preset,
			...(input.illustrationCount && input.illustrationCount > 0
				? { illustrationCount: input.illustrationCount }
				: {}),
		},
	})

	for (const [index, chapter] of input.chapters.entries()) {
		store.upsertChapter({
			workId: input.workId,
			chapterId: chapter.chapterId,
			volumeId: input.volumeId,
			title: chapter.title,
			seq: index + 1,
			status: 'pending',
			published: false,
		})
	}

	if (!store.getWorkflowPlan(input.workId, 'work', input.workId)) {
		store.upsertWorkflowPlan({
			workId: input.workId,
			scopeKind: 'work',
			scopeId: input.workId,
			steps: [...input.workflowSteps],
			updatedBy: 'pipeline',
		})
	}

	let producerSession = store.findSessionByAnchor(
		input.workId,
		'producer',
		'work',
		input.workId,
	)
	if (!producerSession) {
		producerSession = store.createSession({
			workId: input.workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: input.workId,
			title: '制片主线',
			status: 'idle',
			origin: 'user',
		})
		const formatLabel = normalizedFormat
			? (FORMAT_LABELS[normalizedFormat] ?? normalizedFormat.toUpperCase())
			: '原文'
		const volumeCount = input.volumeCount ?? 1
		const chapterCount = input.chapters.length
		const illustrationCount = input.illustrationCount ?? 0
		store.appendSessionEntry({
			sessionId: producerSession.sessionId,
			kind: 'card',
			actor: 'system',
			focus: null,
			content: {
				format: 'ui-card-v1',
				card: {
					kind: 'sync_notice',
					status: 'success',
					title: '原文导入完成，作品已创建',
					summary: `《${input.title}》已导入 ${volumeCount} 卷、共 ${chapterCount} 章${
						illustrationCount > 0 ? `，检测到 ${illustrationCount} 处插图` : ''
					}。制作流程已按「${
						preset === 'full_auto'
							? '全自动'
							: preset === 'default'
								? '默认'
								: preset === 'refined'
									? '精修'
									: preset
					}」预设就绪，可以从卷大纲与资料整理开始制作。`,
					fields: [
						{ label: '原文格式', value: formatLabel },
						{ label: '卷数', value: String(volumeCount) },
						{ label: '章节数', value: String(chapterCount) },
						...(illustrationCount > 0
							? [{ label: '插图', value: `${illustrationCount} 处` }]
							: []),
					],
				},
			},
		})
	}

	const importId = sourceImportId(database, input.workId)
	if (
		!store.findSessionByAnchor(input.workId, 'archivist', 'import', importId)
	) {
		store.createSession({
			workId: input.workId,
			role: 'archivist',
			anchorKind: 'import',
			anchorId: importId,
			title: '资料员 · 原文导入与目录核对',
			status: 'idle',
			origin: 'pipeline',
		})
	}
}
