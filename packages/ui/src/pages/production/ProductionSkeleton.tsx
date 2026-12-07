import { Skeleton } from '../../components'
import { scoped } from '../../i18n'
import styles from './Production.module.css'

const t = scoped('production')

/**
 * 制作页冷启动骨架：摆出页头操作区、状态卡与章节列表的真实版面
 * （面板、行高、间距全部沿用正式样式的 tokens），快照到达时不发生
 * 布局跳动，替代 LoadingState 的居中菊花。
 */
export function ProductionSkeleton() {
	return (
		<div
			className={styles.flow}
			role="status"
			aria-label={t('正在读取制作状态…')}
		>
			<section className={`${styles.panel} ${styles.panelBody}`}>
				<div className={styles.statusGrid}>
					<div>
						<Skeleton width={72} height={11} />
						<Skeleton height={26} width="52%" />
						<Skeleton height={6} />
						<Skeleton width={128} height={13} />
					</div>
					<Skeleton width={64} height={24} radius="var(--radius-tag)" />
				</div>
			</section>
			<div className={styles.sectionHead}>
				<Skeleton width={96} height={11} />
			</div>
			<section className={styles.panel}>
				<ol className={styles.rows}>
					{[0, 1, 2, 3, 4].map((row) => (
						<li key={row}>
							<div className={styles.chapterRow}>
								<Skeleton width={18} height={11} />
								<Skeleton width={`${38 + ((row * 13) % 24)}%`} height={14} />
								<span className={styles.spacer} />
								<Skeleton width={56} height={12} />
							</div>
						</li>
					))}
				</ol>
			</section>
		</div>
	)
}
