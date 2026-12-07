import type { StyleDto } from '@novelive/creator/contract'
import {
	CircleAlert,
	Ellipsis,
	ImagePlus,
	Palette,
	Plus,
	X,
} from 'lucide-react'
import {
	type ChangeEvent,
	type DragEvent,
	useEffect,
	useRef,
	useState,
} from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
	Banner,
	Button,
	ConfirmDialog,
	Dropdown,
	EmptyState,
	Field,
	Modal,
	Page,
	Skeleton,
	Textarea,
	TextInput,
	useToast,
} from '../../components'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { base64Encode } from '../../panels/agent/session'
import {
	type StyleProgressMap,
	useStyleImage,
	useStyleProgress,
	useStyles,
} from './api'
import { RenameStyleModal } from './RenameStyleModal'
import { StyleStatusChip } from './StyleStatusChip'
import styles from './StylesPage.module.css'

const t = scoped('styles')

const acceptTypes = '.png,.jpg,.jpeg,.webp'
const acceptExtensions = ['png', 'jpg', 'jpeg', 'webp']

function extensionOf(name: string): string {
	const dot = name.lastIndexOf('.')
	return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

/** 列表缩略图优先取原图（彩图在前），没有原图时退到样本/试画以外的任意参考。 */
function collageFiles(style: StyleDto): string[] {
	const colorFirst = (a: (typeof style.references)[number]) =>
		a.color === 'mono' ? 1 : 0
	const originals = style.references
		.filter((reference) => reference.origin === 'original')
		.sort((a, b) => colorFirst(a) - colorFirst(b))
		.map((reference) => reference.file)
	const samples = style.references
		.filter(
			(reference) =>
				reference.origin === 'sample' && reference.sampleStatus !== 'discarded',
		)
		.map((reference) => reference.file)
	return [...originals, ...samples].slice(0, 4)
}

/** 拼贴单格：独立组件，每格各自经 useStyleImage 读 blob URL。 */
function CollageCell({ styleId, file }: { styleId: string; file: string }) {
	const url = useStyleImage(styleId, file)
	return (
		<span className={styles.collageCell}>
			{url ? <img src={url} alt="" /> : null}
		</span>
	)
}

function referenceCount(style: StyleDto): number {
	return style.references.filter(
		(reference) =>
			reference.origin === 'original' || reference.sampleStatus !== 'discarded',
	).length
}

function isStyleRunning(
	style: StyleDto,
	liveProgress: StyleProgressMap,
): boolean {
	if (Object.values(style.steps).some((step) => step.state === 'running'))
		return true
	return Object.values(liveProgress).some((step) => step?.state === 'running')
}

function StyleRow({
	style,
	onRename,
	onDelete,
}: {
	style: StyleDto
	onRename: (style: StyleDto) => void
	onDelete: (style: StyleDto) => void
}) {
	const files = collageFiles(style)
	const liveProgress = useStyleProgress(style.id)
	const running = isStyleRunning(style, liveProgress)
	const neverStarted =
		Object.values(style.steps).every((step) => step.state === 'pending') &&
		!style.generatedDescription &&
		style.trials.length === 0
	return (
		<li className={styles.row} data-testid={`style-row-${style.id}`}>
			<Link
				to={`/styles/${style.id}`}
				className={`glass-panel ${styles.rowLink}`}
			>
				<span
					className={styles.collage}
					data-count={files.length}
					aria-hidden="true"
				>
					{files.length === 0 ? (
						<span className={`${styles.collageCell} ${styles.collageEmpty}`}>
							<Palette size={22} strokeWidth={1.6} />
						</span>
					) : (
						files.map((file) => (
							<CollageCell key={file} styleId={style.id} file={file} />
						))
					)}
				</span>
				<span className={styles.rowBody}>
					<span className={styles.rowHead}>
						<strong className={styles.rowName} data-testid="style-row-name">
							{style.name}
						</strong>
						<StyleStatusChip
							status={style.status}
							running={running}
							neverStarted={neverStarted}
						/>
					</span>
					<span className={styles.rowMeta}>
						<span>
							{style.referenceMode === 'samples'
								? t('用生成样本')
								: t('用原图')}
						</span>
						<span>
							{t('{{count}} 张参考图', { count: referenceCount(style) })}
						</span>
					</span>
				</span>
			</Link>
			<span className={styles.rowMenu}>
				<Dropdown
					label={t('更多操作')}
					className={styles.menuButton}
					trigger={<Ellipsis aria-hidden="true" size={15} strokeWidth={1.8} />}
					items={[
						{
							label: t('重命名…'),
							onSelect: () => onRename(style),
						},
						{
							label: t('删除…'),
							danger: true,
							onSelect: () => onDelete(style),
						},
					]}
				/>
			</span>
		</li>
	)
}

/** 冷启动骨架：按真实行版面占位（72px 拼贴 + 名称 + 元信息行），延迟 150ms。 */
function StyleRowSkeletons() {
	return (
		<ul className={styles.list} role="status" aria-label={t('正在读取画风库')}>
			{[0, 1, 2].map((row) => (
				<li key={row}>
					<div className={`glass-panel ${styles.rowLink}`}>
						<Skeleton
							width={72}
							height={72}
							radius="var(--radius-md)"
							delay={150}
						/>
						<span className={styles.rowBody}>
							<Skeleton
								width={`${40 + ((row * 23) % 30)}%`}
								height={16}
								delay={150}
							/>
							<Skeleton width="52%" height={12} delay={150} />
						</span>
					</div>
				</li>
			))}
		</ul>
	)
}

type PendingFile = {
	id: string
	file: File
	url: string
}

/** 创建向导的分步进度：跨重试保留，已完成的步骤不重跑。 */
type CreateProgress = {
	created: StyleDto | undefined
	uploaded: Map<string, string>
}

type CreateStep = 'create' | 'upload' | 'start'

function CreateStyleDialog({
	open,
	onClose,
}: {
	open: boolean
	onClose: () => void
}) {
	const navigate = useNavigate()
	const [name, setName] = useState('')
	const [description, setDescription] = useState('')
	const [files, setFiles] = useState<PendingFile[]>([])
	const [dragging, setDragging] = useState(false)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<{ message: string; hint?: string }>()
	const picker = useRef<HTMLInputElement>(null)
	const dragDepth = useRef(0)
	const progressRef = useRef<CreateProgress>({
		created: undefined,
		uploaded: new Map(),
	})
	// 关闭/卸载时释放缩略图 object URL；files 清空同样回收。
	const filesRef = useRef<PendingFile[]>([])
	filesRef.current = files
	useEffect(
		() => () => {
			for (const entry of filesRef.current) URL.revokeObjectURL(entry.url)
		},
		[],
	)

	const addFiles = (incoming: File[]) => {
		if (busy) return
		const images = incoming.filter((file) =>
			acceptExtensions.includes(extensionOf(file.name)),
		)
		if (incoming.length > 0 && images.length === 0) {
			setError({ message: t('参考图只支持 PNG、JPG、WebP。') })
			return
		}
		if (images.length < incoming.length) {
			setError({
				message: t('部分文件格式不支持，已跳过；参考图只支持 PNG、JPG、WebP。'),
			})
		} else {
			setError(undefined)
		}
		setFiles((current) => [
			...current,
			...images.map((file) => ({
				id: crypto.randomUUID(),
				file,
				url: URL.createObjectURL(file),
			})),
		])
	}

	const removeFile = (id: string) => {
		setFiles((current) => {
			const target = current.find((entry) => entry.id === id)
			if (target) URL.revokeObjectURL(target.url)
			return current.filter((entry) => entry.id !== id)
		})
	}

	const reset = () => {
		for (const entry of filesRef.current) URL.revokeObjectURL(entry.url)
		setFiles([])
		setName('')
		setDescription('')
		setError(undefined)
		setDragging(false)
		dragDepth.current = 0
		progressRef.current = { created: undefined, uploaded: new Map() }
	}

	const close = () => {
		if (busy) return
		// 若中途失败后用户放弃创建，清理半成品画风目录，避免列表留下空壳条目。
		const orphan = progressRef.current.created
		if (orphan) {
			void window.novelive
				.call('styleLibrary.deleteStyle', { styleId: orphan.id })
				.promise.catch(() => {})
		}
		reset()
		onClose()
	}

	const submit = async () => {
		const trimmed = name.trim()
		if (!trimmed) {
			setError({ message: t('先给画风起个名字。') })
			return
		}
		if (files.length === 0) {
			setError({ message: t('先上传至少一张参考图。') })
			return
		}
		setBusy(true)
		setError(undefined)
		const progress = progressRef.current
		let step: CreateStep = 'create'
		try {
			const trimmedDescription = description.trim()
			if (!progress.created) {
				progress.created = await window.novelive.call('styleLibrary.create', {
					name: trimmed,
					...(trimmedDescription
						? { userDescription: trimmedDescription }
						: {}),
				}).promise
			} else {
				// 重试时同步用户在失败后修改过的名称和描述。
				if (progress.created.name !== trimmed) {
					progress.created = await window.novelive.call('styleLibrary.rename', {
						styleId: progress.created.id,
						name: trimmed,
					}).promise
				}
				if (progress.created.userDescription !== trimmedDescription) {
					progress.created = await window.novelive.call(
						'styleLibrary.updateDescription',
						{
							styleId: progress.created.id,
							userDescription: trimmedDescription,
						},
					).promise
				}
			}
			const styleId = progress.created.id
			step = 'upload'
			// 若用户在重试前移除了已上传过的图，先从后端删除。
			const keepLocalIds = new Set(files.map((entry) => entry.id))
			for (const [localId, refId] of [...progress.uploaded.entries()]) {
				if (keepLocalIds.has(localId)) continue
				await window.novelive.call('styleLibrary.deleteReference', {
					styleId,
					referenceId: refId,
				}).promise
				progress.uploaded.delete(localId)
			}
			for (const entry of files) {
				if (progress.uploaded.has(entry.id)) continue
				const bytes = new Uint8Array(await entry.file.arrayBuffer())
				const updated = await window.novelive.call(
					'styleLibrary.uploadReference',
					{
						styleId,
						fileName: entry.file.name,
						bytesBase64: base64Encode(bytes),
					},
				).promise
				const added = updated.references.at(-1)
				if (added) progress.uploaded.set(entry.id, added.id)
			}
			step = 'start'
			await window.novelive.call('styleLibrary.startAnalysis', {
				styleId,
			}).promise
			reset()
			onClose()
			navigate(`/styles/${styleId}`)
		} catch (failure) {
			const humanized = humanizeError(failure)
			const prefix =
				step === 'upload'
					? t('上传参考图失败。')
					: step === 'start'
						? t('启动分析失败。')
						: t('创建画风失败。')
			setError({
				message: `${prefix}${humanized.message}`,
				hint: humanized.hint,
			})
		} finally {
			setBusy(false)
		}
	}

	const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
		addFiles([...(event.target.files ?? [])])
		event.target.value = ''
	}

	const onDrop = (event: DragEvent) => {
		event.preventDefault()
		dragDepth.current = 0
		setDragging(false)
		if (busy) return
		addFiles([...event.dataTransfer.files])
	}

	return (
		<Modal
			open={open}
			title={t('新建画风')}
			onClose={close}
			width={560}
			closeDisabled={busy}
			footer={
				<>
					<span className={styles.footerCost}>
						{t('开始分析会调用视觉和图片模型。')}
					</span>
					<Button variant="ghost" disabled={busy} onClick={close}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={!name.trim() || files.length === 0}
						onClick={() => void submit()}
						data-testid="style-create-submit"
					>
						{t('开始分析')}
					</Button>
				</>
			}
		>
			<div className={styles.createForm} data-testid="style-create-dialog">
				<Field label={t('名称')} htmlFor="style-create-name">
					<TextInput
						id="style-create-name"
						data-testid="style-name-input"
						value={name}
						onChange={setName}
						disabled={busy}
						placeholder={t('比如「柚子社」「新海诚动画」')}
					/>
				</Field>
				<div>
					<button
						type="button"
						className={`${styles.drop}${dragging ? ` ${styles.dropActive}` : ''}`}
						disabled={busy}
						aria-label={t('选择或拖入参考图')}
						onClick={() => picker.current?.click()}
						onDragEnter={(event) => {
							event.preventDefault()
							if (busy) return
							dragDepth.current += 1
							setDragging(true)
						}}
						onDragOver={(event) => {
							event.preventDefault()
							if (!busy) event.dataTransfer.dropEffect = 'copy'
						}}
						onDragLeave={() => {
							dragDepth.current = Math.max(0, dragDepth.current - 1)
							if (dragDepth.current === 0) setDragging(false)
						}}
						onDrop={onDrop}
					>
						<ImagePlus aria-hidden="true" size={24} strokeWidth={1.6} />
						<strong>{t('上传参考图')}</strong>
						<span>{t('拖入或点击选择，PNG / JPG / WebP')}</span>
					</button>
					<input
						ref={picker}
						hidden
						type="file"
						multiple
						accept={acceptTypes}
						data-testid="style-file-input"
						onChange={onPickFiles}
					/>
				</div>
				{files.length > 0 && (
					<ul className={styles.thumbs} aria-label={t('已选的参考图')}>
						{files.map((entry) => (
							<li key={entry.id} className={styles.thumb}>
								<img src={entry.url} alt={entry.file.name} />
								<button
									type="button"
									className={styles.thumbRemove}
									aria-label={t('移除 {{name}}', { name: entry.file.name })}
									title={t('移除 {{name}}', { name: entry.file.name })}
									disabled={busy}
									onClick={() => removeFile(entry.id)}
								>
									<X size={10} strokeWidth={1.8} />
								</button>
							</li>
						))}
					</ul>
				)}
				<Field label={t('画风描述（可选）')} htmlFor="style-create-description">
					<Textarea
						id="style-create-description"
						data-testid="style-description-input"
						value={description}
						onChange={setDescription}
						disabled={busy}
						rows={3}
						placeholder={t('线条、上色、整体感觉，想补充的都写在这里')}
					/>
				</Field>
				{error ? (
					<Banner kind="error" className={styles.createError}>
						{error.message}
						{error.hint ? ` ${error.hint}` : ''}
					</Banner>
				) : null}
			</div>
		</Modal>
	)
}

export function StylesPage() {
	const { styles: styleList, reload } = useStyles()
	const toast = useToast()
	const [createOpen, setCreateOpen] = useState(false)
	const [renaming, setRenaming] = useState<StyleDto>()
	const [removal, setRemoval] = useState<StyleDto>()
	const [removeBusy, setRemoveBusy] = useState(false)

	const confirmRemoval = async () => {
		if (!removal) return
		setRemoveBusy(true)
		try {
			// trash 缺省 false：画风目录是应用自有数据，硬删除（契约 §1）。
			await window.novelive.call('styleLibrary.deleteStyle', {
				styleId: removal.id,
			}).promise
			setRemoval(undefined)
			reload()
		} catch (failure) {
			const error = humanizeError(failure)
			toast(
				`${error.message}${error.hint ? ` ${error.hint}` : ''}`,
				CircleAlert,
			)
		} finally {
			setRemoveBusy(false)
		}
	}

	return (
		<Page
			title={t('画风库')}
			width="list"
			actions={
				styleList !== undefined && styleList.length === 0 ? undefined : (
					<Button
						variant="primary"
						icon={Plus}
						onClick={() => setCreateOpen(true)}
						data-testid="style-create-open"
					>
						{t('新建画风')}
					</Button>
				)
			}
		>
			{styleList === undefined ? (
				<StyleRowSkeletons />
			) : styleList.length === 0 ? (
				<div data-testid="style-empty">
					<EmptyState
						icon={Palette}
						title={t('还没有画风')}
						text={t(
							'上传几张参考图，分析出画风描述和样本，制作作品时就能照着画。',
						)}
						actions={
							<Button
								variant="primary"
								icon={Plus}
								onClick={() => setCreateOpen(true)}
							>
								{t('新建画风')}
							</Button>
						}
					/>
				</div>
			) : (
				<ul className={styles.list}>
					{styleList.map((style) => (
						<StyleRow
							key={style.id}
							style={style}
							onRename={setRenaming}
							onDelete={setRemoval}
						/>
					))}
				</ul>
			)}
			<CreateStyleDialog
				open={createOpen}
				onClose={() => setCreateOpen(false)}
			/>
			<RenameStyleModal
				style={renaming}
				onClose={() => setRenaming(undefined)}
				onRenamed={reload}
			/>
			<ConfirmDialog
				open={removal !== undefined}
				title={t('删除「{{name}}」？', { name: removal?.name ?? '' })}
				message={t('参考图、样本和试画会一起彻底删除，无法恢复。')}
				confirmLabel={t('彻底删除')}
				danger
				busy={removeBusy}
				onConfirm={() => void confirmRemoval()}
				onCancel={() => {
					if (removeBusy) return
					setRemoval(undefined)
				}}
			/>
		</Page>
	)
}
