import type {
	CommandOutput,
	CrewQueueSnapshotDto,
} from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { Button, ChapterNav, ErrorNotice, Skeleton } from '../../kit'
import { queueCommand } from './api'
import styles from './QueuePage.module.css'

type Chapters = CommandOutput<'crew.chapters'>['rows']

export function QueueChapters({
	row,
	volumeId,
	busy,
	run,
}: {
	row: CrewQueueSnapshotDto['entries'][number]
	volumeId: string
	busy: boolean
	run: (command: () => Promise<unknown>) => void
}) {
	const { t } = useTranslation('queue')
	const [chapters, setChapters] = useState<Chapters>()
	const [error, setError] = useState<HumanizedError>()
	const [active, setActive] = useState<string>()
	useEffect(() => {
		let current = true
		async function read() {
			const workId = row.workId
			let page = await queueCommand('crew.chapters', { workId })
			const rows = page.rows
			while (current && page.nextCursor) {
				page = await queueCommand('crew.chapters', {
					workId,
					cursor: page.nextCursor,
				})
				rows.push(...page.rows)
			}
			if (current) {
				setChapters(rows)
				setError(undefined)
			}
		}
		void read().catch((cause) => {
			if (current) setError(humanizeError(cause))
		})
		return () => {
			current = false
		}
	}, [row])
	const selected = chapters?.find((chapter) => chapter.chapterId === active)
	return (
		<div className={styles.chapters} data-testid="queue-chapters">
			{error ? (
				<ErrorNotice error={error} />
			) : !chapters ? (
				<Skeleton />
			) : (
				<ChapterNav
					height="auto"
					volumes={[
						{
							volumeId,
							title: t('章节优先'),
							chapters: chapters.map(
								({ chapterId, title, seq, priorityOrder }) => ({
									chapterId,
									title,
									numberLabel: String(seq),
									status:
										priorityOrder !== null
											? t('优先顺序 {{order}}', { order: priorityOrder })
											: undefined,
								}),
							),
						},
					]}
					activeChapterId={active}
					onSelectChapter={(id) => setActive(id === active ? undefined : id)}
					renderDetail={({ chapterId }) => {
						return (
							selected && (
								<Button
									size="sm"
									disabled={busy}
									onClick={() =>
										run(() =>
											queueCommand('workflow.chapter.setPriority', {
												workId: row.workId,
												chapterId,
												expectedRevision: selected.revision,
												priority: selected.priorityOrder === null,
											}),
										)
									}
								>
									{selected.priorityOrder === null
										? t('优先制作')
										: t('取消优先')}
								</Button>
							)
						)
					}}
				/>
			)}
		</div>
	)
}
