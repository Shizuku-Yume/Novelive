import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { isFsError } from '../../fs-error'
import type { TxtStructure } from '../../infra/import'
import { hasWorkStartedProduction, type Project } from '../../project'

/** 导入向导的持久状态（可恢复向导 / 未核对标记共用） */
export type WizardState = {
	/** 核对是否完成：import.file 落盘为 false，核对路径的 import.revise 置 true。 */
	reviewed: boolean
}

function wizardStatePath(root: string) {
	return join(root, '.novelive', 'import-wizard.json')
}

export async function readWizardState(
	root: string,
): Promise<WizardState | undefined> {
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

export async function writeWizardState(root: string, state: WizardState) {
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
	return !hasWorkStartedProduction(project.database, workId)
}

export async function workIds(project: Project) {
	const series = await project.read(projectFiles.series)
	return Promise.all(
		series.volumeIds.map(
			async (volumeId) =>
				(await project.read(projectFiles.volume(volumeId))).workIds[0],
		),
	)
}

export async function firstSettings(project: Project) {
	const series = await project.read(projectFiles.series)
	const volumeId = series.volumeIds[0]
	const [workId] = (await project.read(projectFiles.volume(volumeId))).workIds
	return (await project.read(projectFiles.work(volumeId, workId))).settings
}

export function originals(structure: TxtStructure) {
	let start = 0
	return structure.volumes.flatMap((volume) =>
		volume.chapters.map((chapter) => {
			const item = { chapter, start }
			start += chapter.paragraphs.length
			return item
		}),
	)
}

export function findingParagraphs(structure: TxtStructure) {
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
