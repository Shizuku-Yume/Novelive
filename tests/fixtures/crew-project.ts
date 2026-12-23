import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import {
	createPresetWorkflowSteps,
	type WorkflowPresetName,
} from '../../packages/creator/src/crew'
import { DomainProject } from '../../packages/creator/src/domain'
import {
	indexImportedSource,
	sourceImportId,
} from '../../packages/creator/src/domain/source'
import {
	decodeTxt,
	extractMarkdown,
	parseTxt,
} from '../../packages/creator/src/infra/import'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '../../packages/format/src/model'

/** 从一份 TXT 或 Markdown 原文建好单卷工程，附制片与资料员的会话。 */
export async function createCrewProject(input: {
	sourcePath: string
	folder: string
	projectDirName: string
	title?: string
	workId?: string
	preset?: WorkflowPresetName
}) {
	const { sourcePath, folder, projectDirName, preset = 'default' } = input
	const bytes = await readFile(sourcePath)
	const extension = extname(sourcePath)
	const title = input.title ?? basename(sourcePath, extension)
	const workId = input.workId ?? randomUUID()
	const volumeId = 'v0001'
	const format = extension === '.md' ? ('md' as const) : ('txt' as const)
	const parsed =
		format === 'md'
			? extractMarkdown(bytes).book.volumes.flatMap((v) => v.chapters)
			: parseTxt(decodeTxt(bytes).text).volumes.flatMap((v) =>
					v.chapters.map((c) => ({
						...c,
						paragraphs: c.paragraphs.map((p) => p.text),
					})),
				)
	const chapters = parsed.map(({ title, paragraphs, notes }, i) => ({
		chapterId: `ch${String(i + 1).padStart(4, '0')}`,
		title,
		line: i + 1,
		paragraphs: paragraphs.map((text, n) => ({
			id: `p${String(n + 1).padStart(4, '0')}`,
			text,
		})),
		notes: [...notes],
	}))

	await mkdir(folder, { recursive: true })
	const projectRoot = join(folder, projectDirName)
	const project = await DomainProject.create(projectRoot, {
		formatVersion,
		seriesId: `series-${randomUUID()}`,
		title,
		volumeIds: [volumeId],
	})
	await project.writeFile(projectFiles.original(format), bytes)
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title,
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		formatVersion,
		workId,
		title,
		chapterIds: chapters.map((c) => c.chapterId),
		version: 0,
		minReaderVersion: 1,
		appVersion: '0.1.0',
		language: 'zh-CN',
		settings: defaultWorkSettings(),
	})
	project.store.upsertWork({
		workId,
		volumeId,
		title,
		metadata: {
			sourceFormat: format,
			chapterCount: chapters.length,
			volumeCount: 1,
			preset,
		},
	})
	for (const [
		i,
		{ chapterId, title, paragraphs, notes },
	] of chapters.entries()) {
		const lines = (items: string[], gap: string) =>
			items.join(gap) + (items.length ? '\n' : '')
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			lines(
				paragraphs.map((p) => p.text),
				'\n\n',
			),
		)
		await project.writeFile(
			projectFiles.chapterNotes(chapterId),
			lines(notes, '\n'),
		)
		await project.write(projectFiles.chapter({ volumeId, workId, chapterId }), {
			formatVersion,
			chapterId,
			title,
			sceneIds: [],
			paragraphIds: paragraphs.map((p) => p.id),
			cg: [],
		})
		project.store.upsertChapter({
			workId,
			chapterId,
			volumeId,
			title,
			seq: i + 1,
		})
	}
	indexImportedSource(project.database, [{ volumeId, workId, chapters }])
	project.store.upsertWorkflowPlan({
		workId,
		scopeKind: 'work',
		scopeId: workId,
		steps: createPresetWorkflowSteps(preset),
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
	return {
		project,
		projectRoot,
		workId,
		volumeId,
		title,
		format,
		producerSession,
		archivistSession,
	}
}
