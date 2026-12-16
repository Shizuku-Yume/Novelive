import type { LucideIcon } from 'lucide-react'
import type { ComponentProps } from 'react'
import styles from './IconButton.module.css'

export type IconButtonSize = 'md' | 'header' | 'sm' | 'window'
export type IconButtonVariant = 'ghost' | 'secondary' | 'primary'

const iconButtonSizeClass: Record<IconButtonSize, string | undefined> = {
	md: undefined,
	header: styles.iconHeader,
	sm: styles.iconSm,
	window: styles.iconWindow,
}

const iconButtonVariantClass: Record<IconButtonVariant, string | undefined> = {
	ghost: undefined,
	secondary: styles.iconSecondary,
	primary: styles.iconPrimary,
}

/** 纯图标钮：默认 32px，页头档 36px，小档 28px，窗口控件档 46×28px；aria-label/title 由 label 一并给出。 */
export function IconButton({
	icon: Icon,
	label,
	size = 'md',
	iconSize,
	mirrorIcon,
	variant = 'ghost',
	className,
	...rest
}: Omit<ComponentProps<'button'>, 'children'> & {
	icon: LucideIcon
	label: string
	size?: IconButtonSize
	iconSize?: number
	mirrorIcon?: boolean
	variant?: IconButtonVariant
}) {
	return (
		<button
			type="button"
			aria-label={label}
			{...rest}
			title={'title' in rest ? rest.title : label}
			className={[
				styles.icon,
				iconButtonSizeClass[size],
				iconButtonVariantClass[variant],
				className,
			]
				.filter(Boolean)
				.join(' ')}
		>
			<Icon
				className={mirrorIcon ? styles.mirror : undefined}
				size={iconSize ?? (size === 'header' ? 18 : size === 'sm' ? 14 : 16)}
				strokeWidth={1.8}
				aria-hidden="true"
			/>
		</button>
	)
}
