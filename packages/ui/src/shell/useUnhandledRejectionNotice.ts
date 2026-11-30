import { useEffect } from 'react'
import { type HumanizedError, humanizeError } from '../format/errors'

/**
 * 最后一道错误边界：UI 事件处理与后台轮询各自在真实边界上把错误转成可见结果，
 * 但浮空 promise（fire-and-forget 链上的裸重抛或缺失的 rejection handler）
 * 仍可能漏出未处理 rejection。这里把每一条 humanize 后交给调用方展示
 * （AppShell 渲染为带「详细信息」的 ErrorNotice），并 preventDefault 抑制
 * 控制台噪音。这不是吞错：错误以人话文案 + 原始原因呈现在界面上。
 */
export function useUnhandledRejectionNotice(
	notify: (error: HumanizedError) => void,
) {
	useEffect(() => {
		const onRejection = (event: PromiseRejectionEvent) => {
			notify(humanizeError(event.reason))
			event.preventDefault()
		}
		window.addEventListener('unhandledrejection', onRejection)
		return () => window.removeEventListener('unhandledrejection', onRejection)
	}, [notify])
}
