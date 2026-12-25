import { ChevronDown } from 'lucide-react'
import { type RefObject, useLayoutEffect, useRef } from 'react'
import s from './NextGlyph.module.css'

/** 文字出完后的「继续」提示，跟在最后一个字后面。 */
export function NextGlyph({
	host,
}: {
	host: RefObject<HTMLDivElement | null>
}) {
	const glyph = useRef<HTMLSpanElement>(null)
	useLayoutEffect(() => {
		const span = glyph.current
		const main = span?.offsetParent
		const surface = host.current
		if (!span || !main || !surface) return
		const place = () => {
			const viewport = surface.querySelector<HTMLElement>('.nl-player-text')
			if (!viewport) return
			const display = viewport.querySelector<HTMLElement>('.nl-text-display')
			const revealed = Number(viewport.dataset.revealed ?? 0)
			const last = display?.querySelector<HTMLElement>(
				`[data-glyph="${revealed - 1}"]`,
			)
			if (!last) return
			const bounds = main.getBoundingClientRect()
			const rect = last.getBoundingClientRect()
			const size = span.offsetHeight || 13
			span.style.left = `${rect.right - bounds.left + 10}px`
			span.style.top = `${rect.top - bounds.top + (rect.height - size) / 2}px`
			span.style.visibility = 'visible'
		}
		span.style.visibility = 'hidden'
		place()
		const frame = requestAnimationFrame(place)
		const observer = new MutationObserver(place)
		observer.observe(surface, {
			subtree: true,
			childList: true,
			attributes: true,
		})
		window.addEventListener('resize', place)
		return () => {
			cancelAnimationFrame(frame)
			observer.disconnect()
			window.removeEventListener('resize', place)
		}
	}, [host])
	return (
		<span ref={glyph} className={s.glyph} aria-hidden="true">
			<ChevronDown size={14} strokeWidth={1.8} />
		</span>
	)
}
