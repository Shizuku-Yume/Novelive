import type {
	MessageFocusDto,
	SessionCitation,
} from '@novelive/creator/contract'
import { MessageCircle, Quote } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { scoped } from '../../i18n'
import { Button, SelectionToolbar } from '../../kit'
import { useSessions } from '../sessions'
import type { Archive } from './api'

const t = scoped('bible')

type Selected = {
	focus: MessageFocusDto
	citation: SessionCitation
	x: number
	y: number
}

export function useBibleSelection(
	data: Archive | undefined,
	focus: MessageFocusDto,
	through: string,
) {
	const fields = useRef(new WeakMap<Element, MessageFocusDto>())
	const [selection, select] = useState<Selected>()
	const { open, active } = useSessions()
	const { kind, id } = focus
	// 同文案的字段可能复用同一个 DOM 节点，不能靠 selectionchange 识别换人。
	useLayoutEffect(() => {
		if (!data) return
		const entries = fields.current
		return () => {
			const selection = document.getSelection()
			const node = selection?.anchorNode
			const field = node instanceof Element ? node : node?.parentElement
			const target = field && entries.get(field)
			if (target && target.kind === kind && target.id === id)
				selection?.removeAllRanges()
			select(undefined)
		}
	}, [data, kind, id])
	const text = (value: string | undefined, field: string, object = focus) =>
		value && (
			<span
				ref={(el) => {
					if (el) fields.current.set(el, { ...object, field })
				}}
			>
				{value}
			</span>
		)
	useEffect(() => {
		if (!data) return
		const { revision, volumeId } = data
		function changed() {
			const selection = document.getSelection()
			const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
			const element =
				range?.startContainer instanceof Element
					? range.startContainer
					: range?.startContainer.parentElement
			const subject = element && fields.current.get(element)
			if (
				!range ||
				!element ||
				!subject ||
				!element.contains(range.endContainer) ||
				!range.toString().trim()
			) {
				select(undefined)
				return
			}
			const prefix = range.cloneRange()
			prefix.selectNodeContents(element)
			prefix.setEnd(range.startContainer, range.startOffset)
			const startOffset = prefix.toString().length
			const excerpt = range.toString()
			const rect = range.getBoundingClientRect()
			select({
				focus: { ...subject, objectRevision: revision },
				citation: {
					label: [subject.label, subject.field].join(' · '),
					excerpt,
					startOffset,
					endOffset: startOffset + excerpt.length,
					target: {
						kind: subject.kind,
						id: subject.id,
						revision,
						volumeId,
						chapterId: subject.chapterId,
					},
				},
				x: rect.left + rect.width / 2,
				y: rect.top,
			})
		}
		document.addEventListener('selectionchange', changed)
		window.addEventListener('resize', changed)
		document.addEventListener('scroll', changed, true)
		return () => {
			document.removeEventListener('selectionchange', changed)
			document.removeEventListener('scroll', changed, true)
			window.removeEventListener('resize', changed)
		}
	}, [data])
	function discuss(ask: boolean) {
		if (!selection || !data) return
		const { workId } = data
		const conversation = !ask && active?.workId === workId ? active : undefined
		const { focus, citation } = selection
		open({
			workId,
			role: conversation?.role ?? 'producer',
			sessionId: conversation?.sessionId,
			anchorKind: conversation?.anchorKind,
			anchorId: conversation?.anchorId,
			focus,
			page: { workId, view: 'bible', focus, chapterId: through || undefined },
			citations: [citation],
		})
		document.getSelection()?.removeAllRanges()
		select(undefined)
	}
	return {
		text,
		toolbar: (
			<SelectionToolbar
				open={!!selection}
				x={selection?.x}
				y={selection?.y}
				testId="bible-selection"
			>
				<Button
					size="sm"
					variant="ghost"
					icon={MessageCircle}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => discuss(true)}
				>
					{t('问制作组')}
				</Button>
				<Button
					size="sm"
					variant="ghost"
					icon={Quote}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => discuss(false)}
				>
					{t('引用到对话')}
				</Button>
			</SelectionToolbar>
		),
	}
}
