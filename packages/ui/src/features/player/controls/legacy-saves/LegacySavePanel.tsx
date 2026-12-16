import type {
	LegacySaveGroup,
	SaveEntry,
	SaveSlot,
} from '@novelive/player/contract'
import { slotKey } from '@novelive/player/progress'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatChapterLabel } from '../../../../format/chapter'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../../../format/errors'
import { scoped } from '../../../../i18n'
import { Button, ConfirmBar, ErrorNotice } from '../../../../kit'
import styles from './LegacySavePanel.module.css'

const t = scoped('player')

export interface LegacySaveActions {
	list(workId: string): Promise<readonly LegacySaveGroup[]>
	remove(workId: string, version: number, slot: SaveSlot): Promise<void>
}

interface DeleteTarget {
	version: number
	slot: SaveSlot
}

export function LegacySavePanel({
	workId,
	chapters = [],
	actions,
}: {
	workId: string
	chapters?: readonly { chapterId: string; title: string }[]
	actions: LegacySaveActions
}) {
	const { i18n } = useTranslation()
	/** 存档时间跟随 UI 语言，精确到分（不显示秒），与运行记录格式一致 */
	const saveTimeFormatter = useMemo(
		() =>
			new Intl.DateTimeFormat(i18n.language, {
				dateStyle: 'medium',
				timeStyle: 'short',
			}),
		[i18n.language],
	)
	const formatSaveTime = (savedAt: string): string => {
		const date = new Date(savedAt)
		if (Number.isNaN(date.getTime())) return ''
		return saveTimeFormatter.format(date)
	}
	const [groups, setGroups] = useState<readonly LegacySaveGroup[]>([])
	const [error, setError] = useState<HumanizedError>()
	const [target, setTarget] = useState<DeleteTarget | null>(null)
	const [confirmAll, setConfirmAll] = useState(false)
	const [busy, setBusy] = useState(false)
	const [expanded, setExpanded] = useState(false)
	const panel = useRef<HTMLElement>(null)

	useEffect(() => {
		if (expanded) panel.current?.scrollIntoView({ block: 'nearest' })
	}, [expanded])

	useEffect(() => {
		let active = true
		void actions.list(workId).then(
			(groups) => {
				if (active) setGroups(groups)
			},
			(error: unknown) => {
				if (active) {
					const humanized = humanizeError(error)
					setError({
						...humanized,
						message: `${t('无法读取旧版本的存档，请重试。')} ${formatErrorText(humanized)}`,
					})
				}
			},
		)
		return () => {
			active = false
		}
	}, [actions, workId])

	const chapterLabelFor = (chapterId: string) => {
		const order = chapters.findIndex(
			(chapter) => chapter.chapterId === chapterId,
		)
		return order === -1
			? t('未知章节')
			: formatChapterLabel({
					index: order + 1,
					title: chapters[order].title,
				})
	}

	const entryMeta = (entry: SaveEntry) => {
		const chapter = chapterLabelFor(entry.snapshot.position.chapterId)
		const line = entry.snapshot.stage.text.content
			.map((part) => (part.type === 'text' ? part.text : ''))
			.join('')
		return line ? `${chapter} · ${line}` : chapter
	}

	async function remove(version: number, slot: SaveSlot) {
		setBusy(true)
		setError(undefined)
		try {
			await actions.remove(workId, version, slot)
			setGroups((groups) =>
				groups
					.map((group) =>
						group.version === version
							? {
									...group,
									saves: group.saves.filter(
										(entry) => slotKey(entry.slot) !== slotKey(slot),
									),
								}
							: group,
					)
					.filter((group) => group.saves.length > 0),
			)
		} catch (error) {
			const humanized = humanizeError(error)
			setError({
				...humanized,
				message: `${t('无法删除旧版本存档，请重试。')} ${formatErrorText(humanized)}`,
			})
		} finally {
			setBusy(false)
			setTarget(null)
		}
	}

	async function removeAll() {
		setBusy(true)
		setError(undefined)
		let failure: unknown
		const remaining: LegacySaveGroup[] = []
		for (const group of groups) {
			const left: SaveEntry[] = []
			for (const entry of group.saves) {
				if (failure !== undefined) {
					left.push(entry)
					continue
				}
				try {
					await actions.remove(workId, group.version, entry.slot)
				} catch (error) {
					failure = error
					left.push(entry)
				}
			}
			if (left.length) remaining.push({ ...group, saves: left })
		}
		setGroups(remaining)
		if (failure !== undefined) {
			const humanized = humanizeError(failure)
			setError({
				...humanized,
				message: `${t('无法删除旧版本存档，请重试。')} ${formatErrorText(humanized)}`,
			})
		}
		setBusy(false)
		setConfirmAll(false)
	}

	if (!groups.length) return error ? <ErrorNotice error={error} /> : null
	return (
		<section
			ref={panel}
			className={styles.legacySavesPanel}
			aria-label={t('旧版本存档')}
		>
			{error && <ErrorNotice error={error} />}
			<h3>
				<Button
					size="sm"
					variant="ghost"
					icon={expanded ? ChevronDown : ChevronRight}
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{t('旧版本存档')}
				</Button>
			</h3>
			{expanded && (
				<>
					<p className={styles.explanation}>
						{t('这些存档无法在当前版本中读取。')}
					</p>
					{groups.map(({ version, saves }) => (
						<section
							key={version}
							aria-label={t('旧版本的存档（版本 {{version}}）', { version })}
						>
							<h4>{t('旧版本的存档（版本 {{version}}）', { version })}</h4>
							<ul>
								{saves.map((entry) => {
									const { slot, savedAt } = entry
									const key = `${version}/${slotKey(slot)}`
									const name =
										slot.kind === 'quick'
											? t('快速存档')
											: t('存档 {{index}}', { index: slot.slot })
									return (
										<li
											className={`hover-row ${styles.legacySaveRow}`}
											key={key}
										>
											<span className={styles.rowText}>
												<span className={styles.rowTitle}>{name}</span>
												<span className={styles.rowMeta}>
													{entryMeta(entry)}
												</span>
											</span>
											<time dateTime={savedAt}>{formatSaveTime(savedAt)}</time>
											<span className="row-actions">
												<Button
													size="sm"
													variant="ghost"
													aria-label={t('删除版本 {{version}} 的{{name}}', {
														version,
														name,
													})}
													disabled={busy}
													onClick={() => setTarget({ version, slot })}
												>
													{t('删除')}
												</Button>
											</span>
										</li>
									)
								})}
							</ul>
						</section>
					))}
					<div className={styles.bulkRow}>
						<Button
							variant="ghost"
							disabled={busy}
							onClick={() => setConfirmAll(true)}
						>
							{t('全部删除')}
						</Button>
					</div>
				</>
			)}
			{target !== null && (
				<ConfirmBar
					testId="delete-legacy"
					message={t('删除这个存档？')}
					detail={t('删除后无法恢复。')}
					confirmLabel={t('删除')}
					danger
					busy={busy}
					onConfirm={() => {
						if (target) void remove(target.version, target.slot)
					}}
					onCancel={() => setTarget(null)}
				/>
			)}
			{confirmAll && (
				<ConfirmBar
					message={t('确定要删除全部旧版本的存档吗？删除后无法恢复。')}
					confirmLabel={t('全部删除')}
					danger
					busy={busy}
					onConfirm={() => void removeAll()}
					onCancel={() => setConfirmAll(false)}
				/>
			)}
		</section>
	)
}
