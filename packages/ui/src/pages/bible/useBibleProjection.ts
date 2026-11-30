import type {
	CommandInput,
	CommandOutput,
	Proposal,
} from '@novelive/creator/contract'
import { Check, Image as ImageIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useOutletContext } from 'react-router-dom'
import { useToast } from '../../components'
import { formatVolumeLabel } from '../../format/chapter'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../format/errors'
import { scoped } from '../../i18n'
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
import {
	approvalNotice,
	bibleError,
	type CategoryKey,
} from './candidateHelpers'

const t = scoped('bible')

interface AgentOutlet {
	setAgentPosition?(position: CommandInput<'chat.send'>['position']): void
	openAgent?(): void
}

/** useBibleProjection 返回的视图模型：视图组件只依赖这个命名契约。 */
export interface BibleProjectionData {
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
	handleRegen: (assetId: string, label: string) => Promise<void>
	resolve: (proposalId: string, reason?: string) => Promise<void>
	countFor: (key: CategoryKey) => number
	previewRegen: boolean
	previewVersion: number
	previewUrl: string | undefined
	setBrokenPreviewUrls: (
		updater: (
			previous: Readonly<Record<string, true>>,
		) => Readonly<Record<string, true>>,
	) => void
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
	// 素材解引与重绘
	const [resolvedAssets, setResolvedAssets] = useState<ResolvedAssetMap>({})
	const [assetVersions, setAssetVersions] = useState<Record<string, number>>({})
	const [regenKeys, setRegenKeys] = useState<Record<string, boolean>>({})

	useEffect(() => {
		if (!workId) return
		let active = true
		setError(undefined)
		async function load() {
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
				}
			} catch (failure) {
				if (active) setError(bibleError(failure))
			}
		}
		void load()
		const off = window.novelive.on('creator.ready', () => void load())
		return () => {
			active = false
			off()
		}
	}, [workId, volumeId])

	// 卷切换：书库作品里同系列的各卷
	useEffect(() => {
		if (!workId) return
		let active = true
		window.novelive
			.call('library.list', {})
			.promise.then((result) => {
				if (active) setWorks(result.works)
			})
			.catch(() => {})
		return () => {
			active = false
		}
	}, [workId])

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
			.catch(() => {})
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
					.promise.then(
						(asset) => [assetId, asset?.cachePath ?? null] as const,
						() => [assetId, null] as const,
					),
			),
		).then((results) => {
			if (!active) return
			setResolvedAssets((previous) => {
				const next = { ...previous }
				for (const [assetId, cachePath] of results) next[assetId] = cachePath
				return next
			})
		})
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
		if (outlet?.openAgent) {
			outlet.openAgent()
			return
		}
		// 退路：找到侧边栏带 Ctrl/⌘+J 快捷键提示的 Agent 按钮（aria-pressed 反映开关态）
		const agentButton = [
			...document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
		].find((button) => button.querySelector('kbd'))
		if (agentButton) {
			if (agentButton.getAttribute('aria-pressed') !== 'true')
				agentButton.click()
			return
		}
		// 最后手段：派发 Ctrl+J，由 AppShell 的全局快捷键切换面板
		window.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'j',
				ctrlKey: true,
				bubbles: true,
			}),
		)
	}, [outlet])

	const handleAskAgent = useCallback(
		(entryId: string) => {
			outlet?.setAgentPosition?.({ kind: 'bible', entryId })
			openAgentPanel()
		},
		[outlet, openAgentPanel],
	)

	const handleRegen = useCallback(
		async (assetId: string, label: string) => {
			if (!workId || regenKeys[assetId]) return
			setRegenKeys((previous) => ({ ...previous, [assetId]: true }))
			try {
				const { revision } = await window.novelive.call(
					'editor.imageRevision',
					{ workId, assetId },
				).promise
				const result = await window.novelive.call('editor.regenerateImage', {
					workId,
					assetId,
					expectedRevision: revision,
					count: 1,
				}).promise
				if (result.status === 'applied') {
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
					toast(t('已重新生成「{{label}}」', { label }), ImageIcon)
				} else {
					toast(
						t('「{{label}}」已生成候选，请在编辑器里挑选', { label }),
						ImageIcon,
					)
				}
			} catch (failure) {
				toast(formatErrorText(humanizeError(failure)), ImageIcon)
			} finally {
				setRegenKeys((previous) => {
					const next = { ...previous }
					delete next[assetId]
					return next
				})
			}
		},
		[workId, regenKeys, toast],
	)

	async function resolve(proposalId: string, reason?: string) {
		if (!workId || busy) return
		setBusy(true)
		setError(undefined)
		try {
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

	// 灯箱数据派生
	const previewRegen =
		preview && preview.kind !== 'styleRef'
			? Boolean(regenKeys[preview.assetId])
			: false
	const previewVersion =
		preview && preview.kind !== 'styleRef'
			? (assetVersions[preview.assetId] ?? 0)
			: 0
	const [brokenPreviewUrls, setBrokenPreviewUrls] = useState<
		Readonly<Record<string, true>>
	>({})
	const rawPreviewUrl = (() => {
		if (!preview) return undefined
		if (preview.kind === 'styleRef') return assetResourceUrl(preview.path)
		const cachePath = resolvedAssets[preview.assetId]
		return assetResourceUrl(cachePath, previewVersion)
	})()
	const previewUrl =
		rawPreviewUrl && !brokenPreviewUrls[rawPreviewUrl]
			? rawPreviewUrl
			: undefined

	return {
		bible,
		proposals,
		category,
		setCategory,
		error,
		busy,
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
		regenKeys,
		handleAskAgent,
		handleRegen,
		resolve,
		countFor,
		previewRegen,
		previewVersion,
		previewUrl,
		setBrokenPreviewUrls,
	}
}
