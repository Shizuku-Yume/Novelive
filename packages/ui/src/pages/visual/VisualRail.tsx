import { CircleAlert, CircleCheck, PenLine } from 'lucide-react'
import { memo } from 'react'
import { InfoTooltip, ScrollArea, Spinner } from '../../components'
import { Toggle } from '../../components/Form'
import { scoped } from '../../i18n'
import { visualCardName } from './FinalizeAllButton'
import type { Visual, VisualCard, VisualGroup } from './types'
import type { VisualSections } from './useVisualWorkbench'
import styles from './Visual.module.css'

const t = scoped('visual')

/**
 * 行尾状态图标（研究 §一：静态 lucide，不用圆点）：
 * 失败 > 生成中 > 定稿 > 草稿。出图失败是要创作者动手的信号，压过一切；
 * 生成中是明确的等待过程（细线 Spinner，DESIGN.md 动效规则）；都没有时
 * 才是状态本身。失败与生成中都来自候选组的实时字段，不随定稿状态变。
 */
function rowStatus(
	card: VisualCard,
	groups: readonly VisualGroup[],
	preparationRunning: boolean,
): 'failed' | 'generating' | 'final' | 'draft' {
	if (
		groups.some(
			(group) =>
				(group.failed ?? 0) > 0 || group.error || group.autoRetryGivenUp,
		)
	)
		return 'failed'
	if (groups.some((group) => group.drawing === true)) return 'generating'
	// 准备阶段的候选批次在画首批：卡还没有任何版本时，准备运行即生成中；
	// 已有版本的卡等批次落库后自然脱离（重画走 group.drawing）。
	if (
		preparationRunning &&
		card.status === 'draft' &&
		!groups.some((group) => group.versions.length > 0)
	)
		return 'generating'
	return card.status === 'final' ? 'final' : 'draft'
}

/** 副行：草稿带最新版本号（「草稿 · v3」），定稿只有状态词；还没有候选的版本号省略。 */
function subline(card: VisualCard, groups: readonly VisualGroup[]): string {
	if (card.status === 'final') return t('定稿')
	let latest = 0
	for (const group of groups)
		for (const version of group.versions)
			if (version.version > latest) latest = version.version
	return latest > 0 ? t('草稿 · v{{value}}', { value: latest }) : t('草稿')
}

const RailRow = memo(function RailRow({
	card,
	visual,
	groups,
	preparationRunning,
	selected,
	onSelect,
}: {
	card: VisualCard
	visual: Visual
	groups: readonly VisualGroup[]
	preparationRunning: boolean
	selected: boolean
	onSelect(cardId: string): void
}) {
	const status = rowStatus(card, groups, preparationRunning)
	const StatusIcon =
		status === 'failed'
			? CircleAlert
			: status === 'final'
				? CircleCheck
				: PenLine
	return (
		<button
			type="button"
			className={styles.railRow}
			data-testid={`visual-rail-item-${card.cardId}`}
			data-status={status}
			aria-current={selected ? 'true' : undefined}
			onClick={() => onSelect(card.cardId)}
		>
			<span className={styles.railRowBody}>
				<span className={styles.railRowTitle}>
					{visualCardName(visual, card)}
				</span>
				<span className={styles.railRowSub}>{subline(card, groups)}</span>
			</span>
			<span className={styles.railRowStatus} data-tone={status}>
				{status === 'generating' ? (
					<Spinner size={15} />
				) : (
					<StatusIcon size={15} strokeWidth={1.8} aria-hidden="true" />
				)}
			</span>
		</button>
	)
})

/**
 * 左栏（220px）：「画风」固定第一行，下面是第一章出场的主要角色（快照
 * 顺序），其余角色收在「其余角色」分组标签后；栏底是「自动定稿」开关
 * ——与作品设置抽屉里的同一个值（同一份 work.json 设置读写路径）。
 */
export function VisualRail({
	visual,
	sections,
	groupsOf,
	preparationRunning,
	selectedId,
	onSelect,
	autoFinalize,
}: {
	visual: Visual
	sections: VisualSections
	groupsOf(cardId: string): readonly VisualGroup[]
	preparationRunning: boolean
	selectedId: string
	onSelect(cardId: string): void
	autoFinalize: {
		loaded: boolean
		on: boolean
		saving: boolean
		toggle(next: boolean): void
	}
}) {
	return (
		<nav
			className={styles.rail}
			data-testid="visual-rail"
			aria-label={t('视觉设定卡片')}
		>
			<ScrollArea className={styles.railScroll}>
				<div className={styles.railList}>
					{sections.style && (
						<RailRow
							card={sections.style}
							visual={visual}
							groups={groupsOf('style')}
							preparationRunning={preparationRunning}
							selected={selectedId === 'style'}
							onSelect={onSelect}
						/>
					)}
					{sections.firstChapter.map((card) => (
						<RailRow
							key={card.cardId}
							card={card}
							visual={visual}
							groups={groupsOf(card.cardId)}
							preparationRunning={preparationRunning}
							selected={selectedId === card.cardId}
							onSelect={onSelect}
						/>
					))}
					{sections.other.length > 0 && (
						<>
							<span className={`label-caps label-caps-zh ${styles.railGroup}`}>
								{t('其余角色')}
							</span>
							{sections.other.map((card) => (
								<RailRow
									key={card.cardId}
									card={card}
									visual={visual}
									groups={groupsOf(card.cardId)}
									preparationRunning={preparationRunning}
									selected={selectedId === card.cardId}
									onSelect={onSelect}
								/>
							))}
						</>
					)}
				</div>
			</ScrollArea>
			<div className={styles.railFooter}>
				<span className={styles.railFooterLabel}>
					{t('自动定稿')}
					<InfoTooltip
						label={t('自动定稿说明')}
						text={t(
							'打开后，每张卡的候选准备好时会自动定稿；画风与第一章主要角色全部定稿后会自动开始制作第一章。',
						)}
					/>
				</span>
				<Toggle
					on={autoFinalize.on}
					disabled={!autoFinalize.loaded || autoFinalize.saving}
					aria-label={t('自动定稿')}
					data-testid="visual-auto-finalize"
					onChange={(next) => autoFinalize.toggle(next)}
				/>
			</div>
		</nav>
	)
}
