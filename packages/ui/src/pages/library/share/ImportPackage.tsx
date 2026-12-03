import type {
	DesktopShareApi,
	ShareProgress,
	ShareResponse,
} from '@novelive/creator/contract'
import {
	CircleCheck,
	NotebookPen,
	Package,
	TriangleAlert,
	Upload,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button } from '../../../components/Button'
import { ProgressBar } from '../../../components/Card'
import { Banner } from '../../../components/Extended'
import { ErrorNotice, LoadingState } from '../../../components/Feedback'
import { Modal } from '../../../components/Modal'
import { useToast } from '../../../components/Toast'
import { type HumanizedError, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import styles from '../LibraryPage.module.css'

const t = scoped('library')

type Inspection = Extract<ShareResponse, { ok: true }>['result']
type InspectedWork = Extract<
	Inspection,
	{ operation: 'inspectImport' }
>['works'][number]

function formatBytes(bytes: number) {
	if (bytes >= 1024 * 1024 * 1024)
		return t('{{size}} GB', { size: (bytes / 1024 / 1024 / 1024).toFixed(1) })
	if (bytes >= 1024 * 1024)
		return t('{{size}} MB', { size: (bytes / 1024 / 1024).toFixed(1) })
	return t('{{size}} KB', { size: Math.max(1, Math.round(bytes / 1024)) })
}

function describeVersion(entry: InspectedWork) {
	switch (entry.relation) {
		case 'new':
			return t('v{{version}} · 新作品', { version: entry.work.version })
		case 'update':
			return t('v{{installed}} → v{{version}} · 可更新', {
				installed: entry.installedVersion,
				version: entry.work.version,
			})
		case 'current':
			return t('v{{version}} · 已导入', { version: entry.work.version })
		case 'older':
			return t('v{{version}} · 已安装较新的 v{{installed}}，不会替换', {
				version: entry.work.version,
				installed: entry.installedVersion,
			})
	}
}

export function ImportPackage({
	api,
	pickPackage,
	pickProjectFolder,
	onImported,
	inspectRef,
	hideTrigger,
}: {
	api: DesktopShareApi
	pickPackage(): Promise<string | undefined>
	pickProjectFolder(): Promise<string | null>
	/** 一次导入成功落地后调用：kind 区分去向——asProject 的作品进 我的工程
	    标签页，其余的进 导入的作品。 */
	onImported(kind: 'package' | 'asProject'): void
	/** 父级（空书库的次级按钮）经此 ref 共用这个导入流程。 */
	inspectRef?: { current: (() => void) | null }
	/** 空书库时由空状态里的按钮触发，这里只留弹窗宿主。 */
	hideTrigger?: boolean
}) {
	const toast = useToast()
	const [open, setOpen] = useState(false)
	const [review, setReview] = useState<{
		packagePath: string
		works: InspectedWork[]
	}>()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<HumanizedError>()
	const [imported, setImported] = useState<number>()
	const [projectImported, setProjectImported] = useState<string[]>()
	// SHR-2：导入是长操作（复制 + 解压数百 MB）——真实进度 + 可取消。
	const [progress, setProgress] = useState<ShareProgress>()
	// 取消点击的反馈：预取消（操作还排在队列里，宿主回报 found:false）
	// 也必须让创作者看见——点过取消的行不再显示成一切照常。
	const [cancelPending, setCancelPending] = useState(false)
	const operationId = useRef<string | undefined>(undefined)
	const navigate = useNavigate()
	const busyRef = useRef(false)
	useEffect(() => {
		if (!api.onProgress) return
		return api.onProgress((next) => {
			if (next.operationId === operationId.current) setProgress(next)
		})
	}, [api])
	const works = review?.works ?? []
	const updates = works.flatMap((entry) =>
		entry.relation === 'update'
			? [
					{
						workId: entry.work.workId,
						installedVersion: entry.installedVersion,
						incomingVersion: entry.work.version,
					},
				]
			: [],
	)
	const canImport =
		updates.length > 0 || works.some((entry) => entry.relation === 'new')
	const canImportAsProject =
		imported !== undefined || (review !== undefined && !canImport)

	async function inspect() {
		try {
			const packagePath = await pickPackage()
			if (packagePath) await inspectPath(packagePath)
		} catch (failure) {
			setOpen(true)
			setError({
				...humanizeError(failure),
				message: t('无法检查作品包，请重新选择。'),
			})
		}
	}

	const inspectPath = useRef(async (packagePath: string) => {
		busyRef.current = true
		setBusy(true)
		setOpen(true)
		setError(undefined)
		setReview(undefined)
		setImported(undefined)
		setProjectImported(undefined)
		setCancelPending(false)
		let response: ShareResponse | undefined
		try {
			response = await api.call({
				operation: 'inspectImport',
				packagePath,
			})
		} catch (failure) {
			setError(humanizeError(failure))
		} finally {
			busyRef.current = false
			setBusy(false)
		}
		if (!response) return
		if (response.ok && response.result.operation === 'inspectImport')
			setReview({ packagePath, works: response.result.works })
		else if (!response.ok) setError(humanizeError(response.error))
	}).current
	const inspectLatest = useRef(inspect)
	inspectLatest.current = inspect
	useEffect(() => {
		if (!inspectRef) return
		inspectRef.current = () => void inspectLatest.current()
		return () => {
			inspectRef.current = null
		}
	}, [inspectRef])
	useEffect(() => {
		const installed = window.novelive?.host.installed
		if (!installed || open || busy) return
		async function take() {
			if (busyRef.current) return
			busyRef.current = true
			try {
				const path = await installed?.takeOpenFile()
				if (path) await inspectPath(path)
			} catch (failure) {
				// 双击作品包触发的导入和手动导入走同一个弹窗错误展示。
				setOpen(true)
				setError(humanizeError(failure))
			} finally {
				busyRef.current = false
			}
		}
		const off = window.novelive.on('package.open', () => void take())
		void take()
		return off
	}, [busy, inspectPath, open])

	async function importPackage(asProject: boolean) {
		if (!review) return
		setBusy(true)
		setError(undefined)
		operationId.current = crypto.randomUUID()
		setProgress(undefined)
		try {
			const { packagePath } = review
			if (asProject) {
				const destination = await pickProjectFolder()
				if (!destination) return
				const response = await api.call({
					operation: 'importAsProject',
					packagePath,
					destination,
					operationId: operationId.current,
				})
				if (!response.ok) {
					if (response.error.code !== 'cancelled')
						setError(humanizeError(response.error))
					return
				}
				setProjectImported(response.result.workIds)
				toast(t('工程副本已创建'), NotebookPen)
			} else {
				const response = await api.call({
					operation: 'import',
					packagePath,
					approvedUpdates: updates,
					operationId: operationId.current,
				})
				if (!response.ok) {
					if (response.error.code !== 'cancelled')
						setError(humanizeError(response.error))
					return
				}
				setImported(response.result.works.length)
				toast(t('作品包导入完成'), CircleCheck)
			}
			onImported(asProject ? 'asProject' : 'package')
		} catch (failure) {
			setError(humanizeError(failure))
		} finally {
			operationId.current = undefined
			setProgress(undefined)
			setCancelPending(false)
			setBusy(false)
		}
	}

	function cancelImport() {
		const id = operationId.current
		if (!id) return
		// 取消经宿主落地是确定的：在途操作立即中止，还排在队列里的
		// 操作被记成预取消、轮到它时直接以 cancelled 收尾（found:false）。
		// 两种结局都不再有执行机会，UI 如实显示取消已生效。
		setCancelPending(true)
		void api.call({ operation: 'cancel', operationId: id })
	}

	const fileName = review?.packagePath.split(/[\\/]/).pop()
	return (
		<>
			{hideTrigger ? null : (
				<Button icon={Upload} disabled={busy} onClick={() => void inspect()}>
					{t('导入作品包')}
				</Button>
			)}
			<Modal
				open={open}
				title={t('导入作品包')}
				width={560}
				closeDisabled={busy}
				onClose={() => {
					if (!busy) setOpen(false)
				}}
				footer={
					review &&
					!projectImported &&
					(imported === undefined && canImport ? (
						<Button
							variant="primary"
							disabled={busy}
							onClick={() => void importPackage(false)}
						>
							{updates.length ? t('确认导入与更新') : t('导入')}
						</Button>
					) : (
						canImportAsProject && (
							<Button
								variant="primary"
								disabled={busy}
								onClick={() => void importPackage(true)}
							>
								{t('导入为工程')}
							</Button>
						)
					))
				}
			>
				<div className={styles.packageContent}>
					{busy ? (
						review ? (
							<div role="status">
								{cancelPending ? (
									<p>{t('已取消。')}</p>
								) : progress?.stage === 'copying' ? (
									<p>
										{t('正在复制作品包… {{done}} / {{total}}', {
											done: formatBytes(progress.bytesDone ?? 0),
											total: formatBytes(progress.bytesTotal ?? 0),
										})}
									</p>
								) : progress?.entriesTotal ? (
									<p>
										{t('正在导入… {{done}} / {{total}} 个文件', {
											done: progress.entriesDone,
											total: progress.entriesTotal,
										})}
									</p>
								) : (
									<p>{t('正在导入…')}</p>
								)}
								<ProgressBar
									value={
										cancelPending
											? undefined
											: progress?.stage === 'copying' && progress.bytesTotal
												? (progress.bytesDone ?? 0) / progress.bytesTotal
												: progress?.entriesTotal
													? progress.entriesDone / progress.entriesTotal
													: undefined
									}
									active
									label={t('导入进度')}
								/>
								<Button
									variant="ghost"
									disabled={cancelPending}
									onClick={cancelImport}
								>
									{cancelPending ? t('已取消。') : t('取消导入')}
								</Button>
							</div>
						) : (
							<LoadingState text={t('正在检查作品包…')} />
						)
					) : projectImported ? (
						<div role="status" className={styles.packageDone}>
							<p>{t('已导入为新工程，可以在我的工程中编辑。')}</p>
							{projectImported.length === 1 ? (
								<Button
									variant="primary"
									onClick={() => {
										setOpen(false)
										navigate(`/work/${projectImported[0]}`)
									}}
								>
									{t('打开工程')}
								</Button>
							) : (
								// 多部作品没有唯一的工程页可去：直接带创作者落到
								// 我的工程标签页，新建的几部工程都在那里。
								<Button
									variant="primary"
									onClick={() => {
										setOpen(false)
										navigate('/?tab=projects')
									}}
								>
									{t('查看我的工程')}
								</Button>
							)}
						</div>
					) : imported !== undefined ? (
						<p role="status" className={styles.packageDone}>
							{t('已导入或更新 {{count}} 部作品。', { count: imported })}
						</p>
					) : (
						review && (
							<>
								<div className={styles.packageHead}>
									<span className={`glass-panel ${styles.packageIcon}`}>
										<Package size={21} strokeWidth={1.8} aria-hidden="true" />
									</span>
									<div>
										<div className={styles.packageName}>{fileName}</div>
										<div className={styles.packageMeta}>
											{t('{{count}} 部作品', { count: works.length })}
										</div>
									</div>
								</div>
								{updates.length > 0 ? (
									<>
										<Banner kind="warning" icon={TriangleAlert}>
											{t('书库里已有同作品旧版本，导入后会被新版本替换。')}
										</Banner>
										<p className={styles.packageNote}>
											{t(
												'存档和已读记录会自动迁移到新版本；对不上的旧存档会保留，在存档界面单独成组。',
											)}
										</p>
									</>
								) : canImport ? (
									<Banner>{t('检查完成：是新作品，可以直接导入。')}</Banner>
								) : (
									// SHR-3：包里没有可导入内容时导入按钮整个消失是死胡同——
									// 说明为什么，并指出仍然可行的路（导入为工程）。
									<Banner>
										{works.some((entry) => entry.relation === 'current')
											? t(
													'包里的作品都已导入过且版本相同，没有需要导入的内容；如需修改，可以导入为工程。',
												)
											: t(
													'包里的作品版本都早于书库已安装的版本，没有需要导入的内容；如需修改，可以导入为工程。',
												)}
									</Banner>
								)}
								{canImport &&
									works.some(
										(entry) =>
											entry.relation === 'current' ||
											entry.relation === 'older',
									) && (
										// SHR-3：混合关系（一部新 + 一部已导入）——说清哪些会被
										// 导入、哪些保持不动，不让创作者以为整包覆盖。
										<p className={styles.packageNote}>
											{t(
												'只会导入标记为新作品或可更新的作品；已导入或版本较旧的作品保持不动。',
											)}
										</p>
									)}
								<ul className={styles.packageWorks}>
									{works.map((entry) => (
										<li key={entry.work.workId} className={styles.packageWork}>
											<strong className={styles.packageWorkTitle}>
												{t('《{{title}}》', { title: entry.title })}
											</strong>
											<span
												className={styles.packageWorkVersion}
												data-relation={entry.relation}
											>
												{describeVersion(entry)}
											</span>
										</li>
									))}
								</ul>
							</>
						)
					)}
					{review && canImportAsProject && !projectImported && (
						<p className={styles.packageNote}>
							{t('导入为工程会创建可编辑的副本，再次导出时会作为一部新作品。')}
						</p>
					)}
					{error !== undefined && <ErrorNotice error={error} />}
				</div>
			</Modal>
		</>
	)
}
