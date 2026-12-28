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
import { scoped } from '../../i18n'
import styles from './Toast.module.css'

const t = scoped('kit')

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

const MAX_ACTIVE_TOASTS = 3

const ToastContext = createContext<ToastFn>(() => {})

export function useToast(): ToastFn {
	return useContext(ToastContext)
}

export function ToastProvider({ children }: { children: ReactNode }) {
	const [items, setItems] = useState<ToastItem[]>([])
	const timersRef = useRef<Map<number, number>>(new Map())
	const activeNoticeRef = useRef<{ id: number; text: string } | null>(null)

	const dismiss = useCallback((id: number) => {
		if (activeNoticeRef.current?.id === id) activeNoticeRef.current = null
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
			// 同文案短时提示原地刷新计时，不重复堆叠遮挡内容。
			if (!action && activeNoticeRef.current?.text === text) {
				const existingId = activeNoticeRef.current.id
				const prevTimer = timersRef.current.get(existingId)
				if (prevTimer !== undefined) window.clearTimeout(prevTimer)
				const refreshed = window.setTimeout(() => dismiss(existingId), 2400)
				timersRef.current.set(existingId, refreshed)
				return
			}
			const id = Date.now() + Math.random()
			if (!action && activeNoticeRef.current !== null) {
				const prevId = activeNoticeRef.current.id
				const prevTimer = timersRef.current.get(prevId)
				if (prevTimer !== undefined) {
					window.clearTimeout(prevTimer)
					timersRef.current.delete(prevId)
				}
				activeNoticeRef.current = null
			}
			setItems((prev) => {
				// 同文案同动作的持久提示不堆叠；纯通知 latest-wins 且立即替换旧纯通知，
				// 避免快速连续操作时多条短时提示叠放遮挡底部内容，同时保留重要持久动作通知。
				if (
					action &&
					prev.some(
						(item) => item.action && item.text === text && !item.exiting,
					)
				)
					return prev
				const base = action ? prev : prev.filter((item) => Boolean(item.action))
				return [...base, { id, text, icon, action }]
			})
			// 带动作的提示等用户做决定，不自动消失；纯通知照常自动关闭。
			if (!action) {
				activeNoticeRef.current = { id, text }
				const autoTimer = window.setTimeout(() => dismiss(id), 2400)
				timersRef.current.set(id, autoTimer)
			}
		},
		[dismiss],
	)

	useEffect(() => {
		const active = items.filter((toast) => !toast.exiting)
		if (active.length <= MAX_ACTIVE_TOASTS) return
		const overflow = active.length - MAX_ACTIVE_TOASTS
		const transient = active.filter((toast) => !toast.action)
		const persistent = active.filter((toast) => toast.action)
		for (const toast of [...transient, ...persistent].slice(0, overflow)) {
			dismiss(toast.id)
		}
	}, [items, dismiss])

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
			<div
				role="status"
				aria-live="polite"
				className={styles.stack}
				data-toast-stack
			>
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
