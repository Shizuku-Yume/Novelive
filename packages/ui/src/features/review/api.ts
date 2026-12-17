import type {
	CommandOutput,
	DecisionRef,
	DecisionSelection,
	DraftContent,
	DraftKey,
	OutlineSnapshot,
} from '@novelive/creator/contract'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import { useToast } from '../../kit'
import { openItems } from '../sessions'
import { call, onCreatorEvent } from '../studio'

export type Section =
	| 'import'
	| 'outline'
	| 'illustrations'
	| 'style'
	| 'characters'
export type Workspace = { workId: string; title: string; back: () => void }
export function useJob() {
	const [busy, setBusy] = useState(false)
	const toast = useToast()
	const { t } = useTranslation('review')
	const fail = useCallback(
		(reason: unknown) => {
			console.error(reason)
			toast(
				display(
					humanizeError(reason).message,
					t('操作失败，请检查当前版本后重试'),
				),
			)
		},
		[t, toast],
	)
	const run = useCallback(
		async (task: () => Promise<unknown>) => {
			setBusy(true)
			try {
				await task()
			} catch (e) {
				fail(e)
			} finally {
				setBusy(false)
			}
		},
		[fail],
	)
	return { run, busy, fail }
}
export const decisionSection = (kind?: string): Section | undefined => {
	if (kind === 'outline') return 'outline'
	if (kind === 'screen_illustrations') return 'illustrations'
	if (kind === 'choose_style' || kind === 'accept_style') return 'style'
	if (
		kind?.includes('outfit') ||
		kind?.includes('character') ||
		kind?.includes('look')
	)
		return 'characters'
}
export function resolve(
	ref: DecisionRef,
	selection?: DecisionSelection,
	decision: 'approve' | 'return' | 'reject' = 'approve',
	reason?: string,
) {
	const { workId, proposalId, gateId, itemId, partId, target, resultRevision } =
		ref
	return call('session.proposal.resolve', {
		workId,
		proposalId,
		gateId,
		itemId,
		partId,
		target,
		expectedRevision: resultRevision,
		decision,
		reason,
		selection,
		decisionId: crypto.randomUUID(),
	})
}
export async function outline(workId: string): Promise<OutlineSnapshot> {
	const result = await call('workflow.outline.get', { workId })
	while (result.nextCursor) {
		const page = await call('workflow.outline.get', {
			workId,
			cursor: result.nextCursor,
		})
		result.chapters.push(...page.chapters)
		result.nextCursor = page.nextCursor
	}
	return result
}
export async function bible(workId: string) {
	const result = await call('bibleAssets.list', { workId, limit: 200 })
	while (result.nextCursor) {
		const page = await call('bibleAssets.list', {
			workId,
			cursor: result.nextCursor,
			limit: 200,
		})
		for (const key of ['character', 'location', 'style'] as const) {
			for (const entry of page.bible[key])
				if (!result.bible[key].some((old) => old.id === entry.id))
					Object.assign(result.bible[key], {
						[result.bible[key].length]: entry,
					})
		}
		result.assets.push(
			...page.assets.filter(
				(a) => !result.assets.some((old) => old.assetId === a.assetId),
			),
		)
		result.nextCursor = page.nextCursor
	}
	return result
}
export async function readReview(
	workId: string,
	section: Section,
	review?: DecisionRef,
) {
	const visual = section === 'style' || section === 'characters'
	const [shape, items, flow, canvas, book, library, libraryList] =
		await Promise.all([
			outline(workId),
			openItems(workId),
			call('workflow.stage.get', { workId }),
			call('canvas.get', {
				workId,
				itemId: review?.gateId ? review.itemId : undefined,
				partId: review?.partId,
				kind: visual
					? 'visual_finalize'
					: section === 'import'
						? 'illustrations'
						: section,
			}),
			bible(workId),
			section === 'style' ? call('styleLibrary.list', {}) : undefined,
			section === 'import' ? call('library.list', {}) : undefined,
		])
	const stage = flow.stages.find((x) => x.stepId === section)
	// 一张待办可能包含多套待定造型，取该卡的实际子项，而非待办当前第一套。
	const part = canvas.activePart
	const current = items.find((x) =>
		review
			? x.itemId === review.itemId
			: x.gateId && decisionSection(x.decisionRef?.decisionKind) === section,
	)
	const item = review?.gateId
		? current &&
			part?.status === 'ready' &&
			part.proposalId === review.proposalId
			? {
					...current,
					partId: part.partId,
					proposalId: part.proposalId,
					decisionRef: part.decisionRef,
				}
			: undefined
		: current
	const revisit =
		!!(review && !item) ||
		stage?.status === 'completed' ||
		stage?.status === 'skipped' ||
		section === 'import'
	const work = libraryList?.works.find((w) => w.workId === workId)
	return { shape, item, canvas, book, library, work, revisit, stage, review }
}
export type ReviewData = Awaited<ReturnType<typeof readReview>>
export type ReviewProps = Workspace & { data: ReviewData; refresh: () => void }
export type ReviewDraft = ReturnType<typeof useReviewDraft>

// Keep one ordered stream per part. A late save must never overwrite a later
// selection or resurrect a draft after an explicit discard.
export function useReviewDraft(
	key: DraftKey,
	first: DraftContent,
	itemId?: string,
) {
	const { fail, run, busy } = useJob()
	const [content, set] = useState<DraftContent>()
	const [draftId, setId] = useState<string>()
	const [impact, preview] = useState<CommandOutput<'workflow.stage.preview'>>()
	const writes = useRef(Promise.resolve(''))
	const last = useRef(first)
	const binding = useRef(key).current
	const initial = useRef(first).current
	const { workId } = binding
	useEffect(() => {
		let live = true
		void call('crew.draft.get', binding).then(({ draft }) => {
			if (!live) return
			const saved = draft?.content ?? initial
			last.current = saved
			set(saved)
			setId(draft?.draftId)
			writes.current = Promise.resolve(draft?.draftId ?? '')
		}, fail)
		return () => {
			live = false
		}
	}, [binding, initial, fail])
	function change(
		value: DraftContent | ((prev: DraftContent) => DraftContent),
	) {
		const patch = typeof value === 'function' ? value(last.current) : value
		const next = { ...last.current, ...patch }
		last.current = next
		set(next)
		preview(undefined)
		const write = async () => {
			if (itemId && next.outline)
				await call('workflow.outline.draft', {
					workId,
					itemId,
					selection: next.outline,
				})
			const { draft } = await call('crew.draft.put', {
				...binding,
				content: next,
			})
			setId(draft.draftId)
			return draft.draftId
		}
		writes.current = writes.current.then(write, write)
		void writes.current.catch(fail)
	}
	async function clear() {
		await writes.current.catch(fail)
		if (itemId)
			await call('workflow.outline.draft', { workId, itemId, selection: null })
		await call('crew.draft.discard', binding)
		last.current = initial
		set(initial)
		setId(undefined)
		writes.current = Promise.resolve('')
		preview(undefined)
	}
	function inspect() {
		void run(async () => {
			const draftId = await writes.current
			preview(await call('workflow.stage.preview', { workId, draftId }))
		})
	}
	async function submit(
		redraw: boolean,
		choice?: 'restart_new' | 'finish_old',
	) {
		if (!impact) return
		const draftId = await writes.current
		await call('workflow.stage.apply', {
			workId,
			draftId,
			impactRef: impact.impactRef,
			redraw,
			choice,
		})
	}
	return {
		content,
		change,
		clear,
		draftId,
		impact,
		inspect,
		submit,
		run,
		busy,
		fail,
		flush: () => writes.current,
	}
}
export function watchReview(workId: string, refresh: () => void) {
	return onCreatorEvent(({ event: { type, payload } }) => {
		if (
			(type === 'crew.decisionChanged' ||
				type === 'crew.itemsChanged' ||
				type === 'asset.changed' ||
				type === 'asset.candidateCreated') &&
			payload.workId === workId
		)
			refresh()
	})
}
