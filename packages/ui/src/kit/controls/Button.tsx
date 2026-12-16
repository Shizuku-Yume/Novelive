import { LoaderCircle, type LucideIcon } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import styles from './Button.module.css'
import spinnerStyles from './Spinner.module.css'

export type ButtonVariant =
	| 'primary'
	| 'secondary'
	| 'ghost'
	| 'navigation'
	| 'danger'
	| 'unstyled'
export type ButtonSize = 'md' | 'sm'

const variantClass: Record<ButtonVariant, string> = {
	primary: styles.primary,
	secondary: styles.secondary,
	ghost: styles.ghost,
	navigation: styles.navigation,
	danger: styles.danger,
	// unstyled 不附带任何控件库类名：播放器快捷栏、整卡热区这类由页面
	// 自有样式完全接管外观的控件仍复用 Button 的类型/禁用/图标语义。
	unstyled: '',
}

/** 按钮外观类链：Button 与 ButtonLink 共用同一份实现，保证视觉完全一致 */
export function buttonClasses(
	variant: ButtonVariant = 'secondary',
	size: ButtonSize = 'md',
	className?: string,
): string {
	if (variant === 'unstyled') return className ?? ''
	return [
		styles.button,
		size === 'sm' && styles.sm,
		variantClass[variant],
		className,
	]
		.filter(Boolean)
		.join(' ')
}

export function Spinner({
	size = 16,
	className,
}: {
	size?: number
	className?: string
}) {
	return (
		<LoaderCircle
			className={[spinnerStyles.spin, className].filter(Boolean).join(' ')}
			size={size}
			strokeWidth={1.8}
			aria-hidden="true"
		/>
	)
}

export function Button({
	variant = 'secondary',
	size = 'md',
	icon: Icon,
	loading,
	disabled,
	type = 'button',
	className,
	children,
	...rest
}: Omit<ComponentProps<'button'>, 'children'> & {
	variant?: ButtonVariant
	size?: ButtonSize
	icon?: LucideIcon
	loading?: boolean
	children?: ReactNode
}) {
	return (
		<button
			{...rest}
			type={type}
			disabled={disabled || loading}
			className={buttonClasses(variant, size, className)}
		>
			{loading ? (
				<Spinner />
			) : (
				Icon && (
					<Icon
						size={variant === 'navigation' ? 18 : 16}
						strokeWidth={1.8}
						aria-hidden="true"
					/>
				)
			)}
			{children}
		</button>
	)
}
