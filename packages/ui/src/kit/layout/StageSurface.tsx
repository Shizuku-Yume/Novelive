import type { ComponentProps } from 'react'
import s from './StageSurface.module.css'
/** T3 舞台挂载面：仅此层与播放器生成的画面和文字视口共享样式约定。 */
export function StageSurface({ className, ...props }: ComponentProps<'div'>) {
	return (
		<div
			{...props}
			className={[s.surface, className].filter(Boolean).join(' ')}
		/>
	)
}
