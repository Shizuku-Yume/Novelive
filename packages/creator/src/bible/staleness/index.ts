import { projectFiles } from '@novelive/format/model'
import type { CommandInput, CommandOutput } from '../../contract'
import { ProjectStore } from '../../domain/project'
import { existing } from '../../fs-error'
import type { Project } from '../../project'

/**
 * 保留过期图片（BI-4）：创作者确认它在上游设定更新后仍然可用，
 * 素材状态从 `stale` 回到 `drawn`（它确实是已画的图——过期标记只是建议）。
 * `scope: 'cascade'` 时连带同一基准图的差分/表情（`base_key` 指向它）、
 * 同前缀变体，以及「描绘内容全部被本次保留覆盖」的 CG——CG 没有前缀
 * 也没有 base_key，但它们正是因为描绘了这张基准图的角色/场景才过期，
 * 创作者说保留就是认可这个描绘仍然算数。整组写入一条审计历史，
 * 返回被保留的素材 ID。
 */
export async function keepStaleAsset(
	project: Project,
	input: CommandInput<'production.keepStaleAsset'>,
): Promise<CommandOutput<'production.keepStaleAsset'>> {
	const row = project.database
		.prepare('SELECT status FROM asset WHERE work_id = ? AND asset_id = ?')
		.get(input.workId, input.assetId) as { status: string } | undefined
	if (!row) throw { code: 'not_found', message: '找不到这张图片的素材记录。' }
	if (row.status !== 'stale')
		throw {
			code: 'validation',
			message: '这张图片没有被标为过期，无需保留。',
		}
	const keys = new Set<string>([input.assetId])
	if (input.scope === 'cascade') {
		const segments = input.assetId.split('/')
		// 角色造型基准图 `character/costume/base` 与前缀变体 `location/variant`：
		// 连带范围是同前缀的全部过期素材；差分/表情另按 base_key 记录归并。
		const prefix =
			segments.length === 3
				? `${segments[0]}/${segments[1]}/`
				: `${segments[0]}/`
		for (const candidate of project.database
			.prepare(
				"SELECT asset_id FROM asset WHERE work_id = ? AND status = 'stale'",
			)
			.all(input.workId)) {
			const key = String(candidate.asset_id)
			if (key.startsWith(prefix)) keys.add(key)
		}
		for (const dependent of project.database
			.prepare(
				"SELECT asset_id FROM asset WHERE work_id = ? AND base_asset_id = ? AND status = 'stale'",
			)
			.all(input.workId, input.assetId))
			keys.add(String(dependent.asset_id))
		// CG 没有可匹配的前缀也没有 base_key：它们因 depicts 记录的
		// 角色/场景过期而连带过期。保留一组基准/差分后，凡是过期 CG 的
		// 描绘对象全部落在已保留（或本次连带保留）的覆盖之下，一并
		// 恢复——创作者保留描绘本体，意思就是认可这张描绘仍然算数。
		// 描绘里仍指向其他过期素材的 CG 不动，继续等它自己的处置。
		const keptCover = [...keys]
		const covers = (depictId: string, family: 'character' | 'location') =>
			keptCover.some((kept) => {
				const segments = kept.split('/')
				if (family === 'character') {
					// 角色描绘被覆盖：保留键落在该角色（或造型）之下，
					// 或描绘本身已细化到被保留的造型层。
					const characterKey = segments[0]
					return (
						depictId === characterKey ||
						depictId.startsWith(`${characterKey}/`) ||
						kept.startsWith(`${depictId}/`)
					)
				}
				// 场景描绘同理：保留键与描绘 id 同根（`room/day` 覆盖
				// `room` 或 `room/day` 的描绘，反向细化也算）。
				return depictId === kept || kept.startsWith(`${depictId}/`)
			})
		const staleCgs = project.database
			.prepare(
				"SELECT asset_id FROM asset WHERE work_id = ? AND kind = 'cg' AND status = 'stale'",
			)
			.all(input.workId)
			.map((row) => String(row.asset_id))
		if (staleCgs.length) {
			const series = await project.read(projectFiles.series)
			const depicts = new Map<
				string,
				{ characters: readonly string[]; location?: string }
			>()
			for (const volumeId of series.volumeIds) {
				const volume = await project.read(projectFiles.volume(volumeId))
				if (!volume.workIds.includes(input.workId)) continue
				for (const scope of [
					{ level: 'series' } as const,
					{ level: 'volume' as const, volumeId },
					{ level: 'work' as const, volumeId, workId: input.workId },
				]) {
					const registry = await existing(() =>
						project.read(projectFiles.assetRegistry(scope)),
					)
					for (const entry of registry?.entries ?? [])
						if (entry.type === 'cg' && entry.depicts)
							depicts.set(entry.id, entry.depicts)
				}
			}
			for (const cgId of staleCgs) {
				const depict = depicts.get(cgId)
				if (!depict) continue
				const charactersCovered = depict.characters.every((depictId) =>
					covers(depictId, 'character'),
				)
				const locationCovered =
					depict.location === undefined || covers(depict.location, 'location')
				if (depict.characters.length && charactersCovered && locationCovered)
					keys.add(cgId)
				else if (!depict.characters.length && locationCovered) keys.add(cgId)
			}
		}
	}
	const now = Date.now()
	const update = project.database.prepare(
		"UPDATE asset SET status = 'drawn', updated_at = ? WHERE work_id = ? AND asset_id = ?",
	)
	const assetIds = [...keys].sort()
	project.database.exec('BEGIN IMMEDIATE')
	try {
		for (const key of assetIds) update.run(now, input.workId, key)
		new ProjectStore(project.database).sessions.recordChange({
			workId: input.workId,
			role: 'painter',
			anchorKind: 'work',
			anchorId: input.workId,
			title: '保留原图',
			summary: `已保留 ${assetIds.length} 张图`,
			change: { kind: 'text', before: '待更新', after: '保留原图' },
		})
		project.database.exec('COMMIT')
	} catch (error) {
		project.database.exec('ROLLBACK')
		throw error
	}
	return { assetIds }
}
