import type { Proposal } from '@novelive/creator/contract'
import { useState } from 'react'
import { Banner, Button, TextInput } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import type { Bible } from './bibleHelpers'
import candidateStyles from './Candidates.module.css'
import { candidateTitle, collection, type Entry } from './candidateHelpers'
import { EntryDetails } from './EntryDetails'
import { StatusChip } from './sharedChips'
import { formatConflictValue, labelFor } from './valueFormat'

const t = scoped('bible')

export function Candidate({
	proposal,
	proposals,
	bible,
	chapterOrder,
	busy,
	resolve,
}: {
	proposal: Proposal
	proposals: readonly Proposal[]
	bible: Bible
	chapterOrder?: ReadonlyMap<string, number>
	busy: boolean
	resolve(id: string, reason?: string): void
}) {
	const [reason, setReason] = useState('')
	const payload = proposal.payload
	if (payload.kind !== 'bible' && payload.kind !== 'glossary') return null
	const changes =
		payload.kind === 'bible'
			? payload.changes
			: payload.changes.map((entry) => ({
					kind: 'glossary' as const,
					op: 'update' as const,
					entry,
				}))
	const action = bible.proposalActions[proposal.id]
	const stale = !action?.canApprove
	return (
		<article className={styles.proposalCard} aria-label={proposal.prompt}>
			<header className={styles.proposalHead}>
				<p className={candidateStyles.promptText}>{proposal.prompt}</p>
				<StatusChip status="candidate" />
			</header>
			{stale && (
				<Banner kind="warning" className={candidateStyles.staleBanner}>
					{action?.reason ??
						t('这条候选已过期或暂不能应用，因此无法接受；仍可拒绝。')}
				</Banner>
			)}
			{changes.map(({ kind, op, entry }) => {
				const confirmed = (bible[collection[kind]] as Entry[]).find(
					({ id }) => id === entry.id,
				)
				const conflicts =
					confirmed?.status === 'confirmed'
						? [...new Set([...Object.keys(confirmed), ...Object.keys(entry)])]
								.map(
									(key) =>
										[
											key,
											(entry as unknown as Record<string, unknown>)[key],
										] as const,
								)
								.filter(
									([key, value]) =>
										!['status', 'conflict', 'occurrences'].includes(key) &&
										!(
											kind === 'character' &&
											op === 'update' &&
											key === 'aliases' &&
											value === undefined
										) &&
										JSON.stringify(
											(confirmed as unknown as Record<string, unknown>)[key],
										) !== JSON.stringify(value),
								)
						: []
				return (
					<section
						className={styles.proposalSection}
						key={`${kind}/${entry.id}`}
					>
						<h4
							className={`${styles.proposalSectionTitle} ${candidateStyles.clampTitle}`}
						>
							{candidateTitle(kind, entry, bible, proposals)}
							{' · '}
							{
								{
									add: t('新增'),
									update: t('更新'),
									delete: t('删除'),
									none: t('不变'),
								}[op]
							}
						</h4>
						{conflicts.length > 0 && (
							<div className={styles.conflictBox}>
								<p className={styles.conflictTitle}>
									<strong>{t('与已确认内容冲突')}</strong>
								</p>
								{conflicts.map(([key, value]) => {
									const before = formatConflictValue(
										(confirmed as unknown as Record<string, unknown>)[key],
										{ key, chapterOrder, characters: bible.characters },
									)
									const after =
										value === undefined
											? t('移除')
											: formatConflictValue(value, {
													key,
													chapterOrder,
													characters: bible.characters,
												})
									return (
										<div className={styles.conflictRow} key={key}>
											<div>
												<span className={styles.conflictConfirmedLabel}>
													{t('已确认')} · {labelFor(key)}
												</span>
												<p className={styles.conflictValue}>{before}</p>
											</div>
											<div>
												<span className={styles.conflictCandidateLabel}>
													{t('候选')} · {labelFor(key)}
												</span>
												<p className={styles.conflictValue}>{after}</p>
											</div>
											<p className={styles.conflictSummary}>
												{t('{{label}}：{{before}} → {{after}}', {
													label: labelFor(key),
													before,
													after,
												})}
											</p>
										</div>
									)
								})}
							</div>
						)}
						{entry.conflict && (
							<p className={styles.conflictSummary}>{entry.conflict}</p>
						)}
						<EntryDetails
							kind={kind}
							entry={entry as unknown as Record<string, unknown>}
							chapterOrder={chapterOrder}
							characters={bible.characters}
						/>
						{kind === 'style' && (
							<p className={styles.muted}>
								{t('风格变更不会自动标记图片过期，请自行检查已有图片。')}
							</p>
						)}
					</section>
				)
			})}
			<div className={styles.decision}>
				<TextInput
					className={styles.decisionInput}
					aria-label={t('拒绝理由')}
					placeholder={t('拒绝理由')}
					value={reason}
					onChange={setReason}
				/>
				<div className={styles.decisionActions}>
					<Button
						variant="ghost"
						size="sm"
						disabled={busy}
						onClick={() => resolve(proposal.id, reason)}
					>
						{t('拒绝候选')}
					</Button>
					<Button
						variant="primary"
						size="sm"
						disabled={busy || stale}
						onClick={() => resolve(proposal.id)}
					>
						{t('接受候选')}
					</Button>
				</div>
			</div>
		</article>
	)
}
