import { compile } from '@earendil-works/pi-schema'
import {
	projectFiles,
	type WorkSettings,
	workSettingsSchema,
} from '@novelive/format/model'
import {
	contentRevision,
	recordHistory,
	withResourceLock,
	writeAuditedFile,
} from '../editor/history/storage'
import type { Project } from '../project'
import type { CommitApproval } from './tools'

/**
 * Working-settings writes behind the chat proposal executors (requirements and
 * standing rules). They share the audited-file + history-record pattern of
 * `editor.saveRules` but carry no chapter-targeting UI contract: each write
 * re-reads the work file inside the project edit lock, verifies the stamped
 * revision, and bumps `settings_rev` so open editors notice.
 */

function settingsVersion(project: Project, workId: string) {
	const work = project.database
		.prepare('SELECT settings_rev FROM work WHERE work_id = ?')
		.get(workId)
	if (!work) throw { code: 'not_found', message: '工程中找不到这部作品。' }
	return Number(work.settings_rev)
}

export function workingSettingsRevision(
	project: Project,
	workId: string,
	settings: WorkSettings,
) {
	return contentRevision([settingsVersion(project, workId), settings])
}

async function locateWork(project: Project, workId: string) {
	const series = await project.read(projectFiles.series)
	for (const volumeId of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(volumeId))
		if (volume.workIds.includes(workId)) return { volumeId }
	}
	throw { code: 'not_found', message: '工程中找不到这部作品。' }
}

type SettingsEdit = {
	/** Human-readable history kind; `rules` for standing rules, `requirements` for adaptation notes. */
	kind: string
	chapterId?: string
	/** Mutates a copy of the settings; must be pure. */
	apply(settings: WorkSettings): void
	/** JSON-serializable before/after snapshots for the history record. */
	snapshot(
		before: WorkSettings,
		after: WorkSettings,
	): {
		previous: unknown
		next: unknown
	}
}

const validSettings = compile(workSettingsSchema)

async function writeSettings(
	project: Project,
	workId: string,
	expectedRevision: string,
	edit: SettingsEdit,
	commitApproval?: CommitApproval,
): Promise<{ revision: string }> {
	const { volumeId } = await locateWork(project, workId)
	return withResourceLock(project, `settings:${workId}`, async () => {
		const file = projectFiles.work(volumeId, workId)
		const work = await project.read(file)
		const version = settingsVersion(project, workId)
		if (contentRevision([version, work.settings]) !== expectedRevision)
			throw {
				code: 'stale_revision',
				message: '作品设置已改变，请刷新后重试。',
			}
		const settings = { ...work.settings }
		edit.apply(settings)
		// 持久层防线：改动后的整份设置必须 schema 合法（主色 hex 等），
		// 否则脏值会静默落进 work.json 并破坏播放器换肤。提案执行器
		// 只改 requirements / rules，此校验守住的是这条通道的未来调用方。
		if (!validSettings.check(settings))
			throw { code: 'invalid_config', message: '作品设置内容无效。' }
		const { previous, next } = edit.snapshot(work.settings, settings)
		await writeAuditedFile(
			project,
			file.path,
			`${JSON.stringify({ ...work, settings }, null, '\t')}\n`,
			() => {
				// No transaction of its own: writeAuditedFile commits this together
				// with the write-intent row in one atomic unit.
				const db = project.database
				const id = recordHistory(project, workId, {
					kind: edit.kind,
					origin: 'agent',
					...(edit.chapterId !== undefined
						? { chapterId: edit.chapterId }
						: {}),
					previous: JSON.stringify(previous),
					next: JSON.stringify(next),
				})
				db.prepare(
					'UPDATE work SET settings_rev = settings_rev + 1 WHERE work_id = ?',
				).run(workId)
				commitApproval?.(db)
				return id
			},
		)
		return { revision: contentRevision([version + 1, settings]) }
	})
}

/** Stamp the current revision of the adaptation-requirements field. */
export async function requirementsRevision(project: Project, workId: string) {
	const { volumeId } = await locateWork(project, workId)
	const work = await project.read(projectFiles.work(volumeId, workId))
	return {
		revision: workingSettingsRevision(project, workId, work.settings),
		current: work.settings.requirements,
		chapterIds: work.chapterIds,
	}
}

/** Atomically replace the adaptation requirements when the stamped revision still matches. */
export async function writeRequirements(
	project: Project,
	workId: string,
	expectedRevision: string,
	next: string,
	commitApproval?: CommitApproval,
) {
	return writeSettings(
		project,
		workId,
		expectedRevision,
		{
			kind: 'requirements',
			apply: (settings) => {
				settings.requirements = next
			},
			snapshot: (before, after) => ({
				previous: before.requirements,
				next: after.requirements,
			}),
		},
		commitApproval,
	)
}

/** Stamp the current settings revision and snapshot the rule lists a rule proposal targets. */
export async function rulesRevision(
	project: Project,
	workId: string,
	chapterId?: string,
) {
	const { volumeId } = await locateWork(project, workId)
	const work = await project.read(projectFiles.work(volumeId, workId))
	if (chapterId !== undefined && !work.chapterIds.includes(chapterId))
		throw { code: 'not_found', message: '作品中找不到这一章。' }
	return {
		revision: workingSettingsRevision(project, workId, work.settings),
		workRules: [...work.settings.rules],
		chapterRules: chapterId
			? [...(work.settings.chapterRules[chapterId] ?? [])]
			: [],
		chapterIds: work.chapterIds,
	}
}

/**
 * Append standing rules, replacing same-scope duplicates of rules the proposal
 * carries in `replaces` (rules the draft was distilled from). Throws stale when
 * the revision moved.
 */
export async function appendRules(
	project: Project,
	workId: string,
	expectedRevision: string,
	input: {
		scope: 'work' | 'chapter'
		chapterId?: string
		rules: readonly string[]
		replaces: readonly string[]
	},
	commitApproval?: CommitApproval,
) {
	const chapterId = input.scope === 'chapter' ? input.chapterId : undefined
	if (input.scope === 'chapter' && chapterId === undefined)
		throw { code: 'invalid_config', message: '章节级规则缺少章节。' }
	return writeSettings(
		project,
		workId,
		expectedRevision,
		{
			kind: 'rules',
			...(chapterId !== undefined ? { chapterId } : {}),
			snapshot: (before, after) =>
				chapterId === undefined
					? { previous: before.rules, next: after.rules }
					: {
							previous: before.chapterRules[chapterId] ?? [],
							next: after.chapterRules[chapterId] ?? [],
						},
			apply: (settings) => {
				const replace = new Set(input.replaces.map((rule) => rule.trim()))
				const additions = input.rules.filter(
					(rule) => !replace.has(rule.trim()),
				)
				const merge = (current: readonly string[]): string[] => {
					const merged = current.filter((rule) => !replace.has(rule.trim()))
					for (const rule of additions)
						if (!merged.some((existing) => existing.trim() === rule.trim()))
							merged.push(rule)
					return merged
				}
				if (input.scope === 'work') {
					settings.rules = merge(settings.rules)
					return
				}
				if (chapterId === undefined) return
				settings.chapterRules = {
					...settings.chapterRules,
					[chapterId]: merge(settings.chapterRules[chapterId] ?? []),
				}
			},
		},
		commitApproval,
	)
}
