import {
	crewRoles,
	type DraftContent,
	type DraftKey,
	type ObjectRef,
	type SessionSummaryDto,
} from '@novelive/creator/contract'
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	type ChatAttachment,
	Composer,
	CREW_ROLE_META,
	ImageLightbox,
	SegmentedTabs,
	useToast,
} from '../../kit'
import { attachmentUrl, call } from './api'
import { locate, type Target, useSessions } from './host'
import s from './Sessions.module.css'

type Quote = { label: string; body: string; target: ObjectRef }
// Serialize by draft owner (not by mount). A reopened panel waits for an in-flight upload.
const updates = new Map<string, Promise<void>>()
function enqueue(
	owner: string,
	task: () => Promise<void>,
	fail: (reason: unknown) => void,
) {
	const pending = (updates.get(owner) ?? Promise.resolve()).then(task)
	const next = pending.catch(fail)
	updates.set(owner, next)
	void next.then(() => {
		if (updates.get(owner) === next) updates.delete(owner)
	})
	return pending
}
const hasContent = (content: DraftContent) =>
	Boolean(
		content.text?.trim() ||
			content.attachmentPaths?.length ||
			content.citations?.length,
	)
function sessionKey(workId: string, ownerId: string) {
	return { workId, ownerId, kind: 'session' as const, baseRevision: 0 }
}

async function readDraft(
	key: DraftKey,
	{ page, focus, decisionRef, replyToEntryId }: Target,
): Promise<DraftContent> {
	const { draft } = await call('crew.draft.get', key)
	return draft && hasContent(draft.content)
		? draft.content
		: { page, focus, decisionRef, replyToEntryId }
}

// 在选区动作里写入，不等面板挂载。和文字、附件、发送共用同一条草稿队列。
export async function appendCitations(
	target: Target,
	citations: NonNullable<DraftContent['citations']>,
	fail: (reason: unknown) => void,
) {
	const sessionId = await locate(target)
	const key = sessionKey(target.workId, sessionId)
	await enqueue(
		`${target.workId}:${sessionId}`,
		async () => {
			const content = await readDraft(key, target)
			await call('crew.draft.put', {
				...key,
				content: {
					...content,
					citations: [...(content.citations ?? []), ...citations],
				},
			})
		},
		fail,
	)
	return sessionId
}

function readImage(file: File) {
	return new Promise<string>((resolve, reject) => {
		const reader = new FileReader()
		reader.onload = () => resolve(String(reader.result))
		reader.onerror = () => reject(reader.error)
		reader.onabort = () => reject(new Error('Upload cancelled'))
		reader.readAsDataURL(file)
	})
}

export function Draft({
	session,
	target,
	attempts,
	focusInput,
	quote,
	clearQuote,
	dock,
	leading,
	extraActions,
	refresh,
}: {
	dock?: boolean
	leading?: ReactNode
	extraActions?: ReactNode
	session: Pick<SessionSummaryDto, 'sessionId' | 'workId' | 'role' | 'status'> &
		Partial<Pick<SessionSummaryDto, 'anchorKind' | 'anchorId' | 'scopeRefs'>>
	target: Target
	attempts: Map<string, string>
	focusInput?: boolean
	quote?: Quote
	clearQuote?: () => void
	refresh: () => void
}) {
	const { t } = useTranslation('sessions')
	const { open } = useSessions()
	const toast = useToast()
	const { workId, sessionId, role } = session
	const key = useMemo(() => sessionKey(workId, sessionId), [workId, sessionId])
	const owner = workId + ':' + sessionId
	const [draft, setDraft] = useState<DraftContent>()
	const [pending, setPending] = useState(false)
	const [expanded, setExpanded] = useState(false)
	const [preview, setPreview] = useState<ChatAttachment>()
	const [timing, setTiming] = useState<'next_image' | 'interrupt_one'>(
		'next_image',
	)
	const [images, setImages] = useState(new Map<string, string>())
	const [error, setError] = useState<string>()
	const fail = useCallback(
		(reason: unknown) => {
			const message = humanizeError(reason).message
			setPending(false)
			setError(message)
			toast(message)
		},
		[toast],
	)
	const initial = useRef(target)
	useEffect(() => {
		let live = true
		enqueue(
			owner,
			async () => {
				const content = await readDraft(key, initial.current)
				if (live) setDraft(content)
			},
			fail,
		)
		return () => {
			live = false
		}
	}, [key, owner, fail])
	const ready = !!draft
	useEffect(() => {
		if (ready && focusInput)
			document
				.querySelector<HTMLTextAreaElement>(
					'[data-testid="session-compose"] textarea',
				)
				?.focus()
	}, [ready, focusInput])
	const update = useCallback(
		(content: DraftContent, retarget = false) => {
			setDraft(content)
			setError(undefined)
			enqueue(
				owner,
				async () => {
					await call('crew.draft.put', { ...key, content, retarget })
				},
				fail,
			)
		},
		[owner, key, fail],
	)
	useEffect(() => {
		if (!quote || !draft || pending) return
		const selection = document.getSelection()?.toString()
		const excerpt =
			selection && quote.body.includes(selection) ? selection : quote.body
		const startOffset = quote.body.indexOf(excerpt)
		update({
			...draft,
			citations: [
				...(draft.citations ?? []),
				{
					label: quote.label,
					target: quote.target,
					excerpt,
					startOffset,
					endOffset: startOffset + excerpt.length,
				},
			],
		})
		clearQuote?.()
	}, [quote, draft, update, clearQuote, pending])
	if (!draft)
		return error ? (
			<span role="alert" className={s.error}>
				{error}
			</span>
		) : null
	const current = draft
	function attach(files: File[]) {
		setPending(true)
		setError(undefined)
		enqueue(
			owner,
			async () => {
				const { draft: saved } = await call('crew.draft.put', {
					...key,
					content: current,
				})
				for (const file of files) {
					const url = await readImage(file)
					const result = await call('session.attachment.upload', {
						workId,
						filename: file.name,
						mimeType: file.type,
						dataBase64: url.split(',')[1],
						draft: {
							workId,
							sessionId,
							ref: { draftId: saved.draftId, baseRevision: saved.baseRevision },
						},
					})
					setImages((old) => new Map(old).set(result.relativePath, url))
					const after = await call('crew.draft.get', key)
					if (after.draft?.draftId !== saved.draftId)
						throw new Error('Draft changed')
					setDraft(after.draft.content)
				}
				setPending(false)
			},
			fail,
		)
	}
	const mentions = crewRoles.find((member) =>
		current.text?.startsWith('@' + CREW_ROLE_META[member].label),
	)
	const recipient = mentions ?? role
	const attempt = [...attempts].find(([, asset]) =>
		current.focus?.assetId
			? asset === current.focus.assetId
			: attempts.size === 1,
	)?.[0]
	const canInterrupt =
		role === 'painter' && recipient === role && attempt && !current.decisionRef
	function send() {
		const text = mentions
			? current.text
					?.slice(CREW_ROLE_META[mentions].label.length + 1)
					.trimStart()
			: current.text
		const content = { ...current, text }
		if (!hasContent(content)) {
			setError(t('请填写正文、添加附件或引用。'))
			return
		}
		setPending(true)
		setError(undefined)
		enqueue(
			owner,
			async () => {
				const id =
					recipient === role
						? sessionId
						: await locate(
								{
									workId,
									role: recipient,
									focus: current.focus,
									page: current.page,
									decisionRef: current.decisionRef,
								},
								session,
							)
				if (id === sessionId) {
					const { draft: saved } = await call('crew.draft.put', {
						...key,
						content,
					})
					await call('session.send', {
						workId,
						sessionId: id,
						draft: { draftId: saved.draftId, baseRevision: saved.baseRevision },
						mode: session.status === 'running' ? 'steer' : 'auto',
						...(canInterrupt
							? { assetAttemptId: attempt, imageTiming: timing }
							: {}),
					})
				} else {
					await call('session.send', { workId, sessionId: id, ...content })
					await call('crew.draft.discard', key)
					open({ workId, role: recipient, sessionId: id })
				}
				setPending(false)
				setExpanded(false)
				setDraft({
					page: current.page,
					focus: current.focus
						? { ...current.focus, decisionRef: undefined }
						: null,
				})
				setImages(new Map())
				if (!dock || id === sessionId) refresh()
			},
			fail,
		)
	}
	const pageNames: Record<string, string> = {
		studio: t('制作台'),
		player: t('试玩'),
		script: t('剧本'),
		bible: t('设定集'),
		queue: t('制作队列'),
	}
	const pageLabel = current.page?.view
		? pageNames[current.page.view]
		: undefined
	const chips = [
		...(pageLabel
			? [
					{
						id: 'page',
						kind: t('页面'),
						label: pageLabel,
					},
				]
			: []),
		...(current.focus
			? [
					{
						id: 'focus',
						kind: t('对象'),
						label: current.focus.label ?? t('当前对象'),
					},
				]
			: []),
		...(current.decisionRef ? [{ id: 'decision', label: t('当前决定') }] : []),
		...(current.citations ?? []).map((citation, index) => ({
			id: 'quote:' + index,
			kind: 'citation' in citation ? t('选区') : t('引用'),
			label: `${citation.label} · ${citation.excerpt}`,
		})),
	]
	function remove(id: string) {
		if (pending) return
		if (id === 'page') update({ ...current, page: undefined }, true)
		else if (id === 'focus') update({ ...current, focus: null }, true)
		else if (id === 'decision')
			update(
				{
					...current,
					decisionRef: undefined,
					focus: current.focus
						? { ...current.focus, decisionRef: undefined }
						: null,
				},
				true,
			)
		else
			update({
				...current,
				citations: current.citations?.filter((_, i) => id !== 'quote:' + i),
			})
	}
	return (
		<>
			{error && (
				<span role="alert" className={s.error}>
					{error}
				</span>
			)}
			{canInterrupt && (
				<SegmentedTabs
					items={[
						{ value: 'interrupt_one', label: t('只打断这张') },
						{ value: 'next_image', label: t('下一张生效') },
					]}
					value={timing}
					onChange={setTiming}
				/>
			)}
			{recipient !== role && (
				<span className={s.hint}>
					{t('发给{{role}}', { role: CREW_ROLE_META[recipient].label })}
				</span>
			)}
			<Composer
				variant={dock ? 'dock' : 'default'}
				leading={leading}
				extraActions={extraActions}
				showAttach={!dock}
				testId={dock ? 'dock-compose' : 'session-compose'}
				value={current.text ?? ''}
				onChange={(text) => update({ ...current, text })}
				onSend={send}
				disabled={pending}
				placeholder={t('和{{role}}说…', {
					role: CREW_ROLE_META[recipient].label,
				})}
				expanded={expanded}
				onExpandedChange={dock ? undefined : setExpanded}
				contextItems={dock ? chips.filter((chip) => chip.id !== 'page') : chips}
				onRemoveContext={remove}
				attachments={current.attachmentPaths?.map((id) => ({
					id,
					name: t('图片附件'),
					src: images.get(id) ?? attachmentUrl(workId, id),
				}))}
				onAttachFiles={attach}
				onRemoveAttachment={(id) => {
					if (!pending)
						update({
							...current,
							attachmentPaths: current.attachmentPaths?.filter(
								(path) => path !== id,
							),
						})
				}}
				onPreviewAttachment={setPreview}
			/>
			<ImageLightbox
				open={Boolean(preview)}
				src={preview?.src ?? ''}
				alt={preview?.name ?? ''}
				onClose={() => setPreview(undefined)}
			/>
		</>
	)
}
