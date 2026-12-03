import {
	type CommandInput,
	type CommandOutput,
	commandError,
	type Proposal,
} from '@novelive/creator/contract'
import { Check } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useOutletContext } from 'react-router-dom'
import { useToast } from '../../components'
import type { DropdownItem } from '../../components/Dropdown'
import { useRegenerate } from '../../components/regenerate/useRegenerate'
import { formatVolumeLabel } from '../../format/chapter'
import type { HumanizedError } from '../../format/errors'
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
	isWithinChapter,
	locationCandidateAssetIds,
	parseChapterNumber,
} from './bibleHelpers'
import type { CategoryKey } from './categories'

const t = scoped('bible')

interface AgentOutlet {
	setAgentPosition?(position: CommandInput<'chat.send'>['position']): void
	openAgent?(): void
	library?: LibraryStore
}

/** useBibleProjection 返回的视图模型：视图组件只依赖这个命名契约。 */
export interface BibleProjectionData {
	workId: string | undefined
	bible: Bible | undefined
	proposals: Proposal[]
	category: CategoryKey
	setCategory: (category: CategoryKey) => void
	error: HumanizedError | undefined
	busy: boolean
	candidatesOpen: boolean
	setCandidatesOpen: (open: boolean) => void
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
	resolve: (proposalId: string, reason?: string) => Promise<void>
	countFor: (key: CategoryKey) => number
	previewRegen: boolean
	previewVersion: number
	previewUrl: string | undefined
	resetCutoff: () => void
	patchEntry: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<boolean>
	openInFolder: (entryId: string) => void
}

/**
 * 设定集页的数据与副作用 hook：状态、加载、卷/章节派生、
 * 素材解引与重绘、Agent 位置同步、候选处置全部集中在这里；
 * 视图组件只接收必要的渲染数据与回调。
 */
export function useBibleProjection({
	workId,
	volumeId,
}: {
	workId: string | undefined
	volumeId: string
}) {
	const toast = useToast()
	const outlet = useOutletContext<AgentOutlet | undefined>()
	const [bible, setBible] = useState<Bible>()
	const [proposals, setProposals] = useState<Proposal[]>([])
	const [category, setCategory] = useState<CategoryKey>('characters')
	const [error, setError] = useState<HumanizedError>()
	const [busy, setBusy] = useState(false)
	const [candidatesOpen, setCandidatesOpen] = useState(false)
	const [focused, setFocused] = useState('')
	const [preview, setPreview] = useState<PreviewTarget | null>(null)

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

	useEffect(() => {
		if (!workId) return
		let active = true
		let loading = false
		let dirty = false
		setError(undefined)
		// 重新读取可重入：准备中综合会连续提交条目文件，bible.changed /
		// production.snapshot 事件密集时合并成一次进行中的读取加一次收尾。
		async function load() {
			if (loading) {
				dirty = true
				return
			}
			loading = true
			try {
				const next = await window.novelive.call('bible.get', {
					workId: workId as string,
					volumeId,
				}).promise
				const candidates = await Promise.all(
					next.proposalIds.map(
						(proposalId) =>
							window.novelive.call('proposal.get', {
								workId: workId as string,
								proposalId,
							}).promise,
					),
				)
				if (active) {
					setBible(next)
					setProposals(candidates)
					setError(undefined)
				}
			} catch (failure) {
				if (active) setError(bibleError(failure))
			} finally {
				loading = false
				if (dirty && active) {
					dirty = false
					void load()
				}
			}
		}
		void load()
		const off = window.novelive.on('creator.ready', () => void load())
		// 实时失效（BI-1/BI-2）：设定写入（候选处置、综合补丁、直接编辑、
		// 保留过期图片）与准备状态迁移都会触发重新读取，不再需要手动刷新。
		const offEvent = window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
			const event = envelope.event
			if (event.type === 'bible.changed') {
				void load()
				return
			}
			if (event.type === 'production.snapshot') {
				// 只看准备状态迁移：running 出现/消失时条目与准备横幅都会变。
				const preparation = event.payload.preparation
				const running = preparation?.status === 'running'
				if (preparationRunning.current !== running) {
					preparationRunning.current = running
					void load()
				}
			}
		})
		return () => {
			active = false
			off()
			offEvent()
		}
	}, [workId, volumeId])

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
	const currentWork = works?.find((work) => work.workId === workId)
	const maxEntryChapter = (() => {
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
	})()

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
	const volumeOptions = (() => {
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
	})()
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

	const entries = bible ? bible[category] : []
	const selected = entries.find((entry) => entry.id === focused) ?? entries[0]
	const selectedCharacter =
		category === 'characters' && selected
			? (selected as BibleCharacter)
			: undefined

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

	async function resolve(proposalId: string, reason?: string) {
		if (!workId || busy) return
		setBusy(true)
		setError(undefined)
		try {
			// 处置前重验（BI-3）：actionability 在载入时计算，综合落批或
			// 另一个处置都会让它过期；点击时先刷新一次，过期原因直接上屏，
			// 而不是等后端在处置中途失败。
			if (reason === undefined) {
				const fresh = await window.novelive.call('bible.get', {
					workId,
					volumeId,
				}).promise
				const action = fresh.proposalActions[proposalId]
				if (action && !action.canApprove) {
					setBible(fresh)
					// 重验带回来的不只是 actionability：候选清单本身可能也变了
					// （综合落批加了新候选、另一个窗口处置了别的卡），一起刷新，
					// 否则抽屉里还挂着已不存在的卡或缺了新卡。
					setProposals(
						await Promise.all(
							fresh.proposalIds.map(
								(id) =>
									window.novelive.call('proposal.get', {
										workId,
										proposalId: id,
									}).promise,
							),
						),
					)
					toast(
						action.reason ??
							t('这条候选已过期或暂不能应用，因此无法接受；仍可拒绝。'),
						Check,
					)
					return
				}
			}
			const result = await window.novelive.call('proposal.resolve', {
				workId,
				proposalId,
				decision:
					reason === undefined
						? { kind: 'approve' }
						: { kind: 'reject', reason },
			}).promise
			const noticeText =
				result.status === 'stale'
					? t('候选已过期，未修改已确认内容。')
					: result.status === 'restricted'
						? result.reason
						: reason === undefined
							? bible
								? approvalNotice(result.proposal, bible)
								: t('已接受候选。')
							: t('已拒绝候选，理由已保存。')
			const next = await window.novelive.call('bible.get', { workId, volumeId })
				.promise
			const candidates = await Promise.all(
				next.proposalIds.map(
					(proposalId) =>
						window.novelive.call('proposal.get', { workId, proposalId })
							.promise,
				),
			)
			setBible(next)
			setProposals(candidates)
			toast(noticeText, Check)
		} catch (failure) {
			setError(bibleError(failure))
		} finally {
			setBusy(false)
		}
	}

	const countFor = (key: CategoryKey): number => {
		if (!bible) return 0
		if (key === 'characters')
			return bible.characters.filter((entry) =>
				isWithinChapter(entry.firstSeenChapter, chapterCutoff, chapterOrder),
			).length
		if (key === 'relations')
			return bible.relations.filter((entry) =>
				isWithinChapter(entry.revealedChapter, chapterCutoff, chapterOrder),
			).length
		if (key === 'locations')
			return bible.locations.filter((entry) =>
				isWithinChapter(entry.firstSeenChapter, chapterCutoff, chapterOrder),
			).length
		if (key === 'timeline')
			return bible.timeline.filter((entry) =>
				isWithinChapter(entry.chapterId, chapterCutoff, chapterOrder),
			).length
		if (key === 'foreshadowing')
			return bible.foreshadowing.filter((entry) =>
				isWithinChapter(entry.plantedChapter, chapterCutoff, chapterOrder),
			).length
		return bible[key].length
	}

	// 灯箱数据派生：重绘中标记来自共享流程的运行目标（regenKeys 兼容
	// 卡片/灯箱的逐资产 spinner 接口，全部由同一个 running 派生）。
	const runningAssetId = regenFlow.running?.target.assetId
	const derivedRegenKeys: Record<string, boolean> = runningAssetId
		? { [runningAssetId]: true }
		: {}
	const previewRegen =
		preview && preview.kind !== 'styleRef'
			? Boolean(derivedRegenKeys[preview.assetId])
			: false
	const previewVersion =
		preview && preview.kind !== 'styleRef'
			? (assetVersions[preview.assetId] ?? 0)
			: 0
	const previewUrl = (() => {
		if (!preview) return undefined
		if (preview.kind === 'styleRef') return assetResourceUrl(preview.path)
		const cachePath = resolvedAssets[preview.assetId]
		return assetResourceUrl(cachePath, previewVersion)
	})()

	// 截止章重置（BI-7）：手动调过之后提供回到「跟随总章数」的出口
	function resetCutoff() {
		manualCutoff.current = false
		setChapterCutoff(totalChapters)
	}

	// 内联编辑（BI-5）：经 bible.patch 审计写入，乐观版本冲突上屏。
	// stale_revision 时编辑框保持打开、草稿保留（EditableText 只有成功
	// 才关框），并给出明确的过期提示——否则创作者面对一个泛化错误，
	// 不知道自己的草稿还在、重试前需要先刷新。
	async function patchEntry(
		entryId: string,
		changes: Record<string, string>,
	): Promise<boolean> {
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
				toast(
					t('设定集已在别处更新，你的修改还在编辑框里；刷新后重新应用。'),
					Check,
				)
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
		busy,
		resetCutoff,
		patchEntry,
		openInFolder,
		candidatesOpen,
		setCandidatesOpen,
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
		resolve,
		countFor,
		previewRegen,
		previewVersion,
		previewUrl,
	}
}
