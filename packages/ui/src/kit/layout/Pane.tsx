import type { ReactNode } from 'react'
import styles from './Pane.module.css'
import { ScrollArea } from './ScrollArea'

export type PaneWidth =
	| 'main'
	| 240
	| 260
	| 280
	| 300
	| 320
	| 340
	| 420
	| 'index'
	| 'error-actions'
	| 'nav'
	| 'aside'
	| 'inspector'
	| 'export'
	| 'form'

export type PaneBreakpoint = 1440 | 1600
export type PanePadding = 'default' | 'compact' | 'none'
export type PaneTone = 'raised' | 'sunken'

export interface PaneProps {
	width?: PaneWidth
	/** 主列背景层级（仅 width="main" 生效）：默认 raised，卡网格主列用 sunken 与卡片分层。 */
	tone?: PaneTone
	padding?: PanePadding
	scroll?: boolean
	fade?: boolean
	collapseBelow?: PaneBreakpoint
	collapsedAside?: ReactNode
	collapsedAsideBelow?: PaneBreakpoint
	ariaLabel?: string
	className?: string
	contentClassName?: string
	testId?: string
	viewportTestId?: string
	children?: ReactNode
}

const paneWidthClass: Record<Exclude<PaneWidth, 'main'>, string> = {
	240: styles.w240,
	260: styles.w260,
	280: styles.w280,
	300: styles.w300,
	320: styles.w320,
	340: styles.w340,
	420: styles.w420,
	index: styles.wIndex,
	'error-actions': styles.wErrorActions,
	nav: styles.wNav,
	aside: styles.wAside,
	inspector: styles.wInspector,
	export: styles.wExport,
	form: styles.wForm,
}

const panePaddingClass: Record<PanePadding, string> = {
	default: styles.padDefault,
	compact: styles.padCompact,
	none: styles.padNone,
}

const collapseBelowClass: Record<PaneBreakpoint, string> = {
	1440: styles.collapseBelow1440,
	1600: styles.collapseBelow1600,
}

const collapsedAsideBelowClass: Record<PaneBreakpoint, string> = {
	1440: styles.collapsedAsideBelow1440,
	1600: styles.collapsedAsideBelow1600,
}

/** T2 工作台列容器：支持固定宽/主列、独立滚动、1440/1600 断点收起与收起区回流。 */
export function Pane({
	width = 'main',
	tone = 'raised',
	padding = 'default',
	scroll = true,
	fade = true,
	collapseBelow,
	collapsedAside,
	collapsedAsideBelow = 1600,
	ariaLabel,
	className,
	contentClassName,
	testId,
	viewportTestId,
	children,
}: PaneProps) {
	const isMain = width === 'main'
	const padClass = panePaddingClass[padding]

	const paneClasses = [
		styles.pane,
		isMain ? styles.main : styles.fixed,
		isMain ? undefined : paneWidthClass[width],
		collapseBelow ? collapseBelowClass[collapseBelow] : undefined,
		scroll ? undefined : padClass,
		scroll ? undefined : contentClassName,
		className,
	]
		.filter(Boolean)
		.join(' ')

	const asideNode = collapsedAside ? (
		<div
			className={`${styles.collapsedAside} ${collapsedAsideBelowClass[collapsedAsideBelow]}`}
			data-collapsed-aside=""
		>
			{collapsedAside}
		</div>
	) : null

	const innerContent = scroll ? (
		<ScrollArea
			className={styles.scroll}
			viewportClassName={
				contentClassName ? `${padClass} ${contentClassName}` : padClass
			}
			fade={fade}
			viewportTestId={viewportTestId}
		>
			{asideNode}
			{children}
		</ScrollArea>
	) : (
		<>
			{asideNode}
			{children}
		</>
	)

	if (ariaLabel) {
		return (
			<section
				className={paneClasses}
				aria-label={ariaLabel}
				data-pane-width={String(width)}
				data-tone={isMain ? tone : undefined}
				data-testid={testId}
			>
				{innerContent}
			</section>
		)
	}

	return (
		<div
			className={paneClasses}
			data-pane-width={String(width)}
			data-tone={isMain ? tone : undefined}
			data-testid={testId}
		>
			{innerContent}
		</div>
	)
}
