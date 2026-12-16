import type { SourceCitation } from '@novelive/creator/contract'
import { BookOpen, NotebookPen } from 'lucide-react'
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { Button, Citation } from '../../kit'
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
export function useSourceJump() {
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
// Keep the task mounted: returning from a citation must not reset scene selection, edits or scroll.
export function SourceLanding({ children }: { children: ReactNode }) {
	const jump = useContext(SourceContext)?.jump
	const { active } = useSessions()
	useEffect(() => {
		if (!jump || active) return
		const back = (event: KeyboardEvent) => {
			if (
				event.key === 'Escape' &&
				!(
					event.target instanceof HTMLInputElement &&
					event.target.type === 'search'
				) &&
				!document.querySelector('[aria-modal="true"]')
			) {
				event.preventDefault()
				jump.restore()
			}
		}
		window.addEventListener('keydown', back, true)
		return () => window.removeEventListener('keydown', back, true)
	}, [jump, active])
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
export function DocumentNav() {
	const { t } = useTranslation('source')
	const go = useNavigate()
	const { pathname } = useLocation()
	return (
		<>
			{[
				{ path: '/source', icon: BookOpen, label: t('原文') },
				{ path: '/script', icon: NotebookPen, label: t('剧本') },
			].map(({ path, icon, label }) => (
				<Button
					key={path}
					variant="navigation"
					icon={icon}
					aria-current={path === pathname ? 'page' : undefined}
					onClick={() => go(path)}
				>
					{label}
				</Button>
			))}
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
