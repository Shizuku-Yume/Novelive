import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, useMemo, useState } from 'react'
import { ScrollArea } from '../layout/ScrollArea'
import styles from './DataTable.module.css'

export interface DataTableColumn<T> {
	readonly id: string
	readonly header: ReactNode
	/** 单元格与表头对齐；缺省 start */
	readonly align?: 'start' | 'end'
	/** 数字列：.tabular-nums 等宽对齐 */
	readonly numeric?: boolean
	/** 开启客户端列排序（需 sortValue 或 render 返回 string | number） */
	readonly sortable?: boolean
	readonly sortValue?: (row: T) => string | number
	readonly render: (row: T) => ReactNode
}

export interface DataTableProps<T> {
	columns: readonly DataTableColumn<T>[]
	rows: readonly T[]
	getRowId: (row: T) => string
	onRowClick?: (row: T) => void
	empty?: ReactNode
	ariaLabel?: string
	className?: string
	testId?: string
}

type SortState<T> = {
	column: DataTableColumn<T>
	dir: 'asc' | 'desc'
}

/** 通用数据表：hairline 行线、可排序表头（aria-sort）、横向窄口收进 ScrollArea。 */
export function DataTable<T>({
	columns,
	rows,
	getRowId,
	onRowClick,
	empty,
	ariaLabel,
	className,
	testId,
}: DataTableProps<T>) {
	const [sort, setSort] = useState<SortState<T> | null>(null)

	const sortedRows = useMemo(() => {
		if (!sort) return rows
		const { column, dir } = sort
		const key = (row: T): string | number => {
			if (column.sortValue) return column.sortValue(row)
			const rendered = column.render(row)
			return typeof rendered === 'number' || typeof rendered === 'string'
				? rendered
				: ''
		}
		return [...rows].sort((a, b) => {
			const ka = key(a)
			const kb = key(b)
			const cmp =
				typeof ka === 'number' && typeof kb === 'number'
					? ka - kb
					: String(ka).localeCompare(String(kb))
			return dir === 'asc' ? cmp : -cmp
		})
	}, [rows, sort])

	const toggleSort = (column: DataTableColumn<T>) =>
		setSort((cur) =>
			cur?.column.id !== column.id
				? { column, dir: 'asc' }
				: cur.dir === 'asc'
					? { column, dir: 'desc' }
					: null,
		)

	const onRowKey = (row: T) => (event: KeyboardEvent<HTMLTableRowElement>) => {
		if (
			onRowClick &&
			(event.key === 'Enter' || event.key === ' ') &&
			event.target === event.currentTarget
		) {
			event.preventDefault()
			onRowClick(row)
		}
	}

	return (
		<ScrollArea
			direction="horizontal"
			fade={false}
			className={[styles.viewport, className].filter(Boolean).join(' ')}
			testId={testId}
		>
			<table className={styles.table} aria-label={ariaLabel}>
				<thead>
					<tr>
						{columns.map((col) => {
							const sorted = sort?.column.id === col.id
							return (
								<th
									key={col.id}
									data-align={col.align}
									aria-sort={
										sorted
											? sort.dir === 'asc'
												? 'ascending'
												: 'descending'
											: undefined
									}
								>
									{col.sortable ? (
										<button
											type="button"
											className={styles.sortButton}
											onClick={() => toggleSort(col)}
										>
											{col.header}
											{sorted ? (
												sort.dir === 'asc' ? (
													<ArrowUp
														size={13}
														strokeWidth={1.8}
														aria-hidden="true"
													/>
												) : (
													<ArrowDown
														size={13}
														strokeWidth={1.8}
														aria-hidden="true"
													/>
												)
											) : (
												<ArrowUpDown
													size={13}
													strokeWidth={1.8}
													aria-hidden="true"
													className={styles.sortHint}
												/>
											)}
										</button>
									) : (
										col.header
									)}
								</th>
							)
						})}
					</tr>
				</thead>
				<tbody>
					{sortedRows.map((row) => (
						<tr
							key={getRowId(row)}
							className={onRowClick ? styles.clickable : undefined}
							tabIndex={onRowClick ? 0 : undefined}
							onClick={onRowClick ? () => onRowClick(row) : undefined}
							onKeyDown={onRowKey(row)}
						>
							{columns.map((col) => (
								<td
									key={col.id}
									data-align={col.align}
									className={col.numeric ? 'tabular-nums' : undefined}
								>
									{col.render(row)}
								</td>
							))}
						</tr>
					))}
					{sortedRows.length === 0 ? (
						<tr>
							<td
								className={styles.empty}
								colSpan={Math.max(columns.length, 1)}
							>
								{empty ?? '—'}
							</td>
						</tr>
					) : null}
				</tbody>
			</table>
		</ScrollArea>
	)
}
