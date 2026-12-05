import type {
	ChatJob,
	CommandInput,
	CommandOutput,
	EventEnvelope,
} from '@novelive/creator/contract'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
	type AssetLabelInfo,
	assetLabelInfoFromBible,
} from '../../format/asset'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { reconcileDeep } from '../../pages/work/WorkProduction'
import type { LibraryStore } from '../../shell/library-store'

const t = scoped('agent')

export type Snapshot = CommandOutput<'chat.get'>
export type ChatSession = Snapshot['session']
export type Entry = Snapshot['entries'][number]
export type Message = Extract<Entry, { kind: 'message' }>
export type EntryNames = Readonly<Record<string, string>>
export type { ChatJob }
/** 附件上限：超出尺寸的贴图会让一次普通提问烧掉巨量 token，直接拒绝。 */
export const attachmentSizeCap = 20 * 1024 * 1024
export const attachmentCountCap = 4
const base64Chunk = 32 * 1024

/** 分块编码，避免逐字节字符串拼接的平方级内存占用。 */
export function base64Encode(bytes: Uint8Array): string {
	let binary = ''
	for (let offset = 0; offset < bytes.length; offset += base64Chunk)
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + base64Chunk),
		)
	return btoa(binary)
}

/** 附件过大 / 过多的创作者可读错误：命令错误形状，humanizeError 直接取用。 */
export function attachmentError(message: string) {
	return Object.assign(new Error(message), {
		code: 'invalid_config',
		localized: true,
	})
}
export type ChapterOrder = Readonly<Record<string, number>>

function collectEntryNames(
	bible: CommandOutput<'bible.get'> | null,
): Record<string, string> {
	const names: Record<string, string> = {}
	if (!bible) return names
	const characterNames = Object.fromEntries(
		bible.characters.map((entry) => [entry.id, entry.name]),
	)
	for (const entry of bible.characters)
		if (entry.name) names[entry.id] = entry.name
	for (const entry of bible.locations)
		if (entry.name) names[entry.id] = entry.name
	for (const entry of bible.relations) {
		const from = characterNames[entry.from]
		const to = characterNames[entry.to]
		if (from && to) names[entry.id] = `${from} / ${to}`
	}
	for (const entry of bible.glossary) {
		const label = entry.written || entry.original
		if (label) names[entry.id] = label
	}
	for (const entry of bible.timeline)
		if (entry.event) names[entry.id] = entry.event
	for (const entry of bible.foreshadowing)
		if (entry.description) names[entry.id] = entry.description
	for (const entry of bible.styles)
		if (entry.description) names[entry.id] = entry.description
	return names
}
export type Part = Message['parts'][number]
export type Attachment = CommandOutput<'chat.attach'>
export type Position = CommandInput<'chat.send'>['position']
type MessageEvent = {
	workId: string
	sessionId: string
	headId: string
	message: Message
	status: 'streaming' | 'done' | 'cancelled' | 'failed'
	/** 组织者自动起标题后，末次事件携带新标题，面板据此刷新会话列表 */
	title?: string
	/** 后台注入回合（工作流结果汇报）随事件带来的父级用户行 */
	user?: Message
}

/** 流式增量事件的生效消息 id（助手消息本体）；状态位翻转时整条跟随新引用。 */
function activeMessageId(entries: Entry[], headId: string | null) {
	return branchPath(entries, headId).at(-1)?.id ?? null
}

/** 从某个末端向上走到根，返回根在前的一条分支 */
export function branchPath(entries: Entry[], headId: string | null) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]))
	const path: Entry[] = []
	for (let id = headId; id; id = byId.get(id)?.parentId ?? null) {
		const entry = byId.get(id)
		if (!entry) break
		path.unshift(entry)
	}
	return path
}

export function siblingsOf(entries: Entry[], entry: Entry) {
	return entries.filter(
		(other) => other.kind === 'message' && other.parentId === entry.parentId,
	)
}

/** 切到某条兄弟消息时，落在包含它的最新末端上 */
export function headWithin(snapshot: Snapshot, entryId: string) {
	return (
		snapshot.headIds.findLast((head) =>
			branchPath(snapshot.entries, head).some((entry) => entry.id === entryId),
		) ?? entryId
	)
}

export function mergeMessage(snapshot: Snapshot, event: MessageEvent) {
	const { message } = event
	// 流式状态位翻转（streaming ⇄ idle）影响整条消息的渲染，无法用行内容
	// 相等短路；行内容相等时保留旧引用，memo 比较靠它免重渲。
	const statusFlipped =
		(event.status === 'streaming') !== (snapshot.status === 'streaming')
	const upsert = (entries: Entry[], next: Entry): Entry[] => {
		const index = entries.findIndex((entry) => entry.id === next.id)
		if (index === -1) return [...entries, next]
		const existing = entries[index]
		if (
			existing.kind === 'message' &&
			next.kind === 'message' &&
			sameMessage(existing, next) &&
			(!statusFlipped || next.id !== activeMessageId(entries, event.headId))
		)
			return entries
		if (index === entries.length - 1) {
			const copy = entries.slice()
			copy[index] = next
			return copy
		}
		return entries.map((entry) => (entry.id === next.id ? next : entry))
	}
	const optimistic = snapshot.entries.filter((entry) =>
		entry.id.startsWith(optimisticPrefix),
	)
	const parentId = message.kind === 'message' ? message.parentId : null
	const rekey =
		parentId &&
		optimistic.length === 1 &&
		!snapshot.entries.some((entry) => entry.id === parentId)
			? { from: optimistic[0].id, to: parentId }
			: null
	let entries = snapshot.entries
	if (event.user) {
		entries = upsert(entries, event.user)
		if (rekey) entries = entries.filter((entry) => entry.id !== rekey.from)
	} else if (rekey) {
		entries = entries.map((entry) =>
			entry.id === rekey.from ? { ...entry, id: rekey.to } : entry,
		)
	}
	entries = upsert(entries, message)
	const currentHead = rekey
		? snapshot.headId === rekey.from
			? rekey.to
			: snapshot.headId
		: snapshot.headId
	const followsHead =
		currentHead === null ||
		branchPath(entries, event.headId).some((entry) => entry.id === currentHead)
	const headId = followsHead ? event.headId : currentHead
	const headIds = [
		...snapshot.headIds
			.map((head) => (rekey && head === rekey.from ? rekey.to : head))
			.filter((head) => head !== message.parentId && head !== event.headId),
		event.headId,
	]
	const status = event.status === 'streaming' ? 'streaming' : 'idle'
	// 全部相等时原快照引用直通：面板状态不翻转，一行不重渲。
	if (
		entries === snapshot.entries &&
		headId === snapshot.headId &&
		status === snapshot.status &&
		headIds.length === snapshot.headIds.length &&
		headIds.every((head, index) => head === snapshot.headIds[index])
	)
		return snapshot
	return {
		...snapshot,
		entries,
		headId,
		headIds,
		status,
	} satisfies Snapshot
}

/** 乐观回显的本地占位 id 前缀（send 里的 optimistic-）；按会话最多一条。 */
const optimisticPrefix = 'optimistic-'

/** 逐字节内容相等：事件对象每次都是新解析的 JSON，引用比较永远失败。 */
function sameMessage(a: Message, b: Message) {
	if (
		a.parentId !== b.parentId ||
		a.role !== b.role ||
		a.at !== b.at ||
		a.status !== b.status ||
		a.error !== b.error ||
		a.parts.length !== b.parts.length
	)
		return false
	return a.parts.every((part, index) => samePart(part, b.parts[index]))
}

function samePart(a: Part, b: Part) {
	if (a.type !== b.type) return false
	if (a.type === 'text' && b.type === 'text') return a.text === b.text
	if (a.type === 'reasoning' && b.type === 'reasoning') return a.text === b.text
	if (a.type === 'image' && b.type === 'image')
		return a.attachment.id === b.attachment.id
	if (a.type === 'tool' && b.type === 'tool')
		return a.id === b.id && a.input === b.input && a.result === b.result
	// 名称/角色/状态都在 SubtaskCard 里逐项渲染，任一项变化都不能直通旧引用。
	if (a.type === 'subtask' && b.type === 'subtask')
		return (
			a.id === b.id &&
			a.label === b.label &&
			a.role === b.role &&
			a.status === b.status
		)
	if (a.type === 'proposal' && b.type === 'proposal')
		return a.proposal === b.proposal || a.proposal.id === b.proposal.id
	return false
}

/**
 * 发送后读回的快照可能比已到的流式事件旧：保留已经长在新消息之后的内容。
 * 追加缺失行时拼共享前缀数组而不是逐条 upsert——否则每条入位后，
 * 下一条又落在末端触发整表 map 重写，前面每一行的引用全被换掉，
 * 整轮合并渲染的 memo 全部失效。
 */
function settle(latest: Snapshot | null, next: Snapshot, headId: string) {
	if (latest?.session.sessionId !== next.session.sessionId) return next
	const known = new Set(next.entries.map((entry) => entry.id))
	const missing = latest.entries.filter((entry) => !known.has(entry.id))
	// 分支判定要走在合并后的数组上：长大的末端可能途经本次快照缺失的行
	// （乐观回显/流式增量比 chat.get 先到的内容），只在 next.entries 里找
	// 会在链断处提前停下、误判成分支外。
	const merged = missing.length ? [...next.entries, ...missing] : next.entries
	const grown = [latest.headId, ...latest.headIds].findLast(
		(head) =>
			head !== headId &&
			branchPath(merged, head).some((entry) => entry.id === headId),
	)
	if (!grown) return next
	return {
		...next,
		entries: merged,
		headId: grown,
		headIds: [...new Set([...next.headIds, ...latest.headIds])].filter(
			(head) => head !== headId,
		),
		status: latest.status,
	}
}

function call<K extends Parameters<typeof window.novelive.call>[0]>(
	command: K,
	payload: CommandInput<K>,
) {
	return window.novelive.call(command, payload).promise
}

export function useAgentChat(workId: string, library?: LibraryStore) {
	const [sessions, setSessions] = useState<ChatSession[]>()
	const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
	const [chapterTitles, setChapterTitles] = useState<Record<string, string>>({})
	const [chapterOrder, setChapterOrder] = useState<Record<string, number>>({})
	const [entryNames, setEntryNames] = useState<Record<string, string>>({})
	const [volumeTitles, setVolumeTitles] = useState<Record<string, string>>({})
	const [assetInfo, setAssetInfo] = useState<AssetLabelInfo>({})
	const [error, setError] = useState<HumanizedError | undefined>()
	const [stopped, setStopped] = useState<ReadonlySet<string>>(new Set())
	const [jobs, setJobs] = useState<Record<string, ChatJob>>({})
	const [production, setProduction] =
		useState<CommandOutput<'production.get'>>()
	const active = useRef<string | null>(null)

	/** UI 事件边界（形态 2）：错误转成创作者可见的一句话，原始细节进折叠的「详细信息」 */
	const fail = useCallback(
		(message: string) => (cause: unknown) => {
			const humanized = humanizeError(cause)
			setError({ ...humanized, message })
		},
		[],
	)
	const open = useCallback(
		async (sessionId: string, headId?: string) => {
			active.current = sessionId
			const [next, jobList] = await Promise.all([
				call('chat.get', {
					workId,
					sessionId,
					...(headId ? { headId } : {}),
				}),
				call('chat.jobs', { workId, sessionId }),
			])
			if (active.current === sessionId) {
				setSnapshot(next)
				setJobs(
					Object.fromEntries(jobList.jobs.map((job) => [job.proposalId, job])),
				)
			}
			return next
		},
		[workId],
	)
	const load = useCallback(async () => {
		const { sessions } = await call('chat.list', { workId })
		setSessions(sessions)
		const current =
			sessions.find((session) => session.sessionId === active.current) ??
			sessions[0]
		if (current) await open(current.sessionId)
		else {
			active.current = null
			setSnapshot(null)
		}
	}, [workId, open])

	useEffect(() => {
		active.current = null
		setSnapshot(null)
		setError(undefined)
		void load().catch(fail(t('无法读取会话')))
		void call('production.get', { workId })
			.then((production) => {
				setProduction(production)
				setChapterTitles(production.chapterTitles ?? {})
				setChapterOrder(
					Object.fromEntries(
						(production.chapters ?? []).map((chapter, index) => [
							chapter.chapterId,
							index + 1,
						]),
					),
				)
			})
			.catch(fail(t('无法读取会话')))
		const offEvent = window.novelive.on('event', (envelope: EventEnvelope) => {
			if (
				envelope.scope === 'work' &&
				envelope.scopeId === workId &&
				envelope.event.type === 'production.snapshot'
			) {
				// 窄化不进闭包：先从事件里取出负载（类型在此刻已经窄化），
				// 状态更新器内不再回读 envelope.event。
				const payload = envelope.event.payload
				// 快照事件每次重建整棵对象树：结构相等合并让逐字段相同的章节行
				// 保住引用，redoChapter 确认卡的进度行才能按行精准重渲（而不是
				// 每张快照把全部气泡的 memo 打穿）。
				setProduction((current) =>
					current === undefined ? payload : reconcileDeep(current, payload),
				)
				return
			}
			if (envelope.event.type === 'chat.job') {
				const payload = envelope.event.payload
				if (payload.workId !== workId) return
				if (payload.job.sessionId === active.current)
					setJobs((current) => ({
						...current,
						[payload.job.proposalId]: payload.job,
					}))
				return
			}
			if (envelope.event.type !== 'chat.message') return
			const payload = envelope.event.payload as MessageEvent
			if (payload.workId !== workId) return
			if (payload.status === 'cancelled')
				setStopped((ids) => new Set(ids).add(payload.message.id))
			if (payload.title) {
				const title = payload.title
				setSessions((list) =>
					list?.map((session) =>
						session.sessionId === payload.sessionId
							? { ...session, title }
							: session,
					),
				)
				setSnapshot((current) =>
					current && current.session.sessionId === payload.sessionId
						? { ...current, session: { ...current.session, title } }
						: current,
				)
			}
			if (payload.sessionId === active.current) {
				setSnapshot((current) =>
					current ? mergeMessage(current, payload) : current,
				)
				// 父行缺口兜底：助手消息指向一个本地不存在的父行且事件未携带
				// 用户行时，分支链会断在缺口处（整轮新内容不可见）——按事件头
				// 重读一次快照补齐。正常路径（事件已带用户行/乐观换键命中）
				// 不会触发这里。
				const parentId = payload.message.parentId
				if (
					parentId &&
					!payload.user &&
					latest.current &&
					!latest.current.entries.some(
						(entry) =>
							entry.id === parentId || entry.id.startsWith(optimisticPrefix),
					)
				)
					void call('chat.get', {
						workId,
						sessionId: payload.sessionId,
						headId: payload.headId,
					})
						.then((next) => {
							if (active.current === payload.sessionId)
								setSnapshot((current) =>
									current ? settle(current, next, payload.headId) : current,
								)
						})
						.catch(fail(t('无法读取会话')))
			}
		})
		const offReady = window.novelive.on('creator.ready', () => {
			void load().catch(fail(t('无法读取会话')))
		})
		return () => {
			offEvent()
			offReady()
		}
	}, [workId, load, fail])

	// 卷标题与卷归属来自共享书库（CON-1），不再单独拉 library.list；
	// 面板不在 outlet 树里，store 由 AppShell 经 props 传入。
	// 独立 effect：书库后到时（loading → ready）以及制作推进时都跟着刷新。
	const libraryWorks = library?.works
	useEffect(() => {
		const works = libraryWorks ?? []
		setVolumeTitles(
			Object.fromEntries(
				works.flatMap((work) =>
					work.project
						? [[work.project.volumeId, work.project.volumeTitle]]
						: [],
				),
			),
		)
		// 导入的单作品没有工程与卷：没有 bible 可读，
		// 素材键退回逐段人性化的 slug 展示（既有产品行为），刻意跳过 bible.get。
		const volumeId = works.find((work) => work.workId === workId)?.project
			?.volumeId
		if (!volumeId) {
			// 卷归属消失（卷合并把这部作品丢掉、书库退回 loading 空数据）时
			// 必须清掉上一卷读到的词条名/素材信息——否则面板把合并前的
			// bible 词条渲染到新卷的内容上，张冠李戴。
			setEntryNames({})
			setAssetInfo({})
			return
		}
		let active = true
		void call('bible.get', { workId, volumeId })
			.then((bible) => {
				if (!active) return
				setEntryNames(collectEntryNames(bible))
				setAssetInfo(assetLabelInfoFromBible(bible))
			})
			.catch(fail(t('无法读取会话')))
		return () => {
			active = false
		}
	}, [workId, libraryWorks, fail])

	const latest = useRef(snapshot)
	latest.current = snapshot
	const creating = useRef<Promise<Snapshot> | null>(null)

	const create = useCallback(async () => {
		const created = await call('chat.create', { workId })
		active.current = created.session.sessionId
		latest.current = created
		setSnapshot(created)
		setSessions((list) => [created.session, ...(list ?? [])])
		return created
	}, [workId])

	const ensure = useCallback(async () => {
		if (latest.current) return latest.current
		creating.current ??= create().finally(() => {
			creating.current = null
		})
		return creating.current
	}, [create])

	return {
		sessions: sessions ?? [],
		loaded: sessions !== undefined,
		snapshot,
		chapterTitles,
		chapterOrder,
		entryNames,
		volumeTitles,
		assetInfo,
		stopped,
		jobs,
		production,
		error,
		setError,
		open: (sessionId: string, headId?: string) =>
			open(sessionId, headId).catch(fail(t('无法打开会话'))),
		create: () => create().catch(fail(t('无法新建会话'))),
		async rename(sessionId: string, title: string) {
			const renamed = await call('chat.rename', { workId, sessionId, title })
			setSessions((list) =>
				list?.map((session) =>
					session.sessionId === sessionId ? renamed : session,
				),
			)
			if (snapshot?.session.sessionId === sessionId)
				setSnapshot({ ...snapshot, session: renamed })
		},
		async remove(sessionId: string) {
			await call('chat.delete', { workId, sessionId })
			if (active.current === sessionId) active.current = null
			await load()
		},
		async attach(file: File) {
			if (file.size > attachmentSizeCap)
				throw attachmentError(
					t('图片「{{name}}」太大（超过 20MB），请压缩后再添加。', {
						name: file.name || t('粘贴的图片'),
					}),
				)
			const { session } = await ensure()
			const bytes = new Uint8Array(await file.arrayBuffer())
			return call('chat.attach', {
				workId,
				sessionId: session.sessionId,
				name: file.name || t('粘贴的图片'),
				mimeType: file.type as Attachment['mimeType'],
				base64: base64Encode(bytes),
			})
		},
		async send(
			text: string,
			attachmentIds: string[],
			parentId: string | null,
			position?: Position,
			attachments?: Attachment[],
		) {
			const current = await ensure()
			const { sessionId } = current.session
			// 乐观回显：不等两个 IPC 往返，先把我的消息插进本地快照；
			// 流式事件带着真实 id 到达后由 mergeMessage/settle 对齐，
			// 失败则回滚快照，文字由输入框恢复（Composer 只在成功后清空）。
			const optimisticId = `optimistic-${Date.now()}`
			const optimistic: Entry = {
				id: optimisticId,
				parentId,
				at: new Date().toISOString(),
				kind: 'message',
				role: 'user',
				parts: [
					...(text ? ([{ type: 'text', text }] as Part[]) : []),
					...(attachments ?? [])
						.filter((item) => attachmentIds.includes(item.id))
						.map((attachment): Part => ({ type: 'image', attachment })),
				],
			}
			const rollback = snapshot
			if (active.current === sessionId && rollback)
				setSnapshot({
					...rollback,
					entries: [...rollback.entries, optimistic],
					headId: optimisticId,
					headIds: rollback.headIds.some((head) => head === parentId)
						? rollback.headIds.map((head) =>
								head === parentId ? optimisticId : head,
							)
						: [...rollback.headIds, optimisticId],
				})
			let headId: string
			try {
				const sent = await call('chat.send', {
					workId,
					sessionId,
					expectedHeadId: current.headId,
					parentId,
					content: text
						? { text, attachmentIds }
						: { text: '', attachmentIds: attachmentIds as [string] },
					...(position ? { position } : {}),
				})
				headId = sent.headId
			} catch (cause) {
				if (active.current === sessionId)
					setSnapshot((latestSnapshot) =>
						latestSnapshot &&
						rollback &&
						latestSnapshot.entries.some((entry) => entry.id === optimisticId)
							? rollback
							: latestSnapshot,
					)
				throw cause
			}
			active.current = sessionId
			let next: Snapshot
			try {
				next = await call('chat.get', { workId, sessionId, headId })
			} catch (cause) {
				// 消息已发出（chat.send 成功），只有刷新失败：显示错误并保留原因，不重抛
				const humanized = humanizeError(cause)
				setError({
					...humanized,
					message: t('消息已发出，但无法刷新会话，请重试'),
				})
				return
			}
			if (active.current === sessionId)
				setSnapshot((latestSnapshot) => {
					const settled = settle(latestSnapshot, next, headId)
					if (!settled.entries.some((entry) => entry.id === optimisticId))
						return settled
					return {
						...settled,
						entries: settled.entries.filter(
							(entry) => entry.id !== optimisticId,
						),
						headIds: settled.headIds.filter((head) => head !== optimisticId),
					}
				})
			setSessions((list) =>
				list?.map((session) =>
					session.sessionId === sessionId ? next.session : session,
				),
			)
		},
		async stop() {
			if (!snapshot?.headId) return
			await call('chat.stop', {
				workId,
				sessionId: snapshot.session.sessionId,
				headId: snapshot.headId,
			})
		},
		resolve(
			proposalId: string,
			decision: CommandInput<'proposal.resolve'>['decision'],
		) {
			return call('proposal.resolve', { workId, proposalId, decision })
		},
	}
}
