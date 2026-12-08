import {
	type CommandInput,
	type CommandOutput,
	commandError,
	type Proposal,
} from '@novelive/creator/contract'
import { Check } from 'lucide-react'
import {
	type ReactNode,
	startTransition,
	useCallback,
	useEffect,
	useMemo,
	useOptimistic,
	useRef,
	useState,
} from 'react'
import { useOutletContext } from 'react-router-dom'
import { useToast } from '../../components'
import type { DropdownItem } from '../../components/Dropdown'
import { useRegenerate } from '../../components/regenerate/useRegenerate'
import { formatVolumeLabel } from '../../format/chapter'
import type { HumanizedError } from '../../format/errors'
import { useCachedQuery } from '../../hooks/useCachedQuery'
import { scoped } from '../../i18n'
import type { LibraryStore } from '../../shell/library-store'
import { approvalNotice } from './approval-notice'
import { bibleError } from './bible-error'
import type {
	Bible,
	BibleCharacter,
	BibleEntry,
	PreviewTarget,
	ResolvedAssetMap,
} from './bibleHelpers'
import {
	assetResourceUrl,
	chapterText,
	isWithinChapter,
	locationCandidateAssetIds,
	parseChapterNumber,
} from './bibleHelpers'
import { candidateTitle } from './candidate-title'
import { type CategoryKey, categories } from './categories'
import type { EditableSaveResult } from './EditableText'
import { formatConflictValue, labelFor } from './valueFormat'

const t = scoped('bible')

/** 冲突字段级差异：before 是已确认原值、after 是新提取值，均经人性化格式化 */
export interface ConflictField {
	key: string
	label: string
	before?: string
	after?: string
}

/** 一条待决冲突（内联比较块的渲染单元）：全部展示字段已在 hook 内合成 */
export interface ConflictItem {
	key: string
	proposalId: string
	category: CategoryKey
	entryId: string
	entryTitle: string
	op: 'add' | 'update' | 'delete' | 'none'
	prompt: string
	fields: ConflictField[]
	canApprove: boolean
	staleReason?: string
}

/** 索引行：左侧条目列表的统一行模型，绝不渲染内部 id */
export interface IndexRow {
	id: string
	category: CategoryKey
	title: string
	subtitle?: string
	entry: BibleEntry
	status: 'conflict' | 'candidate' | 'confirmed'
	/** 头像素材的宿主条目 id：关系索引行挂角色 id（`char:<id>` 行不直接对应条目 id） */
	avatarEntryId?: string
}

/** 索引分组：存在冲突 → 主要 → 其他（搜索与章节截止已应用） */
export interface IndexGroups {
	conflicts: IndexRow[]
	primary: IndexRow[]
	other: IndexRow[]
}

interface AgentOutlet {
	setAgentPosition?(position: CommandInput<'chat.send'>['position']): void
	openAgent?(): void
	/** Agent 面板打开中（覆盖在主区域右侧，不挤压容器宽度） */
	agentOpen?: boolean
	library?: LibraryStore
}

/** useBibleProjection 返回的视图模型：视图组件只依赖这个命名契约。 */
export interface BibleProjectionData {
	workId: string | undefined
	bible: Bible | undefined
	/** 待定候选（乐观投影）：处置动作一经点击即从列表消失，失败或撤销时恢复 */
	proposals: Proposal[]
	category: CategoryKey
	setCategory: (category: CategoryKey) => void
	error: HumanizedError | undefined
	/** 冷加载（无任何数据的首帧）：渲染骨架屏；重访缓存命中时恒为 false */
	loading: boolean
	/** 后台重验中（已有数据在屏）：只配安静的刷新痕迹，不再上骨架 */
	revalidating: boolean
	/** 立即重验（手动刷新入口） */
	reload: () => void
	focused: string
	setFocused: (id: string) => void
	preview: PreviewTarget | null
	setPreview: (target: PreviewTarget | null) => void
	chapterOrder: ReadonlyMap<string, number> | undefined
	chapterCutoff: number
	setChapterCutoff: (value: number) => void
	manualCutoff: { current: boolean }
	totalChapters: number
	volumeOptions: { value: string; label: string }[]
	eyebrow: string | undefined
	entries:
		| Bible['characters']
		| Bible['relations']
		| Bible['locations']
		| Bible['timeline']
		| Bible['foreshadowing']
		| Bible['styles']
		| Bible['glossary']
	selected: BibleEntry | undefined
	selectedCharacter: BibleCharacter | undefined
	resolvedAssets: ResolvedAssetMap
	assetVersions: Record<string, number>
	regenKeys: Record<string, boolean>
	handleAskAgent: (entryId: string) => void
	regenMenuItems: (assetId: string, label: string) => DropdownItem[]
	regenModals: ReactNode
	regenActive: boolean
	previewRegen: boolean
	previewVersion: number
	previewUrl: string | undefined
	resetCutoff: () => void
	patchEntry: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	openInFolder: (entryId: string) => void

	/* —— 任务 03 新增：计数、索引、内联冲突审阅、批量确认 —— */

	/** 全卷冲突条目数（后端统计，含术语） */
	conflictCount: number
	/** 全卷未核对候选数（与 conflictCount 互斥） */
	unreviewedCount: number
	/** 各分类条目数（章节截止已应用），供分段标签计数 */
	categoryCounts: Record<CategoryKey, number>
	/** 各分类冲突条目数，供「全部冲突」跳转与标签角标 */
	conflictCountFor: (key: CategoryKey) => number
	/** 索引搜索词与 setter（`/` 聚焦由视图处理） */
	searchQuery: string
	setSearchQuery: (query: string) => void
	/** 索引分组（冲突 → 主要 → 其他；搜索词与章节截止已应用） */
	indexGroups: IndexGroups
	/** 「N 条未核对」过滤芯片：开启后索引/列表只留候选与冲突条目 */
	unreviewedOnly: boolean
	setUnreviewedOnly: (value: boolean | ((v: boolean) => boolean)) => void
	/** 全部待定冲突的有序列表（分类标签页顺序 → 条目名），J/K 导航按此顺序 */
	conflicts: ConflictItem[]
	/** 当前键盘审阅聚焦的冲突 key */
	conflictFocusKey: string | undefined
	/** 聚焦某条冲突（同时切换分类与选中条目，让内联比较块进入视口） */
	focusConflict: (key: string | undefined) => void
	focusNextConflict: () => void
	focusPrevConflict: () => void
	/** 跳到第一条冲突（头部主操作按钮用） */
	focusFirstConflict: () => void
	/** 某条目上的冲突列表（内联比较块数据源） */
	conflictsForEntry: (category: CategoryKey, entryId: string) => ConflictItem[]
	/** 处置进行中的候选 id 集（逐条目 pending，替代全局 busy 锁） */
	pendingIds: ReadonlySet<string>
	/** 单条冲突的处置阶段：idle 无动作 / pending 采用 IPC 进行中 / undoable 6 秒撤销窗内 */
	resolvingState: (item: ConflictItem) => 'idle' | 'pending' | 'undoable'
	/** 采用新值（approve）：乐观移除，失败恢复并上屏错误 */
	adoptConflict: (item: ConflictItem) => void
	/** 保留原值（reject）：乐观移除，拒绝提交延迟 6 秒——窗口内可撤销或补理由。
	 *  hook 自身不再弹共享 toast；视图按 undoableRejects 渲染撤销/补理由 toast。 */
	keepOriginal: (item: ConflictItem) => void
	/** 当前处于 6 秒撤销窗内的冲突（窗口关闭即消失）；视图据此渲染每张
	 *  撤销/补理由 toast（撤销 → undoResolve，添加理由 → addReason）。 */
	undoableRejects: ConflictItem[]
	/** 在 6 秒窗口内为保留原值补充理由（立即提交拒绝） */
	addReason: (item: ConflictItem, reason: string) => void
	/** 在 6 秒窗口内撤销保留原值：冲突重新出现（后端从未变更） */
	undoResolve: (item: ConflictItem) => void
	/** 批量确认：category 本类 / all 全卷（含术语），单事件原子落盘 */
	confirmBatch: (scope: 'category' | 'all') => void
	confirmBatchPending: boolean
	/** Agent 面板打开中：侧栏断点按覆盖宽度收敛（面板浮在档案上，不改变容器宽度） */
	agentOpen: boolean
}

/* 内部：条目主章节字段（截止过滤与索引副标题共用） */
function entryChapter(
	entry: BibleEntry,
	category: CategoryKey,
): string | undefined {
	switch (category) {
		case 'characters':
		case 'locations':
			return entry.firstSeenChapter ?? entry.revealedChapter
		case 'relations':
			return (entry as Bible['relations'][number]).revealedChapter
		case 'timeline':
			return (entry as Bible['timeline'][number]).chapterId
		case 'foreshadowing':
			return (entry as Bible['foreshadowing'][number]).plantedChapter
		default:
			return undefined
	}
}

/** 索引行展示名：按条目自身的开放字段合成，绝不渲染内部 id。 */
function entryDisplayTitle(entry: BibleEntry, category: CategoryKey): string {
	if ('name' in entry && typeof entry.name === 'string' && entry.name.trim())
		return entry.name
	if (category === 'glossary' && 'written' in entry) {
		const written = typeof entry.written === 'string' ? entry.written : ''
		const original =
			'original' in entry && typeof entry.original === 'string'
				? entry.original
				: ''
		if (written && original && written !== original)
			return `${original} → ${written}`
		if (written) return written
		if (original) return original
	}
	if ('event' in entry && typeof entry.event === 'string' && entry.event.trim())
		return entry.event
	if (
		'description' in entry &&
		typeof entry.description === 'string' &&
		entry.description.trim()
	) {
		const text = entry.description.trim()
		return text.length > 40 ? `${text.slice(0, 40)}…` : text
	}
	return t('未命名条目')
}

/** 冲突提案变更种类 → 分类键（静态查找表，候选抽屉的 collection 同构） */
const kindCategory = {
	character: 'characters',
	relation: 'relations',
	location: 'locations',
	timeline: 'timeline',
	foreshadowing: 'foreshadowing',
	style: 'styles',
	glossary: 'glossary',
} as const satisfies Record<string, CategoryKey>

/** 提案里 bible/glossary 变更条目的开放形状：id 必有，其余字段开放 */
type ProposalEntryShape = { id: string } & Record<string, unknown>

/** bible/glossary 变更种类（契约封闭枚举，与 kindCategory 键一一对应） */
type ChangeKind = keyof typeof kindCategory

interface ProposalChangeRow {
	kind: ChangeKind
	op: ConflictItem['op']
	entry: ProposalEntryShape
}

/** 提案载荷展开为统一的变更行（术语提案每行一条 entry，op 语义按 update）。 */
function proposalChanges(proposal: Proposal): ProposalChangeRow[] {
	const payload = proposal.payload
	if (payload.kind === 'bible')
		return payload.changes.map((change) => ({
			kind: change.kind as ChangeKind,
			op: change.op,
			entry: change.entry as ProposalEntryShape,
		}))
	if (payload.kind === 'glossary')
		return payload.changes.map((entry) => ({
			kind: 'glossary',
			op: 'update' as const,
			entry: entry as ProposalEntryShape,
		}))
	return []
}

/** 字段级差异提取：新值相对原值的每个顶层键一行；状态/证据等内部键
 *  不上屏，章节、角色引用、枚举、参考图全部经 valueFormat 转可读文本。
 *  字段词典不认识的键（bibleFieldLabel → undefined）整行省略，
 *  绝不把英文键名拆词上屏。 */
function diffFields(
	before: Record<string, unknown> | undefined,
	after: Record<string, unknown>,
	ctx: {
		chapterOrder?: ReadonlyMap<string, number>
		characters?: readonly { id: string; name: string }[]
	},
): ConflictField[] {
	const hidden = new Set([
		'id',
		'status',
		'conflict',
		'occurrences',
		'evidence',
		'layer',
		'scope',
	])
	const fields: ConflictField[] = []
	for (const key of Object.keys(after)) {
		if (hidden.has(key)) continue
		const label = labelFor(key)
		if (label === undefined) continue
		const afterValue = after[key]
		if (afterValue === undefined) continue
		const beforeValue = before?.[key]
		if (JSON.stringify(beforeValue) === JSON.stringify(afterValue)) continue
		const format = (value: unknown) =>
			formatConflictValue(value, { ...ctx, key })
		fields.push({
			key,
			label,
			before: beforeValue === undefined ? undefined : format(beforeValue),
			after: format(afterValue),
		})
	}
	return fields
}

/** 6 秒撤销窗内的待提交拒绝：窗口关闭时按最终理由（可空）一次性结算 */
interface DeferredReject {
	item: ConflictItem
	timer: ReturnType<typeof setTimeout>
	reason?: string
}

/**
 * 设定集页的数据与副作用 hook：状态、加载（SWR 缓存）、卷/章节派生、
 * 素材解引与重绘、Agent 位置同步、内联冲突处置（乐观 + 逐条 pending +
 * 6 秒撤销/补理由）、批量确认全部集中在这里；视图组件只接收渲染数据与回调。
 */
export function useBibleProjection({
	workId,
	volumeId,
	initialCategory,
	initialEntry,
}: {
	workId: string | undefined
	volumeId: string
	/** URL 深链（`?category=`）：非法值回落默认分类 */
	initialCategory?: string
	/** URL 深链（`?entry=`）：定位具体条目或关系角色组（`char:<id>`） */
	initialEntry?: string
}) {
	const toast = useToast()
	const outlet = useOutletContext<AgentOutlet | undefined>()
	// URL 深链：?category= 非法值回落 characters；?entry= 首帧聚焦（含关系
	// 角色组 `char:<id>` 约定——Runs/编辑器链接可直接落到目标条目）。
	const [category, setCategory] = useState<CategoryKey>(() =>
		(categories as readonly (readonly [CategoryKey, unknown])[]).some(
			([key]) => key === initialCategory,
		)
			? (initialCategory as CategoryKey)
			: 'characters',
	)
	const [error, setError] = useState<HumanizedError>()
	const [focused, setFocused] = useState(initialEntry ?? '')
	const [preview, setPreview] = useState<PreviewTarget | null>(null)
	const [searchQuery, setSearchQuery] = useState('')
	// 「N 条未核对」过滤芯片：开启后索引/列表只留未核对候选与冲突条目
	const [unreviewedOnly, setUnreviewedOnly] = useState(false)

	// 卷切换选项
	const [works, setWorks] = useState<
		CommandOutput<'library.list'>['works'] | undefined
	>()
	// 章节截止
	const [chapterOrder, setChapterOrder] = useState<
		ReadonlyMap<string, number> | undefined
	>()
	const [playerChapterCount, setPlayerChapterCount] = useState(0)
	const [chapterCutoff, setChapterCutoff] = useState(1)
	const manualCutoff = useRef(false)
	// 准备状态：production.snapshot 迁移侦测的上一帧值
	const preparationRunning = useRef<boolean | undefined>(undefined)
	// 素材解引与重绘
	const [resolvedAssets, setResolvedAssets] = useState<ResolvedAssetMap>({})
	const [assetVersions, setAssetVersions] = useState<Record<string, number>>({})
	// 共享重绘流程（BI-6/ED-9）：取消、进度、未挑选候选的待处理保留全部
	// 由 useRegenerate 提供；modal 节点经返回值交给视图渲染一次。
	const regenFlow = useRegenerate({
		workId: workId ?? '',
		onApplied: async (assetId) => {
			if (!workId) return
			const asset = await window.novelive.call('production.resolveAsset', {
				workId,
				assetId,
			}).promise
			setResolvedAssets((previous) => ({
				...previous,
				[assetId]: asset?.cachePath ?? null,
			}))
			setAssetVersions((previous) => ({
				...previous,
				[assetId]: (previous[assetId] ?? 0) + 1,
			}))
		},
	})

	/* —— 数据加载：SWR 缓存（任务 02 useCachedQuery）——
	 * 重访立即以陈旧数据渲染、后台重验；冷加载由 loading 区分出骨架屏。 */
	const queryKey = workId ? `bible:${workId}:${volumeId}` : null
	const fetchBible = useCallback(async () => {
		if (!workId) throw new Error('missing workId')
		return window.novelive.call('bible.get', { workId, volumeId }).promise
	}, [workId, volumeId])
	const {
		data: bible,
		error: queryError,
		isLoading,
		isValidating,
		mutate,
	} = useCachedQuery<Bible>(queryKey, fetchBible)

	// 查询错误上屏（bibleError 人性化）；事件错误（素材解引等）共用同一通道
	useEffect(() => {
		if (queryError) setError(bibleError(queryError))
	}, [queryError])

	const mutateRef = useRef(mutate)
	mutateRef.current = mutate
	useEffect(() => {
		if (!workId) return
		// 实时失效（BI-1/BI-2）：写入与准备状态迁移触发后台重验，
		// startTransition 包装——重验合并进渲染管线，不再硬切 spinner；
		// 处置/编辑后不再手动二次拉取，bible.changed 事件是唯一事实源。
		const reload = () => {
			startTransition(() => {
				void mutateRef.current()
			})
		}
		const off = window.novelive.on('creator.ready', reload)
		const offEvent = window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
			const event = envelope.event
			if (event.type === 'bible.changed') {
				reload()
				return
			}
			if (event.type === 'production.snapshot') {
				const preparation = event.payload.preparation
				const running = preparation?.status === 'running'
				if (preparationRunning.current !== running) {
					preparationRunning.current = running
					reload()
				}
			}
		})
		return () => {
			off()
			offEvent()
		}
	}, [workId])

	const reload = useCallback(() => {
		startTransition(() => {
			void mutateRef.current()
		})
	}, [])

	/* —— 乐观候选投影：useOptimistic + 处置意图注册表 ——
	 * useOptimistic 的语义是纯粹转换期的：转换一结束投影立即回弹到基线，
	 * 且回弹与 effect 清理之间存在不可控的渲染空窗（实证：回弹帧会把
	 * 已解决的候选复活一帧）。因此可见性完全不依赖 effect 时序——
	 * `intents` 注册表在派发动作的同一拍同步记录处置意图，renders 期间
	 * 同步求值：意图为 hidden 的候选一律不渲染，直到服务端清单追平
	 * （候选真的消失 = 解决落实；或仍在 = 继续压住等下一帧）。
	 * 求值是纯函数，无空窗：基线变化与意图注册在同一渲染管线内合流。
	 * useOptimistic 仍负责转换期内的平滑投影（与注册表同向叠加），
	 * 让过渡帧与最终帧之间不出现数量跳变。
	 * revived：失败或撤销时把候选按服务端原顺序插回，直至服务端清单
	 * 重新出现该候选（真相追上）或创作者再次处置。 */
	const baseProposals = useMemo(
		() => bible?.proposals ?? [],
		[bible?.proposals],
	)
	// 处置意图：id → 'hidden'（解决/保留原值已提交或待提交，一律压住）
	const [intents, setIntents] = useState<ReadonlyMap<string, 'hidden'>>(
		new Map(),
	)
	const [revived, setRevived] = useState<readonly Proposal[]>([])
	const [optimisticProposals, dispatchOptimistic] = useOptimistic(
		baseProposals,
		(state: Proposal[], proposalId: string) =>
			state.filter((proposal) => proposal.id !== proposalId),
	)
	const baseProposalMap = useMemo(() => {
		const map = new Map<string, number>()
		baseProposals.forEach((proposal, index) => {
			map.set(proposal.id, index)
		})
		return map
	}, [baseProposals])

	const proposals = useMemo(() => {
		// 同步求值（无 effect 空窗）：hidden 意图一律压住——无论候选此刻
		// 在基线里、还是刚被 useOptimistic 的回弹复活。回弹复活与服务端
		// 仍待定在外观上无法区分，但处置意图是明确事实：创作者已点击
		// 解决/保留，resolve 已提交或即将提交——它不该再出现在审阅队列。
		// 服务端追平由清理 effect 负责（候选离开基线后意图失效丢弃）。
		const visible: Proposal[] = []
		for (const proposal of optimisticProposals) {
			if (intents.get(proposal.id) === 'hidden') continue
			visible.push(proposal)
		}
		if (!revived.length) return visible
		const merged = [...visible]
		for (const proposal of revived) {
			if (merged.some((item) => item.id === proposal.id)) continue
			const at = baseProposalMap.get(proposal.id)
			merged.splice(
				at === undefined ? merged.length : Math.min(at, merged.length),
				0,
				proposal,
			)
		}
		return merged
	}, [optimisticProposals, intents, revived, baseProposalMap])

	// 服务端清单追平时清理已失效的注册项（纯簿记，不影响可见性求值）：
	// hidden 意图在候选离开服务端清单后即可丢弃；revived 在候选回到
	// 服务端清单时即可丢弃。
	useEffect(() => {
		setIntents((previous) => {
			let changed = false
			const next = new Map(previous)
			for (const id of previous.keys()) {
				if (!baseProposalMap.has(id)) {
					next.delete(id)
					changed = true
				}
			}
			return changed ? next : previous
		})
		setRevived((previous) => {
			const next = previous.filter(
				(proposal) => !baseProposalMap.has(proposal.id),
			)
			return next.length === previous.length ? previous : next
		})
	}, [baseProposalMap])

	const hideProposal = useCallback((proposalId: string) => {
		setIntents((previous) => {
			if (previous.get(proposalId) === 'hidden') return previous
			const next = new Map(previous)
			next.set(proposalId, 'hidden')
			return next
		})
		// 重新隐藏时撤销任何早先的 revive（又处置了一次）
		setRevived((previous) =>
			previous.some((item) => item.id === proposalId)
				? previous.filter((item) => item.id !== proposalId)
				: previous,
		)
	}, [])
	const unhideProposal = useCallback((proposalId: string) => {
		setIntents((previous) => {
			if (!previous.has(proposalId)) return previous
			const next = new Map(previous)
			next.delete(proposalId)
			return next
		})
	}, [])
	const reviveProposal = useCallback((proposal: Proposal) => {
		setIntents((previous) => {
			if (!previous.has(proposal.id)) return previous
			const next = new Map(previous)
			next.delete(proposal.id)
			return next
		})
		setRevived((previous) =>
			previous.some((item) => item.id === proposal.id)
				? previous
				: [...previous, proposal],
		)
	}, [])

	// 处置状态：逐条 pending（替代全局 busy 锁）+ 6 秒撤销窗。
	// 撤销窗是响应式状态（deferredRejects），视图据此渲染撤销/补理由
	// toast（每条 undoable 冲突一张），窗口关闭即消失。
	const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set())
	const [deferredRejects, setDeferredRejects] = useState<
		ReadonlyMap<string, DeferredReject>
	>(new Map())
	const flushDeferred = useCallback((proposalId: string) => {
		setDeferredRejects((previous) => {
			const deferred = previous.get(proposalId)
			if (!deferred) return previous
			clearTimeout(deferred.timer)
			const next = new Map(previous)
			next.delete(proposalId)
			return next
		})
	}, [])
	// 卸载时结算：延迟窗内的拒绝必须提交，绝不静默吞掉创作者的决定。
	// 经 ref 读取最新窗口集，避免闭包捕获到旧帧。
	const deferredRejectsRef = useRef(deferredRejects)
	deferredRejectsRef.current = deferredRejects
	useEffect(
		() => () => {
			for (const deferred of deferredRejectsRef.current.values()) {
				clearTimeout(deferred.timer)
				if (workId)
					void window.novelive
						.call('proposal.resolve', {
							workId,
							proposalId: deferred.item.proposalId,
							decision: {
								kind: 'reject',
								...(deferred.reason ? { reason: deferred.reason } : {}),
							},
						})
						.promise.catch(() => {})
			}
			deferredRejectsRef.current = new Map()
		},
		[workId],
	)

	/* —— 冲突模型：内嵌提案 → 分类归并的字段级差异清单 —— */
	const valueCtx = useMemo(
		() => ({ chapterOrder, characters: bible?.characters ?? [] }),
		[chapterOrder, bible?.characters],
	)
	const conflicts = useMemo<ConflictItem[]>(() => {
		if (!bible) return []
		const items: ConflictItem[] = []
		for (const proposal of proposals) {
			if (proposal.status !== 'pending') continue
			const action = bible.proposalActions[proposal.id]
			for (const change of proposalChanges(proposal)) {
				const entryCategory = kindCategory[change.kind]
				if (!entryCategory) continue
				const entryId = change.entry.id
				const committed = (bible[entryCategory] as readonly BibleEntry[]).find(
					(entry) => entry.id === entryId,
				)
				items.push({
					key: `${proposal.id}/${change.kind}/${entryId}`,
					proposalId: proposal.id,
					category: entryCategory,
					entryId,
					entryTitle: candidateTitle(
						change.kind,
						change.entry,
						bible,
						proposals,
					),
					op: change.op,
					prompt: proposal.prompt,
					fields: diffFields(
						committed as Record<string, unknown> | undefined,
						change.entry,
						valueCtx,
					),
					canApprove: action?.canApprove ?? true,
					staleReason: action?.reason,
				})
			}
		}
		// 有序：分类标签页顺序 → 条目名，J/K 导航严格按此走
		const order = new Map(categories.map(([key], index) => [key, index]))
		return items.sort(
			(a, b) =>
				(order.get(a.category) ?? 0) - (order.get(b.category) ?? 0) ||
				a.entryTitle.localeCompare(b.entryTitle) ||
				a.key.localeCompare(b.key),
		)
	}, [bible, proposals, valueCtx])

	const conflictEntryKeys = useMemo(() => {
		const set = new Set<string>()
		for (const item of conflicts) set.add(`${item.category}/${item.entryId}`)
		return set
	}, [conflicts])

	const conflictCountFor = useCallback(
		(key: CategoryKey) => {
			const ids = new Set<string>()
			for (const item of conflicts)
				if (item.category === key) ids.add(item.entryId)
			return ids.size
		},
		[conflicts],
	)

	const conflictsForEntry = useCallback(
		(key: CategoryKey, entryId: string) =>
			conflicts.filter(
				(item) => item.category === key && item.entryId === entryId,
			),
		[conflicts],
	)

	// 卷切换：书库作品里同系列的各卷，来自共享书库（CON-1），不再单独拉取；
	// 共享 store 的事件订阅让卷切换在制作推进时自动保持新鲜。
	useEffect(() => {
		if (!workId || !outlet?.library) return
		if (outlet.library.status === 'ready') setWorks(outlet.library.works)
		else if (outlet.library.status === 'error')
			setError(
				bibleError({
					code: 'internal',
					message: outlet.library.error ?? '',
				}),
			)
	}, [workId, outlet?.library, outlet?.library?.status, outlet?.library?.works])

	// 章节顺序表：播放器章节顺序 → 序号映射
	useEffect(() => {
		if (!workId) return
		let active = true
		window.novelive
			.call('production.playerStatus', { workId })
			.promise.then((status) => {
				if (!active) return
				const order = new Map<string, number>()
				status.chapters.forEach((chapter, index) => {
					order.set(chapter.chapterId, index + 1)
				})
				setChapterOrder(order)
				setPlayerChapterCount(status.chapters.length)
			})
			.catch((failure: unknown) => {
				// 章节顺序表是「显示至第 N 章」筛选的数据源；失败必须上屏而不是静默降级
				if (active) setError(bibleError(failure))
			})
		return () => {
			active = false
		}
	}, [workId])

	// 总章数 = 播放器章数 / 书库章数 / 设定集条目最大章节号 的最大值（至少 1）
	const currentWork = useMemo(
		() => works?.find((work) => work.workId === workId),
		[works, workId],
	)
	const maxEntryChapter = useMemo(() => {
		if (!bible) return 0
		let maxParsed = 0
		const scan = (chapterId: string | undefined) => {
			const parsed = parseChapterNumber(chapterId)
			if (parsed !== undefined && parsed > maxParsed) maxParsed = parsed
		}
		for (const entry of bible.timeline) scan(entry.chapterId)
		for (const entry of bible.foreshadowing) {
			scan(entry.plantedChapter)
			scan(entry.resolvedChapter)
		}
		for (const character of bible.characters) {
			scan(character.firstSeenChapter)
			scan(character.revealedChapter)
			for (const change of character.changes ?? []) scan(change.chapterId)
			for (const costume of character.costumes ?? []) scan(costume.fromChapter)
		}
		for (const location of bible.locations) {
			scan(location.firstSeenChapter)
			scan(location.revealedChapter)
			for (const change of location.changes ?? []) scan(change.chapterId)
		}
		for (const relation of bible.relations) {
			scan(relation.firstSeenChapter)
			scan(relation.revealedChapter)
			for (const change of relation.changes ?? []) scan(change.chapterId)
		}
		return maxParsed
	}, [bible])

	const totalChapters = Math.max(
		playerChapterCount,
		currentWork?.chapters ?? 0,
		maxEntryChapter,
		1,
	)

	// 默认截止 = 总章数；用户没手动调过时跟随总章数增长
	useEffect(() => {
		setChapterCutoff((previous) =>
			manualCutoff.current ? previous : totalChapters,
		)
	}, [totalChapters])
	const volumeOptions = useMemo(() => {
		const volumes: { value: string; label: string }[] = []
		const seen = new Set<string>()
		if (currentWork?.project) {
			const siblings = works
				?.filter(
					(work) => work.project?.seriesId === currentWork.project?.seriesId,
				)
				.sort(
					(a, b) =>
						(a.project?.volumeIndex ?? 0) - (b.project?.volumeIndex ?? 0),
				)
			for (const sibling of siblings ?? []) {
				const project = sibling.project
				if (!project || seen.has(project.volumeId)) continue
				seen.add(project.volumeId)
				volumes.push({
					value: project.volumeId,
					label: formatVolumeLabel({
						index: project.volumeIndex,
						title: project.volumeTitle,
					}),
				})
			}
		}
		if (!seen.has(volumeId)) {
			const currentIndex = works?.find(
				(work) => work.project?.volumeId === volumeId,
			)?.project?.volumeIndex
			volumes.push({
				value: volumeId,
				label: formatVolumeLabel({ index: currentIndex }),
			})
		}
		return volumes
	}, [works, currentWork, volumeId])
	const eyebrow = currentWork?.project
		? [
				currentWork.project.seriesTitle,
				formatVolumeLabel({
					index: currentWork.project.volumeIndex,
					title: currentWork.project.volumeTitle,
				}),
			]
				.filter(Boolean)
				.join(' · ')
		: undefined

	/* —— 章节截止过滤 + 派生集合（全部 memoize）—— */
	const filteredCache = useMemo(() => {
		const result = {} as Record<CategoryKey, readonly BibleEntry[]>
		for (const [key] of categories) {
			if (!bible) {
				result[key] = []
				continue
			}
			result[key] = (bible[key] as readonly BibleEntry[]).filter((entry) =>
				isWithinChapter(entryChapter(entry, key), chapterCutoff, chapterOrder),
			)
		}
		return result
	}, [bible, chapterCutoff, chapterOrder])

	const entries = useMemo(() => {
		const list = filteredCache[category] ?? []
		// 未核对过滤：只留候选与带冲突条目（冲突需要处理，不属于「已核对」噪音）
		const visible = unreviewedOnly
			? list.filter(
					(entry) =>
						entry.status === 'candidate' ||
						conflictEntryKeys.has(`${category}/${entry.id}`),
				)
			: list
		return visible as
			| Bible['characters']
			| Bible['relations']
			| Bible['locations']
			| Bible['timeline']
			| Bible['foreshadowing']
			| Bible['styles']
			| Bible['glossary']
	}, [filteredCache, category, unreviewedOnly, conflictEntryKeys])
	const selected = entries.find((entry) => entry.id === focused) ?? entries[0]
	const selectedCharacter =
		category === 'characters' && selected
			? (selected as BibleCharacter)
			: undefined

	const categoryCounts = useMemo(() => {
		const counts = {} as Record<CategoryKey, number>
		for (const [key] of categories)
			counts[key] = filteredCache[key]?.length ?? 0
		return counts
	}, [filteredCache])

	/* —— 索引分组：搜索（标题/副标题/别名）+ 截止已应用；
	 * 冲突在最上，主要角色居中，其余垫底。
	 * 关系分类特殊：索引列出的是「角色」（头像 + 名字 + N 条关系），
	 * 行 id 采用 `char:<characterId>` 约定，RelationList 据此定位分组；
	 * 未核对过滤开启时只留候选与带冲突条目。 —— */
	const indexGroups = useMemo<IndexGroups>(() => {
		const groups: IndexGroups = { conflicts: [], primary: [], other: [] }
		const query = searchQuery.trim().toLowerCase()

		if (category === 'relations' && bible) {
			const relations = filteredCache.relations as Bible['relations']
			const countByCharacter = new Map<string, number>()
			for (const relation of relations) {
				for (const endpoint of [relation.from, relation.to]) {
					countByCharacter.set(
						endpoint,
						(countByCharacter.get(endpoint) ?? 0) + 1,
					)
				}
			}
			for (const character of bible.characters) {
				const relationCount = countByCharacter.get(character.id) ?? 0
				if (relationCount === 0) continue
				const title = character.name
				const subtitle = t('{{count}} 条关系', { count: relationCount })
				const aliases = Array.isArray(character.aliases)
					? character.aliases.filter(
							(item): item is string => typeof item === 'string',
						)
					: []
				if (query) {
					const haystack = [title, subtitle, ...aliases]
						.join('\n')
						.toLowerCase()
					if (!haystack.includes(query)) continue
				}
				const hasConflict = conflictEntryKeys.has(`characters/${character.id}`)
				const row: IndexRow = {
					id: `char:${character.id}`,
					category,
					title,
					subtitle,
					entry: character,
					status: hasConflict
						? 'conflict'
						: character.status === 'candidate'
							? 'candidate'
							: 'confirmed',
					avatarEntryId: character.id,
				}
				if (unreviewedOnly && row.status === 'confirmed') continue
				if (hasConflict) groups.conflicts.push(row)
				else if (character.major === true) groups.primary.push(row)
				else groups.other.push(row)
			}
			return groups
		}

		for (const entry of filteredCache[category] ?? []) {
			const title = entryDisplayTitle(entry, category)
			const aliases =
				'aliases' in entry && Array.isArray(entry.aliases)
					? entry.aliases.filter(
							(item): item is string => typeof item === 'string',
						)
					: []
			const chapter = entryChapter(entry, category)
			const baseLabel = chapterText(chapter, chapterOrder)
			const inCurrentWork =
				!chapter || !chapterOrder?.size || chapterOrder.has(chapter)
			const subtitle = !chapter
				? undefined
				: inCurrentWork
					? baseLabel
					: `${t('前卷')} · ${baseLabel}`
			if (query) {
				const haystack = [title, subtitle ?? '', ...aliases]
					.join('\n')
					.toLowerCase()
				if (!haystack.includes(query)) continue
			}
			const hasConflict = conflictEntryKeys.has(`${category}/${entry.id}`)
			const row: IndexRow = {
				id: entry.id,
				category,
				title,
				subtitle,
				entry,
				status: hasConflict
					? 'conflict'
					: entry.status === 'candidate'
						? 'candidate'
						: 'confirmed',
			}
			if (unreviewedOnly && row.status === 'confirmed') continue
			if (hasConflict) groups.conflicts.push(row)
			else if (
				category === 'characters' &&
				'major' in entry &&
				entry.major === true
			)
				groups.primary.push(row)
			else groups.other.push(row)
		}
		return groups
	}, [
		bible,
		filteredCache,
		category,
		searchQuery,
		conflictEntryKeys,
		unreviewedOnly,
		chapterOrder,
	])

	// 懒解引素材：当前选中角色的造型表情 + 地点视图里的地点基准图
	useEffect(() => {
		if (!workId || !bible) return
		const wanted = new Set<string>()
		if (category === 'characters' && selectedCharacter) {
			const costumes = selectedCharacter.costumes ?? []
			const expressions = selectedCharacter.expressions ?? []
			if (costumes.length === 0) {
				// 无造型角色：表情挂在 base 基准造型下（与 CharacterDetail 无造型分支一致）
				for (const expression of expressions)
					wanted.add(`${selectedCharacter.id}/base/${expression.id}`)
			}
			for (const costume of costumes) {
				wanted.add(`${selectedCharacter.id}/${costume.id}/base`)
				for (const expression of expressions)
					wanted.add(`${selectedCharacter.id}/${costume.id}/${expression.id}`)
			}
		}
		if (category === 'locations')
			for (const location of bible.locations)
				for (const assetId of locationCandidateAssetIds(location))
					wanted.add(assetId)
		const missing = [...wanted].filter(
			(assetId) => !(assetId in resolvedAssets),
		)
		if (!missing.length) return
		let active = true
		void Promise.all(
			missing.map((assetId) =>
				window.novelive
					.call('production.resolveAsset', { workId, assetId })
					// null 是契约内「还没画」的合法结果，只有 rejected 才是错误
					.promise.then(
						(asset) => [assetId, asset?.cachePath ?? null] as const,
					),
			),
		).then(
			(results) => {
				if (!active) return
				setResolvedAssets((previous) => {
					const next = { ...previous }
					for (const [assetId, cachePath] of results) next[assetId] = cachePath
					return next
				})
			},
			(failure: unknown) => {
				// 素材解引失败必须上屏：静默吞掉会让创作者面对永不出现的图片而无从得知原因
				if (active) setError(bibleError(failure))
			},
		)
		return () => {
			active = false
		}
	}, [workId, bible, category, selectedCharacter, resolvedAssets])

	// Agent 面板位置同步：选中角色或当前分类。
	// outlet context 对象每次渲染都是新引用，必须依赖内部稳定的 setter，否则会死循环。
	const setAgentPosition = outlet?.setAgentPosition
	const selectedCharacterId =
		category === 'characters' ? selectedCharacter?.id : undefined
	useEffect(() => {
		if (!setAgentPosition) return
		if (selectedCharacterId) {
			setAgentPosition({ kind: 'bible', entryId: selectedCharacterId })
		} else {
			setAgentPosition({ kind: 'bible' })
		}
		return () => {
			setAgentPosition(undefined)
		}
	}, [setAgentPosition, selectedCharacterId])

	const openAgentPanel = useCallback(() => {
		outlet?.openAgent?.()
	}, [outlet])

	const handleAskAgent = useCallback(
		(entryId: string) => {
			outlet?.setAgentPosition?.({ kind: 'bible', entryId })
			openAgentPanel()
		},
		[outlet, openAgentPanel],
	)

	// 设定集重绘统一走共享流程（BI-6/ED-9）：卡片/灯箱的重绘入口是同一个
	// Dropdown 菜单（出一张直接替换 / 多出几张再挑 / 带要求重绘），基准图
	// 连带范围提示由菜单项按真实引用统计计算；取消与进度弹窗由
	// regenFlow.modals 提供，未挑选的候选留在待处理库。
	const regenMenuItems = useCallback(
		(assetId: string, label: string) =>
			regenFlow.menuItems({ assetId, label }, !workId),
		[workId, regenFlow],
	)

	/* —— 冲突键盘导航：conflictFocusKey 指向 conflicts 有序清单中的条目；
	 * 处置完成后焦点顺移到原位置的后继（列表缩短一格，索引就地收敛），
	 * 视图无需自己搬焦点。 —— */
	const [conflictFocusKey, setConflictFocusKey] = useState<string>()
	const conflictsRef = useRef(conflicts)
	conflictsRef.current = conflicts
	const conflictFocusKeyRef = useRef(conflictFocusKey)
	conflictFocusKeyRef.current = conflictFocusKey
	// 消失条目的原排序位置：顺移的后继从同一索引取（已收敛到下一项）
	const lastFocusIndexRef = useRef(0)
	const activateConflict = useCallback((item: ConflictItem | undefined) => {
		if (!item) {
			setConflictFocusKey(undefined)
			return
		}
		const index = conflictsRef.current.findIndex(
			(entry) => entry.key === item.key,
		)
		if (index >= 0) lastFocusIndexRef.current = index
		setConflictFocusKey(item.key)
		setCategory(item.category)
		setFocused(item.entryId)
	}, [])
	const focusConflict = useCallback(
		(key: string | undefined) => {
			if (!key) {
				setConflictFocusKey(undefined)
				return
			}
			activateConflict(conflictsRef.current.find((entry) => entry.key === key))
		},
		[activateConflict],
	)
	const stepConflict = useCallback(
		(direction: 1 | -1) => {
			const list = conflictsRef.current
			if (!list.length) return
			const index = list.findIndex(
				(entry) => entry.key === conflictFocusKeyRef.current,
			)
			const next =
				index === -1
					? list[direction === 1 ? 0 : list.length - 1]
					: list[(index + direction + list.length) % list.length]
			activateConflict(next)
		},
		[activateConflict],
	)
	const focusNextConflict = useCallback(() => stepConflict(1), [stepConflict])
	const focusPrevConflict = useCallback(() => stepConflict(-1), [stepConflict])
	const focusFirstConflict = useCallback(() => {
		activateConflict(conflictsRef.current[0])
	}, [activateConflict])
	// 聚焦条目被处置或消失时顺移：原地索引收敛到后继，
	// 落空（清单空了）时清除聚焦。
	useEffect(() => {
		if (!conflictFocusKey) return
		if (conflicts.some((item) => item.key === conflictFocusKey)) return
		const next =
			conflicts[Math.min(lastFocusIndexRef.current, conflicts.length - 1)]
		setConflictFocusKey(next?.key)
	}, [conflicts, conflictFocusKey])

	/* —— 冲突处置：乐观投影 + 逐条 pending + 6 秒撤销/补理由 —— */
	const markPending = useCallback((proposalId: string, on: boolean) => {
		setPendingIds((previous) => {
			const next = new Set(previous)
			if (on) next.add(proposalId)
			else next.delete(proposalId)
			return next
		})
	}, [])

	const adoptConflict = useCallback(
		(item: ConflictItem) => {
			if (!workId || !bible) return
			if (pendingIds.has(item.proposalId)) return
			flushDeferred(item.proposalId)
			const removed = baseProposals.find(
				(proposal) => proposal.id === item.proposalId,
			)
			setError(undefined)
			// 点击即隐藏：intents 注册表是提交态真相，必须在任何转换之外
			// 同步记录——useOptimistic 的回弹只会回滚转换期内的状态，放进
			// 转换的提交态会被一并抹掉（实证）。useOptimistic 仅在独立短
			// 转换里承担过渡帧的平滑投影，与注册表同向叠加、互不影响持久性。
			hideProposal(item.proposalId)
			markPending(item.proposalId, true)
			startTransition(() => {
				dispatchOptimistic(item.proposalId)
			})
			// IPC 在转换之外发起：pending/错误/隐藏生命周期由显式状态全权
			// 管理，不与乐观转换的回弹时序耦合。
			void window.novelive
				.call('proposal.resolve', {
					workId,
					proposalId: item.proposalId,
					decision: { kind: 'approve' },
				})
				.promise.then(
					(result) => {
						if (result.status === 'resolved') {
							toast(approvalNotice(result.proposal, bible), Check)
						} else {
							// stale/restricted：后端没有应用任何内容，但候选已被后端
							// 标记为非待定（resolve 已记录），同样按解决处理；
							// 按真实结果提示，不谎称「已接受」。
							toast(
								result.status === 'stale'
									? t('候选已过期，未修改已确认内容。')
									: result.reason,
								Check,
							)
						}
					},
					(failure: unknown) => {
						// 失败恢复：候选回到待定清单，错误上屏（不再锁整页）
						unhideProposal(item.proposalId)
						if (removed) reviveProposal(removed)
						setError(bibleError(failure))
					},
				)
				.finally(() => markPending(item.proposalId, false))
		},
		[
			workId,
			bible,
			pendingIds,
			baseProposals,
			flushDeferred,
			markPending,
			hideProposal,
			unhideProposal,
			reviveProposal,
			dispatchOptimistic,
			toast,
		],
	)

	const commitReject = useCallback(
		(item: ConflictItem, reason?: string) => {
			if (!workId) return
			void window.novelive
				.call('proposal.resolve', {
					workId,
					proposalId: item.proposalId,
					decision: { kind: 'reject', ...(reason ? { reason } : {}) },
				})
				.promise.then(
					() => {
						if (reason) toast(t('已拒绝候选，理由已保存。'), Check)
					},
					(failure: unknown) => {
						// 拒绝提交失败：候选从未被处置，恢复回待定清单，
						// 绝不因为一次网络/锁失败就悄悄丢掉一条待审冲突。
						unhideProposal(item.proposalId)
						const removed = baseProposals.find(
							(proposal) => proposal.id === item.proposalId,
						)
						if (removed) reviveProposal(removed)
						setError(bibleError(failure))
					},
				)
		},
		[workId, toast, unhideProposal, reviveProposal, baseProposals],
	)

	const keepOriginal = useCallback(
		(item: ConflictItem) => {
			if (!workId || !bible) return
			if (pendingIds.has(item.proposalId)) return
			if (deferredRejects.has(item.proposalId)) return
			setError(undefined)
			// 点击即隐藏（注册表同步生效）+ 6 秒延迟提交：撤销窗由视图按
			// undoableRejects 渲染撤销/补理由 toast；窗口内点「撤销」后端
			// 从未变更、冲突原地恢复，窗口结束才一次性提交拒绝。
			hideProposal(item.proposalId)
			startTransition(() => {
				dispatchOptimistic(item.proposalId)
			})
			const timer = setTimeout(() => {
				setDeferredRejects((previous) => {
					const deferred = previous.get(item.proposalId)
					if (!deferred) return previous
					const next = new Map(previous)
					next.delete(item.proposalId)
					// 结算在窗口状态剔除后提交，杜绝与撤销点击的竞态
					queueMicrotask(() => commitReject(item, deferred.reason))
					return next
				})
			}, 6000)
			setDeferredRejects((previous) => {
				const next = new Map(previous)
				next.set(item.proposalId, { item, timer })
				return next
			})
		},
		[
			workId,
			bible,
			pendingIds,
			deferredRejects,
			dispatchOptimistic,
			hideProposal,
			commitReject,
		],
	)

	const undoResolve = useCallback(
		(item: ConflictItem) => {
			if (!deferredRejectsRef.current.has(item.proposalId)) return
			flushDeferred(item.proposalId)
			// 撤销点击即隐藏的那一拍：拒绝从未提交，候选原地恢复
			unhideProposal(item.proposalId)
			const removed = baseProposals.find(
				(proposal) => proposal.id === item.proposalId,
			)
			if (removed) reviveProposal(removed)
		},
		[flushDeferred, unhideProposal, reviveProposal, baseProposals],
	)

	const addReason = useCallback(
		(item: ConflictItem, reason: string) => {
			const deferred = deferredRejectsRef.current.get(item.proposalId)
			if (!deferred) return
			const finalReason = reason
			// 补了理由就不再让创作者干等：立即提交而不是继续倒数
			flushDeferred(item.proposalId)
			commitReject(item, finalReason)
		},
		[flushDeferred, commitReject],
	)

	/** 当前处于 6 秒撤销窗内的冲突（视图据此渲染撤销/补理由 toast） */
	const undoableRejects = useMemo<ConflictItem[]>(() => {
		const items: ConflictItem[] = []
		for (const deferred of deferredRejects.values()) items.push(deferred.item)
		return items
	}, [deferredRejects])

	const resolvingState = useCallback(
		(item: ConflictItem): 'idle' | 'pending' | 'undoable' => {
			if (pendingIds.has(item.proposalId)) return 'pending'
			if (deferredRejects.has(item.proposalId)) return 'undoable'
			return 'idle'
		},
		[pendingIds, deferredRejects],
	)

	/* —— 批量确认：本类 / 全卷（含术语）无冲突候选原子提升 —— */
	const [confirmBatchPending, setConfirmBatchPending] = useState(false)
	const confirmBatch = useCallback(
		(scope: 'category' | 'all') => {
			if (!workId || !bible || confirmBatchPending) return
			setConfirmBatchPending(true)
			setError(undefined)
			void window.novelive
				.call('bible.confirmBatch', {
					workId,
					volumeId,
					expectedRevision: bible.revision,
					...(scope === 'category' ? { category } : {}),
				})
				.promise.then(
					(result) => {
						const skipped = result.skippedConflictIds.length
						toast(
							skipped
								? t('已确认 {{count}} 条；{{skipped}} 条有冲突未动。', {
										count: result.confirmedCount,
										skipped,
									})
								: t('已确认 {{count}} 条。', {
										count: result.confirmedCount,
									}),
							Check,
						)
					},
					(failure: unknown) => {
						setError(bibleError(failure))
					},
				)
				.finally(() => setConfirmBatchPending(false))
		},
		[workId, bible, volumeId, category, confirmBatchPending, toast],
	)

	// 灯箱数据派生：重绘中标记来自共享流程的运行目标（regenKeys 兼容
	// 卡片/灯箱的逐资产 spinner 接口，全部由同一个 running 派生）。
	const runningAssetId = regenFlow.running?.target.assetId
	const derivedRegenKeys: Record<string, boolean> = runningAssetId
		? { [runningAssetId]: true }
		: {}
	const previewRegen =
		preview && preview.kind !== 'styleRef' && preview.kind !== 'reference'
			? Boolean(derivedRegenKeys[preview.assetId])
			: false
	const previewVersion =
		preview && preview.kind !== 'styleRef' && preview.kind !== 'reference'
			? (assetVersions[preview.assetId] ?? 0)
			: 0
	const previewUrl = (() => {
		if (!preview) return undefined
		if (preview.kind === 'styleRef' || preview.kind === 'reference')
			return assetResourceUrl(preview.path)
		const cachePath = resolvedAssets[preview.assetId]
		return assetResourceUrl(cachePath, previewVersion)
	})()

	// 截止章重置（BI-7）：手动调过之后提供回到「跟随总章数」的出口
	function resetCutoff() {
		manualCutoff.current = false
		setChapterCutoff(totalChapters)
	}

	// 内联编辑（BI-5）：经 bible.patch 审计写入，乐观版本冲突上屏。
	// stale_revision 返回 'stale'：EditableText 据此把编辑框切到行内过期
	// 恢复态（草稿保留、「载入最新」入口），这里不再弹泛化错误——行内
	// 状态本身就是报告，创作者看得懂自己的草稿还在、可一键载入最新。
	async function patchEntry(
		entryId: string,
		changes: Record<string, string>,
	): Promise<EditableSaveResult> {
		if (!workId || !bible) return false
		try {
			await window.novelive.call('bible.patch', {
				workId,
				volumeId,
				category,
				entryId,
				expectedRevision: bible.revision,
				changes,
			}).promise
			toast(t('已保存修改。'), Check)
			return true
		} catch (failure) {
			if (commandError.check(failure) && failure.code === 'stale_revision')
				return 'stale'
			setError(bibleError(failure))
			return false
		}
	}

	// 在文件夹中打开（BI-5）：揭示条目对应的设定集 JSON
	// （角色/地点按条目一文件；其余类别揭示所属合集文件）。
	function openInFolder(entryId: string) {
		const projectRoot = currentWork?.project?.directory
		if (!projectRoot) return
		const file =
			category === 'characters'
				? `bible/characters/${entryId}.json`
				: category === 'locations'
					? `bible/locations/${entryId}.json`
					: category === 'glossary'
						? 'bible/glossary.json'
						: `bible/${category}.json`
		void window.novelive.host.revealPath?.({ root: projectRoot, path: file })
	}

	return {
		workId,
		bible,
		proposals,
		category,
		setCategory,
		error,
		loading: isLoading,
		revalidating: isValidating,
		reload,
		resetCutoff,
		patchEntry,
		openInFolder,
		focused,
		setFocused,
		preview,
		setPreview,
		chapterOrder,
		chapterCutoff,
		setChapterCutoff,
		manualCutoff,
		totalChapters,
		volumeOptions,
		eyebrow,
		entries,
		selected,
		selectedCharacter,
		resolvedAssets,
		assetVersions,
		regenKeys: derivedRegenKeys,
		handleAskAgent,
		regenMenuItems,
		regenModals: regenFlow.modals,
		regenActive: regenFlow.active,
		previewRegen,
		previewVersion,
		previewUrl,
		// 冲突计数跟随乐观投影：处置点击即减（与 conflicts 清单同一份真相），
		// 按条目计数与后端 conflictCount 口径一致；服务端追平后自然收敛。
		// 未核对数只读服务端统计（批量确认不经乐观投影）。
		conflictCount: new Set(
			conflicts.map((item) => `${item.category}/${item.entryId}`),
		).size,
		unreviewedCount: bible?.unreviewedCount ?? 0,
		categoryCounts,
		conflictCountFor,
		searchQuery,
		setSearchQuery,
		indexGroups,
		conflicts,
		conflictFocusKey,
		focusConflict,
		focusNextConflict,
		focusPrevConflict,
		focusFirstConflict,
		conflictsForEntry,
		pendingIds,
		resolvingState,
		adoptConflict,
		keepOriginal,
		undoableRejects,
		addReason,
		undoResolve,
		confirmBatch,
		confirmBatchPending,
		agentOpen: outlet?.agentOpen ?? false,
		unreviewedOnly,
		setUnreviewedOnly,
	}
}
