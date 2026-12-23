import { isDeepStrictEqual } from 'node:util'
import { compile } from '@earendil-works/pi-schema'
import { projectFiles, workSettingsSchema } from '@novelive/format/model'
import type { CommandInput, CommandOutput } from '../../contract'
import {
	contentRevision,
	ProjectStore,
	settingsChange,
	withResourceLock,
	writeAuditedFile,
} from '../../domain/project'
import type { Project } from '../../project'

const validSettings = compile(workSettingsSchema)

/**
 * `work.saveSettings`（PRD-7）：整份作品设置的乐观修订写回，语义与
 * `editor.saveRules` 相同——修订号是 `[settings_rev, settings]` 的内容哈希
 * （即 `editor.snapshot` 返回的 `settingsRevision`）；提交时的修订号对不上
 * 当前内容说明设置在别处被改过，抛 `stale_revision`，由界面转成
 * 「已在别处修改——重新载入」。
 *
 * 规则（rules / chapterRules）仍走 `editor.saveRules`；这里原样带回，
 * 因此并发的规则改动同样会以修订冲突的形式浮现，不会被静默覆盖。
 */
/**
 * `work.getSettings`：作品级设置读取，不借道章节——视觉待定稿期间
 * 第一章行/文件尚未提交（章节行在放行门成立时一次性提交），
 * `editor.snapshot` 的章节读取必抛，而「自动定稿」开关恰恰在那个
 * 阶段最需要可用。修订号与 `editor.snapshot` 的 settingsRevision
 * 同一内容哈希（`[settings_rev, settings]`），可直接喂写回。
 */
export async function readSettings(
	project: Project,
	volumeId: string,
	input: CommandInput<'work.getSettings'>,
): Promise<CommandOutput<'work.getSettings'>> {
	const row = project.database
		.prepare('SELECT revision FROM work WHERE work_id = ?')
		.get(input.workId)
	if (!row) throw { code: 'not_found', message: '工程中找不到这部作品。' }
	const work = await project.read(projectFiles.work(volumeId, input.workId))
	return {
		revision: contentRevision([Number(row.revision), work.settings]),
		settings: work.settings,
	}
}

export function saveSettings(
	project: Project,
	volumeId: string,
	input: CommandInput<'work.saveSettings'>,
): Promise<CommandOutput<'work.saveSettings'>> {
	return withResourceLock(project, `settings:${input.workId}`, async () => {
		const { workId, revision: expectedRevision } = input
		const file = projectFiles.work(volumeId, workId)
		const row = project.database
			.prepare('SELECT revision FROM work WHERE work_id = ?')
			.get(workId)
		if (!row) throw { code: 'not_found', message: '工程中找不到这部作品。' }
		const version = Number(row.revision)
		const work = await project.read(file)
		const revision = contentRevision([version, work.settings])
		if (revision !== expectedRevision)
			throw {
				code: 'stale_revision',
				message: '作品设置已在别处修改，请重新载入后再改。',
			}
		// 传入的整份设置必须-schema 合法（注册表已校验过输入形状，这里防的是
		// 直调模块的测试与未来的内部调用方）；合法之后与当前值逐字段比较，
		// 无变化时直接返回当前修订号，不产生空白消息卡。
		if (!validSettings.check(input.settings))
			throw { code: 'invalid_config', message: '作品设置内容无效。' }
		const next = { ...input.settings }
		if (next.accent === undefined) {
			delete next.accentSource
		} else if (next.accent !== work.settings.accent) {
			next.accentSource = 'manual'
		} else if (
			next.accentSource === undefined &&
			work.settings.accentSource !== undefined
		) {
			next.accentSource = work.settings.accentSource
		}
		if (isDeepStrictEqual(work.settings, next))
			return { revision, settings: { ...work.settings } }

		await writeAuditedFile(
			project,
			file.path,
			`${JSON.stringify({ ...work, settings: next }, null, '\t')}\n`,
			() => {
				// writeAuditedFile 把写意图行与这里的库内更新放在同一事务提交。
				const db = project.database
				new ProjectStore(db).sessions.recordChange({
					workId: workId,
					role: 'producer',
					anchorKind: 'work',
					anchorId: workId,
					title: '更新作品设置',
					summary: '作品设置已保存',
					change: settingsChange(work.settings, next),
				})
				db.prepare(
					'UPDATE work SET revision = revision + 1, updated_at = ? WHERE work_id = ?',
				).run(Date.now(), workId)
			},
		)
		return {
			revision: contentRevision([version + 1, next]),
			settings: next,
		}
	})
}
