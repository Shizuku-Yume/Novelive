import type { SentenceRef } from '@novelive/player/contract'
import { MessageCircle, Quote } from 'lucide-react'
import { useEffect, useState } from 'react'
import { scoped } from '../../../i18n'
import { Button, SelectionToolbar, useToast } from '../../../kit'
import { useSessions } from '../../sessions'
import type { ControlChapter } from './control-types'
import type { PlayerControlsController } from './controller'
import { sentenceKey } from './minimal-controller'

const t = scoped('player')

type Dialogue = {
	position: SentenceRef
	line: string
	x: number
	y: number
	selection?: { startOffset: number; endOffset: number; excerpt: string }
}

// 显示层按字形拆成 span。注音和隐藏的排版副本都不属于台词偏移。
function plain(range: Range) {
	const part = range.cloneContents()
	for (const reading of part.querySelectorAll('rt')) reading.remove()
	return part.textContent
}

export function useDialogue(
	surface: HTMLElement | null,
	controller: PlayerControlsController | undefined,
	enabled: boolean,
) {
	const [dialogue, setDialogue] = useState<Dialogue>()
	useEffect(() => {
		if (!enabled || !surface || !controller) return
		surface.dataset.selectDialogue = 'true'
		const read = () => {
			const display = surface.querySelector('.nl-player-text .nl-text-display')
			const position = controller.frame().position
			if (!position || !display) return
			const range = document.createRange()
			range.selectNodeContents(display)
			return { position, display, line: plain(range) }
		}
		const selection = () => {
			const selected = document.getSelection()
			if (!selected?.rangeCount || selected.isCollapsed) return
			const range = selected.getRangeAt(0)
			const current = read()
			if (!current?.display.contains(range.commonAncestorContainer)) return
			const excerpt = plain(range)
			if (!excerpt.trim()) return
			const prefix = range.cloneRange()
			prefix.selectNodeContents(current.display)
			prefix.setEnd(range.startContainer, range.startOffset)
			const startOffset = plain(prefix).length
			const rect = range.getBoundingClientRect()
			return {
				position: current.position,
				line: current.line,
				x: rect.left + rect.width / 2,
				y: rect.top,
				selection: {
					startOffset,
					endOffset: startOffset + excerpt.length,
					excerpt,
				},
			}
		}
		const changed = () => {
			const next = selection()
			// 右键在字形上还会产生一次折叠选区事件。只有选区浮条随选区消失。
			setDialogue(
				(current) => next ?? (current?.selection ? undefined : current),
			)
		}
		const context = (event: MouseEvent) => {
			if (
				!(
					event.target instanceof Element &&
					event.target.closest('.nl-text-display [data-glyph]')
				)
			)
				return
			const current = read()
			if (!current) return
			event.preventDefault()
			event.stopPropagation()
			setDialogue(
				selection() ?? {
					position: current.position,
					line: current.line,
					x: event.clientX,
					y: event.clientY,
				},
			)
		}
		const click = (event: MouseEvent) => {
			if (selection()) event.stopPropagation()
			else setDialogue(undefined)
		}
		const unsubscribe = controller.subscribe(() => {
			const position = controller.frame().position
			setDialogue((current) =>
				current &&
				position &&
				sentenceKey(current.position) === sentenceKey(position)
					? current
					: undefined,
			)
		})
		document.addEventListener('selectionchange', changed)
		window.addEventListener('resize', changed)
		surface.addEventListener('contextmenu', context, true)
		surface.addEventListener('click', click, true)
		return () => {
			unsubscribe()
			document.removeEventListener('selectionchange', changed)
			window.removeEventListener('resize', changed)
			surface.removeEventListener('contextmenu', context, true)
			surface.removeEventListener('click', click, true)
			delete surface.dataset.selectDialogue
			setDialogue(undefined)
		}
	}, [surface, controller, enabled])
	return { dialogue, setDialogue }
}

export function DialogueActions({
	workId,
	chapters,
	dialogue,
	close,
}: {
	workId: string
	chapters: ControlChapter[]
	dialogue: Dialogue
	close: () => void
}) {
	const { open, active } = useSessions()
	const toast = useToast()
	const { position, line, selection, x, y } = dialogue
	function discuss(ask: boolean) {
		const { chapterId, sceneId, sentenceId } = position
		const chapter = chapters.find((item) => item.chapterId === chapterId)
		if (!chapter?.publication?.publicationId) {
			toast(t('本章已经更新，请重新查看。'))
			return
		}
		const { publicationId, chapterRevision } = chapter.publication
		const conversation = !ask && active?.workId === workId ? active : undefined
		open({
			workId,
			role: conversation?.role ?? 'producer',
			sessionId: conversation?.sessionId,
			anchorKind: conversation?.anchorKind,
			anchorId: conversation?.anchorId,
			page: {
				workId,
				view: 'player',
				chapterId,
				publicationRef: { workId, chapterId, publicationId, chapterRevision },
			},
			focus: {
				...position,
				kind: 'sentence',
				id: sentenceId,
				label: line,
				objectRevision: chapterRevision,
			},
			citations: selection
				? [
						{
							...selection,
							label: chapter.title,
							target: {
								kind: 'sentence',
								id: sentenceId,
								chapterId,
								sceneId,
								revision: chapterRevision,
							},
						},
					]
				: undefined,
		})
		close()
	}
	return (
		<SelectionToolbar open x={x} y={y} testId="player-selection">
			<Button
				size="sm"
				variant="ghost"
				icon={MessageCircle}
				onMouseDown={(event) => event.preventDefault()}
				onClick={() => discuss(true)}
			>
				{selection ? t('问制作组') : t('问这一句')}
			</Button>
			{selection && (
				<Button
					size="sm"
					variant="ghost"
					icon={Quote}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => discuss(false)}
				>
					{t('引用到对话')}
				</Button>
			)}
		</SelectionToolbar>
	)
}
