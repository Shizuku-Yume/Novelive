import { History } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../components/Button'
import { Drawer } from '../../components/Extended'
import { scoped } from '../../i18n'
import styles from './CharacterCard.module.css'
import type { VisualGroup } from './types'
import { useVisualCommands } from './useVisualCommands'

const t = scoped('visual')

/** 时间戳跟随界面语言（模式同 packages/ui/src/format/cost.ts:9）——
 *  不传 locale 时 Electron 落到 en-US，中文界面里出现
 *  「12/7/2026, 3:25:15 AM」式歧义日期（视觉门禁 D-07）；
 *  dateStyle medium + timeStyle short 去掉秒与 AM/PM 噪音。 */
function formatTime(epochMs: number, language: string): string {
	return new Date(epochMs).toLocaleString(language, {
		dateStyle: 'medium',
		timeStyle: 'short',
	})
}

/**
 * 版本历史抽屉：一套造型的全部候选版本（新→旧），每版列出缩略图、
 * 当时的修改意见、时间、基底版本，以及「恢复这一版」（restoreVersion
 * ——与初次采用同一文件安装路径，不删历史、不新增版本）。当前生效的
 * 候选标「当前」，不提供重复恢复。
 *
 * 恢复入口不随定稿隐藏——它是定稿后唯一有效的改选通道：finalizeCard
 * 安装的是「每组最新版第一张」，此前在草稿态的恢复会被定稿覆盖；真正
 * 的改选流程是定稿后 restoreVersion 选中的候选（后端不拦 final 卡，
 * 契约盒带作者驱动的正是 finalize → restore → 章节出图读恢复后的
 * 安装）。readonly 只约束重画类编辑，不是恢复。
 */
export function VersionHistoryDrawer({
	workId,
	group,
	open,
	onClose,
}: {
	workId: string
	/** 版本历史按套展示：打开抽屉时页面上定位到的那套造型。 */
	group: VisualGroup | null
	open: boolean
	onClose(): void
}) {
	const commands = useVisualCommands(workId)
	const { i18n } = useTranslation()

	async function restore(version: number, candidateIndex: number) {
		if (!group) return
		const result = await commands.restore({
			cardId: group.cardId,
			costumeId: group.costumeId,
			version,
			candidateIndex,
		})
		if (result !== false) onClose()
	}

	const versions = group ? [...group.versions].reverse() : []

	return (
		<Drawer
			open={open && group !== null}
			title={
				group?.costumeName
					? t('{{name}} · 版本历史', { name: group.costumeName })
					: t('版本历史')
			}
			onClose={onClose}
			width={420}
		>
			<div className={styles.versionList}>
				{versions.length === 0 ? (
					<p className={styles.versionNoteText}>{t('还没有候选版本。')}</p>
				) : (
					versions.map((version) => (
						<div key={version.version} className={styles.versionBlock}>
							<div className={styles.versionMeta}>
								<span>
									{version.version === versions[0]?.version
										? t('版本 {{value}}（最新）', { value: version.version })
										: t('版本 {{value}}', { value: version.version })}
								</span>
								<span>{formatTime(version.createdAt, i18n.language)}</span>
								{version.base ? (
									<span className={styles.versionBase}>
										{t('基于版本 {{value}}', { value: version.base.version })}
									</span>
								) : null}
							</div>
							{version.note ? (
								<p className={styles.versionNoteText}>
									{t('修改意见：{{note}}', { note: version.note })}
								</p>
							) : null}
							<div className={styles.versionThumbs}>
								{version.candidates.map((candidate) => {
									const current =
										group?.current?.version === version.version &&
										group.current.candidateIndex === candidate.candidateIndex
									return (
										<div
											key={candidate.candidateIndex}
											data-testid={`candidate-${group?.costumeId ?? ''}-${version.version}-${candidate.candidateIndex}`}
										>
											<img
												src={window.novelive.resourceUrl(candidate.cachePath)}
												alt={t('方案 {{value}}', {
													value: candidate.candidateIndex,
												})}
												decoding="async"
											/>
											<div className={styles.versionActions}>
												{current ? (
													<span className={styles.versionMeta}>
														{t('当前生效')}
													</span>
												) : (
													<Button
														variant="ghost"
														size="sm"
														icon={History}
														disabled={commands.busy}
														data-testid={`version-restore-${version.version}-${candidate.candidateIndex}`}
														onClick={() =>
															void restore(
																version.version,
																candidate.candidateIndex,
															)
														}
													>
														{t('恢复这一版')}
													</Button>
												)}
											</div>
										</div>
									)
								})}
							</div>
						</div>
					))
				)}
			</div>
		</Drawer>
	)
}
