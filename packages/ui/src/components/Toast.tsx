import type { LucideIcon } from 'lucide-react'
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from 'react'
import { scoped } from '../i18n'
import styles from './Toast.module.css'

const t = scoped('components')

/** 提示可以携带一个可执行动作（如「前往查看」）：此时不再自动消失。 */
export type ToastAction = {
	label: string
	run(): void
}

export type ToastFn = (
	text: string,
	icon?: LucideIcon,
	action?: ToastAction,
) => void

interface ToastItem {
	id: number
	text: string
	icon?: LucideIcon
	action?: ToastAction
	exiting?: boolean
}

const ToastContext = createContext<ToastFn>(() => {})

export function useToast(): ToastFn {
	return useContext(ToastContext)
}

export function ToastProvider({ children }: { children: ReactNode }) {
	const [items, setItems] = useState<ToastItem[]>([])
	const timersRef = useRef<Map<number, number>>(new Map())

	const dismiss = useCallback((id: number) => {
		const existing = timersRef.current.get(id)
		if (existing !== undefined) {
			window.clearTimeout(existing)
			timersRef.current.delete(id)
		}
		setItems((prev) =>
			prev.map((toast) =>
				toast.id === id ? { ...toast, exiting: true } : toast,
			),
		)
		const removeTimer = window.setTimeout(() => {
			timersRef.current.delete(id)
			setItems((prev) => prev.filter((toast) => toast.id !== id))
		}, 200)
		timersRef.current.set(id, removeTimer)
	}, [])

	const push = useCallback<ToastFn>(
		(text, icon, action) => {
			const id = Date.now() + Math.random()
			setItems((prev) => {
				// 同文案同动作的持久提示不堆叠：修复路径只有一条，重复行
				// 只会把后续内容往下挤（同一错误在创作者修复前反复出现时
				// 尤其明显，比如配置没修好就连点几次开始制作）。纯通知仍
				// 按出现次数逐条展示、逐条自动关闭。
				if (
					action &&
					prev.some(
						(item) => item.action && item.text === text && !item.exiting,
					)
				)
					return prev
				return [...prev, { id, text, icon, action }]
			})
			// 带动作的提示等用户做决定，不自动消失；纯通知照常自动关闭。
			if (!action) {
				const autoTimer = window.setTimeout(() => dismiss(id), 2400)
				timersRef.current.set(id, autoTimer)
			}
		},
		[dismiss],
	)

	useEffect(() => {
		const timers = timersRef.current
		return () => {
			for (const timer of timers.values()) window.clearTimeout(timer)
			timers.clear()
		}
	}, [])

	return (
		<ToastContext.Provider value={push}>
			{children}
			<div role="status" aria-live="polite" className={styles.stack}>
				{items.map((toast) => {
					const Icon = toast.icon
					if (toast.action)
						// 带动作的提示不是整体可点：动作按钮执行并关闭，× 仅关闭，
						// 避免用户想关掉提示却误触发跳转。
						return (
							<div
								key={toast.id}
								className={`glass-panel ${styles.toast}`}
								data-state={toast.exiting ? 'exit' : 'enter'}
							>
								{Icon ? (
									<Icon size={16} strokeWidth={1.8} aria-hidden="true" />
								) : null}
								{toast.text}
								<button
									type="button"
									className={styles.action}
									onClick={() => {
										const action = toast.action
										dismiss(toast.id)
										action?.run()
									}}
								>
									{toast.action.label}
								</button>
								<button
									type="button"
									className={styles.close}
									onClick={() => dismiss(toast.id)}
									aria-label={t('关闭')}
									title={t('点击关闭')}
								>
									×
								</button>
							</div>
						)
					return (
						<button
							key={toast.id}
							type="button"
							className={`glass-panel ${styles.toast}`}
							data-state={toast.exiting ? 'exit' : 'enter'}
							onClick={() => dismiss(toast.id)}
							title={t('点击关闭')}
						>
							{Icon ? (
								<Icon size={16} strokeWidth={1.8} aria-hidden="true" />
							) : null}
							{toast.text}
						</button>
					)
				})}
			</div>
		</ToastContext.Provider>
	)
}
