import type { SourceCitation } from '@novelive/creator/contract'
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useState,
} from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { Citation } from '../../kit'
import type { LibrarySelection } from '../library'
import { useSessions } from '../sessions'
import { Reader, type ReaderHeader } from './Reader'
import s from './Source.module.css'

type Jump = { workId: string; citation: SourceCitation; restore: () => void }
const SourceContext = createContext<{
	jump?: Jump
	show: (value?: Jump) => void
} | null>(null)
export function SourceProvider({ children }: { children: ReactNode }) {
	const [jump, show] = useState<Jump>()
	const { pathname } = useLocation()
	useEffect(() => {
		if (pathname) show(undefined)
	}, [pathname])
	return (
		<SourceContext.Provider value={{ jump, show }}>
			{children}
		</SourceContext.Provider>
	)
}
function useSourceJump() {
	const context = useContext(SourceContext)
	const { active, open, closeWork } = useSessions()
	return (workId: string, citation: SourceCitation) => {
		if (!context) throw new Error('SourceProvider')
		const panel = document.querySelector(
			'[data-testid="shell-session"] [data-scroll-viewport]',
		)
		const scroll = panel?.scrollTop
		const origin = document.activeElement
		if (active) closeWork(active.workId)
		context.show({
			workId,
			citation,
			restore: () => {
				context.show(undefined)
				if (!active && origin instanceof HTMLElement)
					requestAnimationFrame(() => origin.focus({ preventScroll: true }))
				if (active) {
					open(active)
					if (scroll !== undefined) {
						const observer = new MutationObserver(() => {
							const area = document.querySelector(
								'[data-testid="shell-session"] [data-scroll-viewport]',
							)
							if (area && area.scrollHeight - area.clientHeight >= scroll) {
								observer.disconnect()
								requestAnimationFrame(() => {
									area.scrollTop = scroll
								})
							}
						})
						observer.observe(document.body, { subtree: true, childList: true })
						setTimeout(() => observer.disconnect(), 3000)
					}
				}
			},
		})
	}
}
export function SourceLink({
	label,
	excerpt,
	workId,
	citation,
}: {
	label: string
	excerpt?: string
	workId: string
	citation: SourceCitation
}) {
	const jump = useSourceJump()
	return (
		<Citation
			testId="source-link"
			label={label}
			excerpt={excerpt}
			onClick={() => jump(workId, citation)}
		/>
	)
}
function useReaderEscape(restore?: () => void) {
	const { active } = useSessions()
	useEffect(() => {
		if (!restore || active) return
		const back = (event: KeyboardEvent) => {
			if (
				event.key === 'Escape' &&
				!event.defaultPrevented &&
				!event.isComposing &&
				!(
					event.target instanceof HTMLInputElement &&
					event.target.type === 'search'
				) &&
				!document.querySelector(
					'[aria-modal="true"], [data-notifications-open="true"]',
				)
			) {
				event.preventDefault()
				restore()
			}
		}
		window.addEventListener('keydown', back, true)
		return () => window.removeEventListener('keydown', back, true)
	}, [restore, active])
}
// Keep the task mounted: returning from a citation must not reset scene selection, edits or scroll.
export function SourceLanding({ children }: { children: ReactNode }) {
	const jump = useContext(SourceContext)?.jump
	useReaderEscape(jump?.restore)
	return (
		<>
			<div className={s.original} hidden={!!jump}>
				{children}
			</div>
			{jump && (
				<Reader
					workId={jump.workId}
					citation={jump.citation}
					back={jump.restore}
				/>
			)}
		</>
	)
}
export function Source({
	selectedWork,
	back,
	header,
}: {
	selectedWork?: LibrarySelection
	back?: () => void
	header?: ReaderHeader
}) {
	const visit = useSourceJump()
	const jump = useContext(SourceContext)?.jump
	useReaderEscape(jump ? undefined : back)
	return selectedWork && !selectedWork.imported ? (
		<Reader
			key={selectedWork.workId}
			visit={visit}
			workId={selectedWork.workId}
			back={back}
			header={header}
		/>
	) : (
		<Navigate to="/" replace />
	)
}
