import type { CommandOutput, CrewProposalDto } from '@novelive/creator/contract'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { Button, Details } from '../../kit'
import s from './DecisionHistory.module.css'
import { useSessions } from './host'

function DecisionHistory({
	result,
	proposal,
}: {
	result: CommandOutput<'crew.decision'>
	proposal: CrewProposalDto
}) {
	const { t, i18n } = useTranslation('sessions')
	const { acceptedSelection: selection, history } = result
	if (!history) return null
	const { reason, asset } = history
	const { resolvedAt } = proposal
	const details: string[] = []
	let choice = asset
	if (selection && 'illustrations' in selection) {
		const rows = selection.illustrations
		const count = rows.filter((r) => r.keep).length
		choice = t('保留 {{count}} 张，排除 {{rest}} 张', {
			count,
			rest: rows.length - count,
		})
		const categories: Record<string, string> = {
			character: t('角色参考', { ns: 'review' }),
			location: t('地点参考', { ns: 'review' }),
			cg: t('CG 插画', { ns: 'review' }),
			style: t('画风参考', { ns: 'review' }),
			other: t('其他参考', { ns: 'review' }),
		}
		for (const [i, row] of rows.entries()) {
			details.push(
				[
					t('插图 {{n}}', { ns: 'review', n: i + 1 }),
					row.keep ? t('保留', { ns: 'review' }) : t('排除', { ns: 'review' }),
					row.category &&
						!/^未分类$/u.test(row.category) &&
						(categories[row.category] ?? display(row.category)),
					display(row.note),
				]
					.filter(Boolean)
					.join(' · '),
			)
		}
	} else if (selection && 'baseRevisions' in selection) {
		const kinds = { chapter: t('章节'), volume: t('分卷'), work: t('作品') }
		for (const rename of selection.renames ?? [])
			details.push(
				t('{{kind}}改名为「{{title}}」', {
					kind: kinds[rename.kind],
					title: rename.title,
				}),
			)
		for (const move of selection.moves ?? [])
			details.push(
				move.afterId === null
					? t('将{{kind}}移到开头', { kind: kinds[move.kind] })
					: t('调整{{kind}}顺序', { kind: kinds[move.kind] }),
			)
		for (const entry of selection.participation ?? []) {
			const include = entry.participatesInAdaptation
			if ('volumeId' in entry)
				details.push(
					include
						? t('整卷参与改编', { ns: 'review' })
						: t('整卷不参与改编', { ns: 'review' }),
				)
			else {
				const count = 'chapterIds' in entry ? entry.chapterIds.length : 1
				details.push(
					include
						? t('{{count}} 章参与改编', { count })
						: t('{{count}} 章不参与改编', { count }),
				)
			}
		}
		const actions = {
			split: t('拆分', { ns: 'review' }),
			merge: t('与下章合并', { ns: 'review' }),
			splitVolume: t('从本章拆卷', { ns: 'review' }),
			mergeVolumes: t('与下卷合并', { ns: 'review' }),
			moveBoundary: t('将卷界移到本章', { ns: 'review' }),
			excludeVolume: t('删除本卷', { ns: 'review' }),
			restoreOriginal: t('恢复原始划分', { ns: 'review' }),
		}
		for (const change of selection.changes ?? []) {
			if (change.kind === 'exclude')
				details.push(
					t('排除 {{count}} 章', { count: change.chapterIds.length }),
				)
			else
				details.push(
					[actions[change.kind], 'title' in change && change.title]
						.filter(Boolean)
						.join(' · '),
				)
		}
		if (!details.length) choice = t('沿用原目录')
	} else if (selection && 'choice' in selection) {
		choice = {
			execute: t('同意执行这批返工'),
			restart_new: t('按新依据重启', { ns: 'review' }),
			finish_old: t('让当前任务完成', { ns: 'review' }),
		}[selection.choice]
	} else if (selection && 'publicationId' in selection)
		choice = t('确认本次试玩版本')
	else if (selection && 'failedAttemptId' in selection)
		choice = [asset, t('采用改画面方案')].join(' · ')
	else if (selection && 'differenceIds' in selection)
		choice = t('采用 {{count}} 处差异', {
			count: selection.differenceIds.length,
		})

	const primary = choice ?? details.shift()
	const date = resolvedAt !== null ? new Date(resolvedAt) : null
	return (
		<div className={s.history}>
			{(primary || date) && (
				<div className={s.head}>
					{primary && <strong>{primary}</strong>}
					{date && (
						<time dateTime={date.toISOString()}>
							{date.toLocaleString(i18n.language)}
						</time>
					)}
				</div>
			)}
			{reason && <div className={s.reason}>{reason}</div>}
			{!primary &&
				proposal.fields?.map(({ label, value }) => (
					<div key={label}>
						<strong>{display(label)}</strong>{' '}
						{proposal.actionKind === 'rules.write' ? value : display(value)}
					</div>
				))}
			{details.length > 3 ? (
				<Details
					size="compact"
					summary={t('展开其余 {{count}} 项', { count: details.length })}
				>
					{details.join('\n')}
				</Details>
			) : (
				details.join('\n')
			)}
		</div>
	)
}

/** 处理过的决定：选了什么、何时选的，以及去哪里看结果。 */
export function DecisionResult({
	result,
	proposal,
}: {
	result: CommandOutput<'crew.decision'>
	proposal: CrewProposalDto
}) {
	const { t } = useTranslation('sessions')
	const go = useNavigate()
	const { closeWork } = useSessions()
	const { workId, decisionId, queue, resultRoute } = result
	const entry = queue.entries.find((row) => row.workId === workId)
	const held =
		result.status === 'held' ||
		(result.decision === 'approve' &&
			result.status !== 'executed' &&
			entry?.manualStop)
	return (
		<div data-testid="receipt">
			<DecisionHistory result={result} proposal={proposal} />
			<div className={s.outcome}>
				{held && <span>{t('继续制作后执行')}</span>}
				<Button
					variant="ghost"
					size="sm"
					onClick={() => {
						closeWork(workId)
						go(
							'/notification?' +
								new URLSearchParams({
									workId: resultRoute.workId,
									decision: decisionId,
								}),
						)
					}}
				>
					{t('查看结果')}
				</Button>
			</div>
		</div>
	)
}
