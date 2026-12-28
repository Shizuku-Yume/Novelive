import type { CommandInput, CommandOutput } from '@novelive/creator/contract'
import {
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from 'react'
import { humanizeError } from '../../format/errors'
import { call } from '../source'
import { type Editor, encode, type Scene } from './document'
import type { Replay } from './Preview'
import {
	type AnchoredFinding,
	findingId,
	orderedFindings,
} from './screening-queue'

type Edit = (
	sceneId: string,
	from: string,
	through: string,
	instruction: string,
) => void
export type ScreeningProps = {
	editor: Editor
	scenes: Scene[]
	undoStack: Scene[][]
	sceneId: string
	lineId?: string
	stageHost: RefObject<HTMLDivElement | null>
	chapterScope?: boolean
	assetName: (id: string) => string
	replay?: Replay
	busy: boolean
	stale: boolean
	visible: boolean
	update: (next: Scene[]) => void
	onStop: () => void
	onSelect: (sceneId: string, lineId: string) => void
	onPlay: (
		sceneId: string,
		lineId: string,
		through: { sceneId: string; lineId: string },
		source?: Scene[],
	) => void
	onEdit: Edit
	onPropose: Edit
}

type Result = CommandOutput<'screening.check'>
type Scope = 'chapter' | 'scene'
type Session = {
	items: AnchoredFinding[]
	index: number
	batch: boolean
	adopted: { index: number; depth: number; draft: Scene[] }[]
	asked: Set<string>
}

type Report = {
	request: () => CommandInput<'screening.check'>
	run: number
	value?: Result
	error?: string
}
export type ScreeningQueue = {
	props: ScreeningProps
	scope: Scope
	focus?: string
	request: Report['request']
	current?: Report
	session?: Session
	setSession: (next: Session) => void
	ordered: AnchoredFinding[]
	checked: AnchoredFinding[]
	positions: Map<
		string,
		{ number: number; title: string; lines: Map<string, number> }
	>
	ignored: string[]
	ignore: (keys: string[]) => void
	selection: Set<string>
	select: (ids: Set<string>) => void
	refresh: (scope: Scope) => void
	back: () => void
	adopted: (draft: Scene[]) => void
	retry: () => void
}

export function useScreeningQueue(props: ScreeningProps): ScreeningQueue {
	const { editor, scenes, sceneId, visible } = props
	const { workId, chapterId } = editor.chapter
	const storage = `novelive.screening.${workId}.${chapterId}`
	const [scope, setScope] = useState<Scope>(
		props.chapterScope ? 'chapter' : 'scene',
	)
	const [session, setSession] = useState<Session>()
	const [selection, select] = useState(() => new Set<string>())
	const [ignored, setIgnored] = useState<string[]>(() =>
		JSON.parse(localStorage.getItem(storage) ?? '[]'),
	)
	const [run, rerun] = useState(0)
	// Playing a context line may cross the scene boundary; keep checking the original scene.
	const focus =
		scope === 'scene' ? (session?.items[0].sceneId ?? sceneId) : undefined
	const request = useCallback(
		(): CommandInput<'screening.check'> => ({
			workId,
			chapterId,
			sceneId: focus,
			scenes: scenes.map((scene) => ({
				sceneId: scene.sceneId,
				nvs: encode(scene).nvs,
			})),
			registry: editor.registry,
			paragraphIds: editor.chapter.paragraphs.map((p) => p.id),
			speakerNames: editor.speakerNames,
			customMarks: Object.keys(editor.settings.customMarks),
		}),
		[editor, scenes, focus, workId, chapterId],
	)
	const [report, setReport] = useState<Report>()
	const current =
		report?.request === request && report.run === run ? report : undefined
	useEffect(() => {
		if (!visible || current) return
		let live = true
		const timer = setTimeout(() => {
			void call('screening.check', request()).then(
				(value) => {
					if (live) setReport({ request, run, value })
				},
				(cause) => {
					if (live)
						setReport({ request, run, error: humanizeError(cause).message })
				},
			)
		}, 150)
		return () => {
			live = false
			clearTimeout(timer)
		}
	}, [current, request, run, visible])
	const positions = useMemo(
		() =>
			new Map(
				visible
					? scenes.map(
							(scene, index) =>
								[
									scene.sceneId,
									{
										number: index + 1,
										title: scene.title,
										rows: scene.lines,
										lines: new Map(
											scene.lines.map((line, i) => [line.id, i + 1]),
										),
									},
								] as const,
						)
					: [],
			),
		[visible, scenes],
	)
	const findings = useMemo(
		() =>
			current?.value?.findings.flatMap((item) => {
				const scene = positions.get(item.sceneId)
				const first = scene?.lines.get(item.from)
				const last = scene?.lines.get(item.through)
				if (!scene || !first || !last || first > last) return []
				const lineIds: string[] = []
				for (let i = first - 1; i < last; i++) lineIds.push(scene.rows[i].id)
				return [{ ...item, lineIds }]
			}),
		[current, positions],
	)
	const ordered = useMemo(
		() => orderedFindings(findings ?? [], ignored),
		[findings, ignored],
	)
	// Keep the report's script order even when the list is grouped by priority
	// and the user checked the later lines first.
	const checked = useMemo(() => {
		if (!selection.size || !findings) return []
		return findings.filter(
			(item) => selection.has(findingId(item)) && !ignored.includes(item.key),
		)
	}, [ignored, findings, selection])
	function ignore(next: string[]) {
		localStorage.setItem(storage, JSON.stringify(next))
		setIgnored(next)
	}
	function back() {
		props.onStop()
		setSession(undefined)
	}
	function refresh(next: Scope) {
		back()
		setScope(next)
		select(new Set())
		rerun((n) => n + 1)
	}
	function adopted(draft: Scene[]) {
		setSession((previous) => {
			if (!previous) return
			const marker = {
				index: previous.index,
				depth: props.undoStack.length + 1,
				draft,
			}
			return { ...previous, adopted: [...previous.adopted, marker] }
		})
		rerun((n) => n + 1)
	}
	return {
		props,
		scope,
		focus,
		request,
		current,
		session,
		setSession,
		ordered,
		checked,
		positions,
		ignored,
		ignore,
		select,
		selection,
		refresh,
		back,
		adopted,
		retry: () => rerun((n) => n + 1),
	}
}
