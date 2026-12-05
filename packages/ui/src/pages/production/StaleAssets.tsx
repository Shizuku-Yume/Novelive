import { type CommandOutput, commandError } from '@novelive/creator/contract'
import { parseScript } from '@novelive/format/script'
import { BookmarkCheck, ImageOff, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
	Button,
	ConfirmDialog,
	Drawer,
	EmptyState,
	ErrorNotice,
	RadioGroup,
	Spinner,
	useToast,
} from '../../components'
import { Dropdown } from '../../components/Dropdown'
import { useRegenerate } from '../../components/regenerate/useRegenerate'
import {
	type AssetLabelInfo,
	assetLabelInfoFromBible,
	formatAssetLabel,
} from '../../format/asset'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { useWorkProduction } from '../work/WorkProduction'
import styles from './Production.module.css'

const t = scoped('production')

/** 作品内被标记「过期」的素材（usage.list 契约，按 workId 过滤；后端不出具按章划分） */
export interface StaleAssetEntry {
	assetKey: string
	preview?: string | null
}

export function useStaleAssets(workId: string) {
	const [assets, setAssets] = useState<StaleAssetEntry[]>([])
	const [error, setError] = useState<HumanizedError>()
	const [reload, setReload] = useState(0)
	useEffect(() => {
		void reload
		let active = true
		const request = window.novelive.call('usage.list', {})
		void request.promise.then(
			(result) => {
				if (!active) return
				setError(undefined)
				setAssets(
					result.staleAssets
						.filter((asset) => asset.workId === workId)
						.map((asset) => ({ assetKey: asset.assetKey })),
				)
			},
			(cause: unknown) => {
				// usage.list 失败必须可见：错误状态下不等于「没有过期图片」。
				if (!active) return
				setError(humanizeError(cause))
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId, reload])
	const resolve = useCallback((assetKey: string) => {
		setAssets((previous) =>
			previous.filter((asset) => asset.assetKey !== assetKey),
		)
	}, [])
	const retry = useCallback(() => setReload((value) => value + 1), [])
	return { assets, error, resolve, retry }
}

type BibleOutput = CommandOutput<'bible.get'>

/** 资产键的展示信息：bible 里的角色／场景名字与描述；bible 读不到时逐段人性化 */
function useAssetLabelInfo(
	workId: string,
	volumeId: string | undefined,
	open: boolean,
): AssetLabelInfo | undefined {
	const [info, setInfo] = useState<AssetLabelInfo>()
	useEffect(() => {
		if (!open || !volumeId) return
		let active = true
		const request = window.novelive.call('bible.get', { workId, volumeId })
		void request.promise.then(
			(bible: BibleOutput) => {
				if (active) setInfo(assetLabelInfoFromBible(bible))
			},
			(error) => {
				// 卸载时取消请求是预期条件；其余错误沿浮空 promise 传播，
				// 由 shell 的 unhandledrejection 边界转成创作者可见的提示。
				if (commandError.check(error) && error.code === 'cancelled') return
				throw error
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId, volumeId, open])
	return info
}

/** 一个过期资产的使用面：引用它的场景总数、章总数、以及「去编辑器」要跳到的第一章 */
export interface AssetUsage {
	sceneCount: number
	chapterCount: number
	firstChapterId?: string
}

/**
 * 逐章解析已发布章的已编译剧本，统计资产键被哪些章的多少场景引用。
 * 单章读取失败时跳过该章，不影响其余章的统计。
 */
function useStaleAssetUsage(
	workId: string,
	assets: StaleAssetEntry[],
	open: boolean,
): {
	usage: Map<string, AssetUsage>
	unreadableChapters: number
	unreadableDetail?: string
} {
	const { snapshot: workSnapshot } = useWorkProduction()
	const [usage, setUsage] = useState<Map<string, AssetUsage>>(new Map())
	const [unreadableChapters, setUnreadableChapters] = useState(0)
	const [unreadableDetail, setUnreadableDetail] = useState<string>()
	const signature = workSnapshot.chapters
		.filter((chapter) => chapter.status === 'published')
		.map((chapter) => chapter.chapterId)
		.join(',')
	useEffect(() => {
		if (!open || !assets.length) {
			setUsage(new Map())
			setUnreadableChapters(0)
			setUnreadableDetail(undefined)
			return
		}
		let active = true
		const keys = new Set(assets.map((asset) => asset.assetKey))
		async function scan() {
			const found = new Map<
				string,
				{ scenes: number; chapters: number; firstChapterId?: string }
			>()
			let unreadable = 0
			let detail: string | undefined
			for (const chapterId of signature ? signature.split(',') : []) {
				let script: string
				try {
					;({ script } = await window.novelive.call(
						'production.playerChapter',
						{ workId, chapterId },
					).promise)
				} catch (error) {
					// 单章读取失败不阻断其余章的统计，但失败必须让创作者看到：
					// 数量与原因都展示在抽屉的错误提示里。
					unreadable += 1
					detail ??= humanizeError(error).detail ?? humanizeError(error).message
					continue
				}
				if (!active) return
				const perScene = new Map<string, number>()
				for (const scene of parseScript(script).scenes) {
					const seen = new Set<string>()
					for (const line of scene.lines) {
						if (line.type !== 'action') continue
						const asset = line.args.asset
						if (
							typeof asset !== 'string' ||
							!keys.has(asset) ||
							seen.has(asset)
						)
							continue
						seen.add(asset)
						perScene.set(asset, (perScene.get(asset) ?? 0) + 1)
					}
				}
				for (const [key, count] of perScene) {
					const entry = found.get(key) ?? {
						scenes: 0,
						chapters: 0,
						firstChapterId: chapterId,
					}
					entry.scenes += count
					entry.chapters += 1
					found.set(key, entry)
				}
			}
			if (!active) return
			const next = new Map<string, AssetUsage>()
			for (const key of keys) {
				const entry = found.get(key)
				next.set(key, {
					sceneCount: entry?.scenes ?? 0,
					chapterCount: entry?.chapters ?? 0,
					...(entry?.firstChapterId
						? { firstChapterId: entry.firstChapterId }
						: {}),
				})
			}
			setUsage(next)
			setUnreadableChapters(unreadable)
			setUnreadableDetail(detail)
		}
		void scan()
		return () => {
			active = false
		}
	}, [workId, open, assets, signature])
	return { usage, unreadableChapters, unreadableDetail }
}

function StaleAssetCard({
	workId,
	assetKey,
	labelInfo,
	usage,
	onResolved,
}: {
	workId: string
	assetKey: string
	labelInfo?: AssetLabelInfo
	usage?: AssetUsage
	onResolved(assetKey: string): void
}) {
	const { snapshot } = useWorkProduction()
	const toast = useToast()
	const [preview, setPreview] = useState<string | null>(null)
	const [thumbFailed, setThumbFailed] = useState(false)
	const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle')
	const [error, setError] = useState<HumanizedError | undefined>()
	const cancelled = useRef(false)
	useEffect(() => {
		cancelled.current = false
		return () => {
			cancelled.current = true
		}
	}, [])
	useEffect(() => {
		setThumbFailed(false)
		let active = true
		const request = window.novelive.call('production.resolveAsset', {
			workId,
			assetId: assetKey,
		})
		void request.promise.then(
			(asset) => {
				if (!active) return
				if (asset) setPreview(window.novelive.resourceUrl(asset.cachePath))
				else setThumbFailed(true)
			},
			(error) => {
				// 取消不算失败；其余错误按缩略图不可用处理，
				// 界面上显示为裂图占位（data-failed）。
				if (commandError.check(error) && error.code === 'cancelled') return
				if (active) setThumbFailed(true)
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId, assetKey])

	const label = formatAssetLabel(assetKey, labelInfo)

	// 重画统一走共享流程（ED-9）：取消与进度弹窗由 flow.modals 提供；
	// 候选不挑选会留在编辑器的待处理库，不再出现走不通的候选死分支。
	const flow = useRegenerate({
		workId,
		onApplied: async () => {
			setState('done')
			setPreview(null)
			onResolved(assetKey)
			toast(t('「{{asset}}」重画完成', { asset: label }), RotateCcw)
		},
		onError: (failure) => {
			setState('failed')
			setError(humanizeError(failure))
		},
	})

	// 保留（BI-4）：创作者确认这张图在上游更新后仍然可用，
	// 状态回到已画；连带范围在确认对话框里选。
	const [keepOpen, setKeepOpen] = useState(false)
	const [keepScope, setKeepScope] = useState<'asset' | 'cascade'>('asset')
	const [keeping, setKeeping] = useState(false)
	async function keep() {
		setKeeping(true)
		try {
			await window.novelive.call('production.keepStaleAsset', {
				workId,
				assetId: assetKey,
				scope: keepScope,
			}).promise
			if (cancelled.current) return
			setKeepOpen(false)
			setState('done')
			onResolved(assetKey)
			toast(t('已保留「{{asset}}」', { asset: label }), BookmarkCheck)
		} catch (failure) {
			if (cancelled.current) return
			setKeepOpen(false)
			setState('failed')
			setError(humanizeError(failure))
		} finally {
			if (!cancelled.current) setKeeping(false)
		}
	}

	const cascadeChapter =
		usage && usage.chapterCount === 1 && usage.firstChapterId
			? snapshot.chapters.findIndex(
					(chapter) => chapter.chapterId === usage.firstChapterId,
				) + 1
			: 0
	const cascade =
		usage && usage.chapterCount > 0 && usage.sceneCount > 0
			? usage.chapterCount === 1 && cascadeChapter > 0
				? t('重画后第 {{chapter}} 章的 {{scenes}} 个场景会一起换新图', {
						chapter: cascadeChapter,
						scenes: usage.sceneCount,
					})
				: t('重画后 {{chapters}} 章的 {{scenes}} 个场景会一起换新图', {
						chapters: usage.chapterCount,
						scenes: usage.sceneCount,
					})
			: ''

	return (
		<div className={`glass-panel ${styles.staleCard}`}>
			<div className={styles.staleRow}>
				<div className={styles.staleThumb} data-failed={thumbFailed}>
					{preview && state !== 'done' ? (
						<img
							className={styles.staleImage}
							src={preview}
							alt=""
							decoding="async"
							onError={() => setThumbFailed(true)}
						/>
					) : null}
				</div>
				<div className={styles.staleMeta}>
					<div className={styles.staleName}>{label}</div>
					<div className={styles.staleKind}>{t('上游设定或参考图已更新')}</div>
					{usage && usage.sceneCount > 0 ? (
						<div className={styles.staleUsage}>
							{t('用于 {{scenes}} 个场景', { scenes: usage.sceneCount })}
						</div>
					) : null}
					{flow.running ? (
						<div className={styles.staleProgress}>
							<Spinner size={13} />
							<span>{t('重绘中…')}</span>
						</div>
					) : null}
				</div>
			</div>
			{error ? (
				<ErrorNotice className={styles.staleNotice} error={error} />
			) : null}
			<div className={styles.staleActions}>
				{state === 'done' ? (
					<span className={styles.recordStatus} data-tone="done">
						{t('已重画')}
					</span>
				) : (
					<>
						<Dropdown
							label={t('重画')}
							className={styles.staleRedrawBtn}
							trigger={
								<>
									<RotateCcw size={13} strokeWidth={1.8} aria-hidden="true" />
									{flow.running ? t('重绘中…') : t('重画')}
								</>
							}
							items={flow.menuItems({
								assetId: assetKey,
								label,
								...(cascade ? { cascade } : {}),
							})}
						/>
						<Button
							variant="ghost"
							size="sm"
							icon={BookmarkCheck}
							onClick={() => setKeepOpen(true)}
						>
							{t('保留')}
						</Button>
						{cascade ? (
							<span className={styles.staleCascade}>{cascade}</span>
						) : null}
					</>
				)}
			</div>
			<ConfirmDialog
				open={keepOpen}
				title={t('保留这张图片？')}
				message={
					<div>
						<p>
							{t(
								'保留后它不再标为过期，会继续用在新章节里；之后仍可以随时重画。',
							)}
						</p>
						<RadioGroup
							value={keepScope}
							onChange={setKeepScope}
							options={[
								{ value: 'asset', label: t('只保留这张图') },
								{
									value: 'cascade',
									label: t('连带保留它的差分/表情与只描绘它们的 CG'),
								},
							]}
						/>
					</div>
				}
				confirmLabel={t('保留')}
				busy={keeping}
				onConfirm={() => void keep()}
				onCancel={() => setKeepOpen(false)}
			/>
			{flow.modals}
		</div>
	)
}

/** 过期图片抽屉：列出这部作品被标为过期的真实素材，可逐张重画（editor.regenerateImage） */
export function StaleAssetsDrawer({
	workId,
	assets,
	open,
	onClose,
	error,
	onRetry,
	onResolved,
}: {
	workId: string
	assets: StaleAssetEntry[]
	open: boolean
	onClose(): void
	error?: HumanizedError
	onRetry(): void
	onResolved(assetKey: string): void
}) {
	const { snapshot, project } = useWorkProduction()
	const volumeId = project?.volumeId ?? snapshot.exportTarget?.volumeId
	const labelInfo = useAssetLabelInfo(workId, volumeId, open)
	const { usage, unreadableChapters, unreadableDetail } = useStaleAssetUsage(
		workId,
		assets,
		open,
	)
	return (
		<Drawer open={open} title={t('过期图片')} onClose={onClose} width={420}>
			{unreadableChapters > 0 && (
				<ErrorNotice
					message={t('有 {{count}} 章的剧本无法读取，使用范围统计不完整。', {
						count: unreadableChapters,
					})}
					detail={unreadableDetail}
				/>
			)}
			{error ? (
				<ErrorNotice
					error={{
						...error,
						message: t('无法读取素材状态，过期图片列表不可用。'),
					}}
					onRetry={onRetry}
					retryLabel={t('重新读取')}
				/>
			) : !assets.length ? (
				<EmptyState
					icon={ImageOff}
					title={t('暂无过期图片')}
					text={t('上游设定或参考图更新后，受影响的图片会出现在这里。')}
				/>
			) : (
				<div className={styles.staleList}>
					{assets.map((asset) => (
						<StaleAssetCard
							key={asset.assetKey}
							workId={workId}
							assetKey={asset.assetKey}
							labelInfo={labelInfo}
							usage={usage.get(asset.assetKey)}
							onResolved={onResolved}
						/>
					))}
				</div>
			)}
		</Drawer>
	)
}
