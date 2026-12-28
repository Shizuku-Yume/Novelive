import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { formatLine, withExtraSpeakers } from '@novelive/format/script'
import type { DirectionRequest } from '../../contract/direction'
import {
	type AssetRegistryEntry,
	plannedAssetName,
	resolveInheritedAssetRegistry,
	withStature,
} from '../assets'
import { resolveInheritedBible } from '../bible'
import { type AssetRecord, type DomainProject, isFsError } from '../project'
import { nameplateRules } from '../publication'
import { digest, invalid } from '../rework'
import { readChapterScripts } from '../script'
import { effectiveWork, preferences } from '../settings'
import { select, snapshot } from './timeline'

export async function directionMedia(
	project: DomainProject,
	entry: AssetRegistryEntry,
	record?: AssetRecord,
) {
	if (
		entry.status !== 'drawn' ||
		(record && (!record.currentContent || record.status !== 'drawn')) ||
		!(await project.exists(entry.path))
	)
		return null
	try {
		const file = await stat(join(project.root, entry.path))
		if (!file.isFile() || !file.size) return null
		return [
			record?.revision,
			record?.currentContent?.contentId,
			file.size,
			file.mtimeMs,
		]
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return null
		throw error
	}
}

export async function directionContext(
	project: DomainProject,
	input: DirectionRequest,
) {
	const {
		workId,
		chapterId,
		baseRevision,
		sceneId,
		fromLineId,
		toLineId,
		scenes,
	} = input
	const record = project.store.getChapter(workId, chapterId)
	if (!record || record.revision !== baseRevision)
		invalid('章节修订已改变，请从当前剧本重新提案。')
	const { volumeId } = record
	const scope = { level: 'work' as const, workId, volumeId }
	const [work, { chapter, scenes: saved }, { registry }, bible] =
		await Promise.all([
			project.read(projectFiles.work(volumeId, workId)),
			readChapterScripts(project, record),
			resolveInheritedAssetRegistry(project, scope),
			resolveInheritedBible(project, scope),
		])
	const { language, settings } = effectiveWork(
		work,
		preferences(project, workId),
	)
	const speakers = withExtraSpeakers(
		nameplateRules(project, workId, bible).speakerNames(chapterId),
		saved.flatMap((s) => s.parsed),
		(id) => plannedAssetName(project, workId, id),
	)
	const assets = withStature(registry.entries, bible.character)
	const records = new Map(
		project.store.listAssets(workId).map((a) => [a.assetId, a]),
	)
	const media = await Promise.all(
		assets.map(async (entry, i) => {
			const media = await directionMedia(project, entry, records.get(entry.id))
			if (!media) assets[i] = { ...entry, status: 'pending' }
			return media
		}),
	)
	if (project.store.getChapter(workId, chapterId)?.revision !== baseRevision)
		invalid('章节修订已改变，请从当前剧本重新提案。')
	const selection = select(input, {
		paragraphIds: chapter.paragraphIds,
		assets,
		customMarks: Object.keys(settings.customMarks),
		speakers: Object.keys(speakers),
	})
	const { frames, lines, from, to } = selection
	const first = frames.indexOf(lines[from]),
		last = frames.indexOf(lines[to])
	const rules = [
		...settings.rules,
		...(settings.chapterRules[chapterId] ?? []),
		...project.store
			.listRoleRules(workId, { role: 'director', chapterId, enabledOnly: true })
			.map((r) => r.text),
	]
	const constraints = { language, requirements: settings.requirements, rules }
	const basis = digest([
		workId,
		chapterId,
		baseRevision,
		sceneId,
		fromLineId,
		toLineId,
		scenes.map((s) => [s.sceneId, s.sourceIds, s.nvs]),
		chapter,
		saved.map((s) => s.source),
		assets,
		media,
		speakers,
		constraints,
		settings.customMarks,
	])
	return {
		basis,
		selection,
		saved,
		volumeId,
		prompt() {
			return JSON.stringify({
				instruction: input.instruction,
				sceneId,
				fromLineId,
				toLineId,
				title: chapter.title,
				...constraints,
				speakers,
				assets: assets
					.filter((a) => a.status === 'drawn')
					.map(({ id, type, depicts }) => {
						const meta = records.get(id)?.metadata
						return {
							id,
							type,
							depicts,
							name: meta?.name,
							description:
								typeof meta?.description === 'string'
									? meta.description.slice(0, 180)
									: undefined,
						}
					}),
				lines: frames.slice(Math.max(first - 2, 0), last + 3).map((f) => ({
					sceneId: f.sceneId,
					lineId: f.lineId,
					selected:
						f.sceneId === sceneId &&
						f.line.line >= lines[from].line.line &&
						f.line.line <= lines[to].line.line,
					text: formatLine(f.line),
					actions: f.actions.map(formatLine),
					inherited: snapshot(f.inherited),
					stage: snapshot(f.stage),
				})),
			})
		},
	}
}
