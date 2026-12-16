import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { Card } from '../content/Card'
import { CREW_ROLE_META, type CrewRoleId } from '../media/crewRoles'
import { RoleAvatar } from '../media/RoleAvatar'
import styles from './NeedGrid.module.css'

export interface NeedGridItem {
	readonly id: string
	readonly proposalId?: string
	/** 负责处理的制作组职务（头像 + 角色名） */
	readonly role: CrewRoleId
	/** 覆盖默认职务名 */
	readonly roleLabel?: string
	readonly title: string
	readonly detail?: string
	/** 紧急/出错项：标题用 --color-error 强调 */
	readonly urgent?: boolean
}

export interface NeedGridProps {
	/** 区块标题（如「需要你」） */
	heading?: ReactNode
	items: readonly NeedGridItem[]
	onSelect?: (id: string) => void
	className?: string
	testId?: string
}

/** 「需要你」事项网格：职务头像 + 角色名 + 标题/说明的待处理卡片。 */
export function NeedGrid({
	heading,
	items,
	onSelect,
	className,
	testId,
}: NeedGridProps) {
	return (
		<div
			className={[styles.root, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			{heading ? <h2 className={styles.heading}>{heading}</h2> : null}
			<div
				className={styles.grid}
				data-count={items.length === 1 ? 'single' : undefined}
			>
				{items.map((item) => (
					<Card
						key={item.id}
						data-proposal-id={item.proposalId}
						padding="compact"
						interactive
						className={styles.card}
						onClick={() => onSelect?.(item.id)}
					>
						<div className={styles.top}>
							<RoleAvatar role={item.role} size="sm" decorative />
							<span className={styles.role}>
								{item.roleLabel ?? CREW_ROLE_META[item.role].label}
							</span>
							<ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />
						</div>
						<div className={styles.body}>
							<strong
								className={[styles.title, item.urgent && styles.urgent]
									.filter(Boolean)
									.join(' ')}
							>
								{item.title}
							</strong>
							{item.detail ? (
								<p className={styles.detail}>{item.detail}</p>
							) : null}
						</div>
					</Card>
				))}
			</div>
		</div>
	)
}
