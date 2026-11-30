import type { LucideIcon } from 'lucide-react'
import { Card } from '../../components/Card'
import { formatCost } from '../../format/cost'
import { i18n, scoped } from '../../i18n'
import styles from './UsagePage.module.css'
import type { UsageTotals } from './usage-data'

const t = scoped('usage')

export function Stat({
	icon: Icon,
	label,
	value,
	hint,
}: {
	icon: LucideIcon
	label: string
	value: string
	hint?: string
}) {
	return (
		<Card className={styles.stat}>
			<span className={styles.statLabel}>
				<Icon size={15} strokeWidth={1.8} aria-hidden="true" />
				<span className="label-caps label-caps-zh">{label}</span>
			</span>
			<div className={styles.statValue}>{value}</div>
			{hint && <div className={styles.statHint}>{hint}</div>}
		</Card>
	)
}

/** 汇总表的数字列：零值用安静的 —，表头/单元格文案一致（窄屏折叠时靠 data-label 回放） */
export function AggregateTable({
	leadHeader,
	quietLead,
	rows,
}: {
	leadHeader: string
	/** 模型列等次级信息：不加粗、安静呈现（L11） */
	quietLead?: boolean
	rows: { key: string; label: string; dateTime?: string; totals: UsageTotals }[]
}) {
	const headers = [
		t('调用次数'),
		t('输入'),
		t('输出'),
		t('缓存命中'),
		t('缓存写入'),
		t('图片'),
		t('参考金额'),
	]
	const numeric = (row: UsageTotals) => [
		row.calls,
		row.input,
		row.output,
		row.cacheRead,
		row.cacheWrite,
		row.images,
	]
	return (
		<table className={styles.table}>
			<thead>
				<tr>
					<th>{leadHeader}</th>
					{headers.map((header) => (
						<th key={header}>{header}</th>
					))}
				</tr>
			</thead>
			<tbody>
				{rows.map((row) => (
					<tr key={row.key} className="hover-row">
						<td className={quietLead ? styles.quietLead : undefined}>
							{row.dateTime ? (
								<time dateTime={row.dateTime}>{row.label}</time>
							) : (
								row.label
							)}
						</td>
						{numeric(row.totals).map((value, index) => (
							<td key={headers[index]} data-label={headers[index]}>
								{value ? (
									value.toLocaleString(i18n.language)
								) : (
									<span className={styles.none}>—</span>
								)}
							</td>
						))}
						<td data-label={t('参考金额')}>
							{row.totals.cost === null ? (
								<span className={styles.none}>{t('没有单价')}</span>
							) : (
								formatCost(row.totals.cost)
							)}
						</td>
					</tr>
				))}
			</tbody>
		</table>
	)
}
