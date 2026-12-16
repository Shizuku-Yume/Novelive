import { isDeepStrictEqual } from 'node:util'
import { projectFiles, type WorkSettings } from '@novelive/format/model'
import type { CommandInput, CommandOutput } from '../../contract'
import {
	contentRevision,
	ProjectStore,
	withResourceLock,
	writeAuditedFile,
} from '../../domain/project'
import type { Project } from '../../project'

function settingsVersion(project: Project, workId: string) {
	const work = project.database
		.prepare('SELECT revision FROM work WHERE work_id = ?')
		.get(workId)
	if (!work) throw { code: 'not_found', message: '工程中找不到这部作品。' }
	return Number(work.revision)
}

export function settingsRevision(
	project: Project,
	workId: string,
	settings: WorkSettings,
) {
	return contentRevision([settingsVersion(project, workId), settings])
}

function chapterRules(settings: WorkSettings, chapterId: string) {
	return Object.hasOwn(settings.chapterRules, chapterId)
		? settings.chapterRules[chapterId]
		: []
}

export interface CapturedChapterRules {
	revision: string
	chapterRules: string[]
	workRules: string[]
}

export async function captureChapterRules(
	project: Project,
	volumeId: string,
	workId: string,
	chapterId: string,
): Promise<CapturedChapterRules> {
	return withResourceLock(project, `settings:${workId}`, async () => {
		const { settings, chapterIds } = await project.read(
			projectFiles.work(volumeId, workId),
		)
		if (!chapterIds.includes(chapterId))
			throw { code: 'not_found', message: '作品中找不到这一章。' }
		return {
			revision: settingsRevision(project, workId, settings),
			// Rules are prose. Keep both scopes so consumers can honor priority without guessing conflicts.
			chapterRules: [...chapterRules(settings, chapterId)],
			workRules: [...settings.rules],
		}
	})
}

export function saveRules(
	project: Project,
	volumeId: string,
	input: CommandInput<'editor.saveRules'>,
): Promise<CommandOutput<'editor.saveRules'>> {
	return withResourceLock(project, `settings:${input.workId}`, async () => {
		const { workId, target, expectedRevision, previous, next } = input
		const file = projectFiles.work(volumeId, workId)
		const work = await project.read(file)
		const version = settingsVersion(project, workId)
		const revision = contentRevision([version, work.settings])
		const chapterId = target.scope === 'chapter' ? target.chapterId : undefined
		if (chapterId !== undefined && !work.chapterIds.includes(chapterId))
			throw { code: 'not_found', message: '作品中找不到这一章。' }
		const current =
			chapterId === undefined
				? work.settings.rules
				: chapterRules(work.settings, chapterId)
		if (revision !== expectedRevision || !isDeepStrictEqual(current, previous))
			throw { code: 'stale_revision', message: '规则已改变，请刷新后重试。' }
		if (isDeepStrictEqual(current, next)) return { revision, rules: current }

		const settings = { ...work.settings }
		if (chapterId === undefined) {
			settings.rules = next
		} else {
			settings.chapterRules = { ...settings.chapterRules }
			if (next.length) settings.chapterRules[chapterId] = next
			else delete settings.chapterRules[chapterId]
		}
		await writeAuditedFile(
			project,
			file.path,
			`${JSON.stringify({ ...work, settings }, null, '\t')}\n`,
			() => {
				// No transaction of its own: writeAuditedFile commits this together
				// with the write-intent row in one atomic unit.
				const db = project.database
				new ProjectStore(db).sessions.recordChange({
					workId: workId,
					role: 'producer',
					anchorKind: 'work',
					anchorId: workId,
					title: '更新创作规则',
					summary: '创作规则已保存',
					change: {
						kind: 'text',
						before: current.join('\n'),
						after: next.join('\n'),
					},
				})
				db.prepare(
					'UPDATE work SET revision = revision + 1, updated_at = ? WHERE work_id = ?',
				).run(Date.now(), workId)
			},
		)
		return {
			revision: contentRevision([version + 1, settings]),
			rules: [...next],
		}
	})
}
