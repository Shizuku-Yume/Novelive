import type { StoryWorld } from '@novelive/creator/contract'
import { UserRound } from 'lucide-react'
import s from './story.module.css'

/** 从立绘上取头像：放大到头部，贴着画面顶端。 */
export function Portrait({ asset }: { asset?: StoryWorld['assets'][number] }) {
	return (
		<span
			className={s.portrait}
			data-small={(asset?.stature ?? 1) < 0.5 || undefined}
		>
			{asset ? (
				<img src={window.novelive.resourceUrl(asset.path)} alt="" />
			) : (
				<UserRound size={18} strokeWidth={1.8} aria-hidden="true" />
			)}
		</span>
	)
}
