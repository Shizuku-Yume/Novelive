import type { CommandOutput } from '@novelive/creator/contract'
import { Info } from 'lucide-react'
import { useEffect, useEffectEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	invalidateCachedQuery,
	useCachedQuery,
} from '../../hooks/useCachedQuery'
import {
	DataTable,
	ErrorNotice,
	IconButton,
	Skeleton,
	Tooltip,
} from '../../kit'
import { stepName } from '../settings'
import { bookUsage, onBookUsageChanged } from './api'
import s from './Usage.module.css'

type Step = CommandOutput<'crew.bookUsage'>['steps'][number]

function PictureComparison({
	pictures,
}: {
	pictures: CommandOutput<'crew.pictureForecast'>
}) {
	const { t } = useTranslation('usage')
	const { drawn, initial, min, max } = pictures
	const values = [
		t('已画 {{drawn}} 张', { ns: 'studio', drawn }),
		pictures.initialDrawn === undefined
			? t('按原文估算 {{min}}–{{max}} 张', initial)
			: t('最初预计 {{min}}–{{max}} 张', { ns: 'studio', ...initial }),
	]
	if (max > drawn && (min !== initial.min || max !== initial.max))
		values.push(t('预计共 {{min}}–{{max}} 张', { ns: 'studio', min, max }))
	return <span>{values.join(' · ')}</span>
}

export function BookUsage({
	workId,
	title,
}: {
	workId: string
	title: string
}) {
	const { t, i18n } = useTranslation('usage')
	const key = `usage:book:${workId}`
	const { data, error, mutate } = useCachedQuery(key, () => bookUsage(workId))
	const refresh = useEffectEvent(() => {
		invalidateCachedQuery(key)
		void mutate()
	})
	useEffect(() => {
		// A burst of per-asset changes needs one fresh snapshot, not a scan per event.
		let timer: number | undefined
		const off = onBookUsageChanged(workId, () => {
			if (timer !== undefined) return
			timer = window.setTimeout(() => {
				timer = undefined
				refresh()
			}, 500)
		})
		return () => {
			off()
			window.clearTimeout(timer)
		}
	}, [workId])
	if (error != null)
		return <ErrorNotice error={{ message: humanizeError(error).message }} />
	if (!data) return <Skeleton />
	const number = new Intl.NumberFormat(i18n.language)
	const partial = data.steps.some(
		(row) => row.unreported || row.missingCacheWrites,
	)
	const tokens = (row: Step, input: boolean) => {
		if (row.unreported === row.requestCount) return t('未报告')
		const value = number.format(input ? row.totalInputTokens : row.outputTokens)
		return row.unreported || (input && row.missingCacheWrites)
			? `${value} *`
			: value
	}
	const name = (row: Step) => {
		if (row.other) return t('其他来源')
		if (!row.stepId) return t('步骤未记录')
		if (row.customLabel) return row.customLabel
		if (row.stepId === 'asset') return t('单图重画')
		if (row.stepId === 'batch') return t('批量返工')
		return stepName(row.stepId)
	}
	const hint = t('按当前退回状态统计，不重复计入已画张数。')
	return (
		<section className={s.body} data-testid="book-usage">
			<div className={s.tools}>
				<h2>
					{t('全书用量')} · {title}
				</h2>
				<span className={s.note}>
					{t('全书累计，不受日期和模型筛选影响。')}
				</span>
			</div>
			<div className={`${s.tools} tabular-nums`}>
				<PictureComparison pictures={data.pictures} />
				<span>
					{t('已退回候选')} {number.format(data.rejected)}
				</span>
				<Tooltip text={hint}>
					<IconButton icon={Info} size="sm" label={hint} title={undefined} />
				</Tooltip>
			</div>
			{data.steps.length > 0 && (
				<DataTable
					testId="book-usage-steps"
					ariaLabel={t('制作步骤')}
					rows={data.steps}
					getRowId={(row) =>
						JSON.stringify([row.other, row.stepId, row.customLabel])
					}
					columns={[
						{
							id: 'step',
							header: t('制作步骤'),
							render: (row) => <span className={s.dimension}>{name(row)}</span>,
						},
						{
							id: 'calls',
							header: t('调用次数'),
							numeric: true,
							align: 'end',
							render: (row) => number.format(row.requestCount),
						},
						{
							id: 'input',
							header: t('总输入 Token'),
							numeric: true,
							align: 'end',
							render: (row) => tokens(row, true),
						},
						{
							id: 'output',
							header: t('输出 Token'),
							numeric: true,
							align: 'end',
							render: (row) => tokens(row, false),
						},
						{
							id: 'images',
							header: t('图片'),
							numeric: true,
							align: 'end',
							render: (row) => number.format(row.imageCount),
						},
					]}
				/>
			)}
			{partial && (
				<span className={s.note}>* {t('仅统计已报告的 Token。')}</span>
			)}
		</section>
	)
}
