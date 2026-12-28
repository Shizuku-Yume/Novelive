import {
	crewRoles,
	type DraftContent,
	type DraftKey,
	type DraftRecord,
	type SessionCitation,
	type SessionSummaryDto,
} from '@novelive/creator/contract'
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import {
	Button,
	type ChatAttachment,
	Composer,
	CREW_ROLE_META,
	ImageLightbox,
	SegmentedTabs,
	useToast,
} from '../../kit'
import { attachmentUrl, call } from './api'
import { authorityLabel } from './authority'
import { locate, type Target, useSessions } from './host'
import s from './Sessions.module.css'

// Serialize by draft owner (not by mount). A reopened panel waits for an in-flight upload.
const updates = new Map<string, Promise<void>>()
// 删除失败时只记住已投递的那一版，重开会话不把它当成待发消息。
const delivered = new Map<string, number>()
const wasSent = (draft: DraftRecord | null) =>
	!!draft && delivered.get(draft.draftId) === draft.updatedAt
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
) {
	const { draft } = await call('crew.draft.get', key)
	const content =
		draft &&
		!wasSent(draft) &&
		(hasContent(draft.content) || draft.content.authority)
			? draft.content
			: { page, focus, decisionRef, replyToEntryId }
	return { draft, content }
}

async function saveDraft(
	key: DraftKey,
	content: DraftContent,
	previous: DraftRecord | null,
	retarget = false,
) {
	const { draft } = await call('crew.draft.put', {
		...key,
		content,
		retarget: retarget || wasSent(previous),
	})
	if (previous) delivered.delete(previous.draftId)
	return draft
}

function uploadImage(
	saved: DraftRecord,
	filename: string,
	mimeType: string,
	url: string,
) {
	const { workId, ownerId: sessionId, draftId, baseRevision } = saved
	return call('session.attachment.upload', {
		workId,
		filename,
		mimeType,
		dataBase64: url.split(',')[1],
		draft: { workId, sessionId, ref: { draftId, baseRevision } },
	})
}

// 在选区动作里写入，不等面板挂载。和文字、附件、发送共用同一条草稿队列。
export async function appendCitations(
	target: Target,
	citations: NonNullable<DraftContent['citations']>,
	toast: (message: string) => void,
) {
	const t = scoped('sessions')
	const sessionId = await locate(target)
	const key = sessionKey(target.workId, sessionId)
	await enqueue(
		`${target.workId}:${sessionId}`,
		async () => {
			const { draft, content } = await readDraft(key, target)
			const selecting = target.authority === 'selected_lines'
			// 普通引用不能变成可改的句子；重新选段则以这次选中的整组为准。
			if (
				selecting &&
				content.authority !== 'selected_lines' &&
				content.citations?.length
			)
				return toast(t('草稿中有普通引用。请先移除引用，再选择要修改的句子。'))
			if (!selecting && content.authority === 'selected_lines')
				return toast(t('只改选段时不能添加普通引用。请先切换本轮范围。'))
			const retarget = selecting || Boolean(target.stageFrame)
			const saved = await saveDraft(
				key,
				{
					...content,
					...(retarget && {
						page: target.page,
						focus: target.focus,
						decisionRef: undefined,
						replyToEntryId: undefined,
					}),
					authority: target.authority ?? content.authority,
					citations: selecting
						? citations
						: [...(content.citations ?? []), ...citations],
				},
				draft,
				retarget,
			)
			if (target.stageFrame)
				await uploadImage(saved, 'preview.png', 'image/png', target.stageFrame)
		},
		(reason) => toast(humanizeError(reason).message),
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
		Partial<
			Pick<
				SessionSummaryDto,
				| 'anchorKind'
				| 'anchorId'
				| 'scopeRefs'
				| 'manualTurn'
				| 'authority'
				| 'executionId'
			>
		>
	target: Target
	attempts: Map<string, string>
	focusInput?: boolean
	quote?: SessionCitation
	clearQuote?: () => void
	refresh: () => void
}) {
	const { t } = useTranslation('sessions')
	const { open, active } = useSessions()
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
	const [mode, setMode] = useState<'steer' | 'follow_up'>('steer')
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
	const record = useRef<DraftRecord | null>(null)
	const follow = useRef(false)
	useLayoutEffect(() => {
		// 关闭时退场动画还会保留组件；切走或退场即取消回执导航，不取消投递。
		if (!active && !dock) return
		return () => {
			follow.current = false
		}
	}, [active, dock])
	useEffect(() => {
		let live = true
		enqueue(
			owner,
			async () => {
				const result = await readDraft(key, initial.current)
				if (live) {
					record.current = result.draft
					setDraft(result.content)
				}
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
					record.current = await saveDraft(
						key,
						content,
						record.current,
						retarget,
					)
				},
				fail,
			)
		},
		[owner, key, fail],
	)
	useEffect(() => {
		if (!quote || !draft || pending) return
		if (draft.authority === 'selected_lines')
			toast(t('只改选段时不能添加普通引用。请先切换本轮范围。'))
		else
			update({
				...draft,
				citations: [...(draft.citations ?? []), quote],
			})
		clearQuote?.()
	}, [quote, draft, update, clearQuote, pending, toast, t])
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
				const saved = await saveDraft(key, current, record.current)
				record.current = saved
				for (const file of files) {
					const url = await readImage(file)
					const result = await uploadImage(saved, file.name, file.type, url)
					setImages((old) => new Map(old).set(result.relativePath, url))
					const after = await call('crew.draft.get', key)
					if (after.draft?.draftId !== saved.draftId)
						throw new Error('Draft changed')
					record.current = after.draft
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
	const running = recipient === role && session.status === 'running'
	const pipeline = running && !session.manualTurn
	const inherited = running ? session.authority : undefined
	const selected = current.authority === 'selected_lines'
	const noScope = pipeline || canInterrupt || (running && mode === 'follow_up')
	const onlyRead = inherited === 'read_only'
	const cannotChooseImages = onlyRead || inherited === 'selected_lines'
	const scopeConflict =
		current.authority &&
		(noScope ||
			(onlyRead && selected) ||
			(cannotChooseImages && current.authority === 'no_images'))
	function send() {
		const text = mentions
			? current.text
					?.slice(CREW_ROLE_META[mentions].label.length + 1)
					.trimStart()
			: current.text
		const content = { ...current, text }
		if (scopeConflict) {
			setError(t('当前任务不接受此范围。请沿用当前范围或等任务结束。'))
			return
		}
		if (selected && !current.citations?.length) {
			setError(t('请从剧本重新选句，或切换本轮范围。'))
			return
		}
		if (selected && recipient !== 'writer' && recipient !== 'producer') {
			setError(t('请将选段发给编剧或制片。'))
			return
		}
		if (!hasContent(content)) {
			setError(t('请填写正文、添加附件或引用。'))
			return
		}
		follow.current = true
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
				let next: DraftContent = {
					page: current.page,
					focus: current.focus
						? { ...current.focus, decisionRef: undefined }
						: null,
				}
				if (id === sessionId) {
					const saved = await saveDraft(key, content, record.current)
					record.current = saved
					await call('session.send', {
						workId,
						sessionId: id,
						draft: { draftId: saved.draftId, baseRevision: saved.baseRevision },
						mode: running && !canInterrupt ? mode : 'auto',
						expectedExecutionId:
							running && !canInterrupt ? session.executionId : undefined,
						...(canInterrupt
							? { assetAttemptId: attempt, imageTiming: timing }
							: {}),
					})
					record.current = null
				} else {
					const source = record.current
					await call('session.send', { workId, sessionId: id, ...content })
					if (source) {
						const { draftId, updatedAt } = source
						try {
							const { discarded } = await call('crew.draft.discard', {
								...key,
								expected: { draftId, updatedAt },
							})
							if (discarded) record.current = null
							else {
								const latest = await readDraft(key, initial.current)
								record.current = latest.draft
								next = latest.content
							}
						} catch (reason) {
							delivered.set(draftId, updatedAt)
							toast(
								t('消息已送达，请勿重复发送。原会话草稿同步失败：{{reason}}', {
									reason: humanizeError(reason).message,
								}),
							)
						}
					}
				}
				setPending(false)
				setExpanded(false)
				setMode('steer')
				setDraft((value) => (value === current ? next : value))
				setImages(new Map())
				if (follow.current) {
					if (id !== sessionId) open({ workId, role: recipient, sessionId: id })
					else refresh()
				}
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
			kind: selected
				? t('可改')
				: 'citation' in citation
					? t('选区')
					: t('引用'),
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
			{!dock &&
				running &&
				!canInterrupt &&
				(session.manualTurn || role === 'writer') && (
					<div className={s.actions}>
						<SegmentedTabs
							size="sm"
							ariaLabel={t('处理时机')}
							items={[
								{ value: 'steer', label: t('本轮纠正'), disabled: pending },
								{
									value: 'follow_up',
									label: t('之后再做'),
									disabled: pending || !!current.authority,
								},
							]}
							value={mode}
							onChange={setMode}
						/>
						{mode === 'follow_up' && inherited && (
							<span className={s.hint}>
								{t('本轮：{{scope}}', { scope: authorityLabel(inherited) })}
							</span>
						)}
					</div>
				)}
			{!dock && !noScope ? (
				<div className={s.actions}>
					<span className={s.hint}>
						{inherited
							? t('本轮：{{scope}}', { scope: authorityLabel(inherited) })
							: t('本轮范围')}
					</span>
					<SegmentedTabs<NonNullable<DraftContent['authority']> | 'default'>
						size="sm"
						ariaLabel={t('本轮范围')}
						items={[
							{
								value: 'default',
								label: running ? t('沿用') : t('普通'),
								disabled: pending,
							},
							{
								value: 'read_only',
								label: authorityLabel('read_only'),
								disabled: pending,
							},
							{
								value: 'no_images',
								label: authorityLabel('no_images'),
								disabled: pending || cannotChooseImages,
							},
							...(selected
								? [
										{
											value: 'selected_lines' as const,
											label: authorityLabel('selected_lines'),
											disabled: pending || onlyRead,
										},
									]
								: []),
						]}
						value={current.authority ?? 'default'}
						onChange={(value) =>
							update({
								...current,
								authority: value === 'default' ? undefined : value,
							})
						}
					/>
				</div>
			) : (
				current.authority && (
					<div className={s.actions}>
						<span className={s.hint}>
							{t('本轮：{{scope}}', {
								scope: authorityLabel(current.authority),
							})}
						</span>
						<Button
							size="sm"
							variant="ghost"
							disabled={pending}
							onClick={() => update({ ...current, authority: undefined })}
						>
							{t('取消限制')}
						</Button>
					</div>
				)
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
