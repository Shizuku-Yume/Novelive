import type { StyleDto, StyleReferenceDto } from '@novelive/creator/contract'
import { ChevronDown, ImagePlus, Trash2 } from 'lucide-react'
import {
	type ChangeEvent,
	type DragEvent,
	useEffect,
	useRef,
	useState,
} from 'react'
import {
	Button,
	Chip,
	CompactSelect,
	Field,
	SectionLabel,
	useToast,
} from '../../../components'
import { humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import { base64Encode } from '../../../panels/agent/session'
import { useStyleImage } from '../api'
import { assetTypeOrder, groupReferencesByAssetType } from './grouping'
import styles from './StyleDetailPage.module.css'
import { TagEditorPopover } from './TagEditorPopover'
import popoverStyles from './TagEditorPopover.module.css'

const t = scoped('styles')

const acceptTypes = '.png,.jpg,.jpeg,.webp'
const acceptExtensions = ['png', 'jpg', 'jpeg', 'webp']

function extensionOf(name: string): string {
	const dot = name.lastIndexOf('.')
	return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

const assetTypeLabel = (value: StyleReferenceDto['assetType']) =>
	value === 'sprite' ? t('立绘') : value === 'scene' ? t('场景') : t('CG')

/** 标签 Chip 上的一行摘要：「女 · 少女」；缺的段不落位，全缺时写「未标」。
   teen 按性别分译「少年/少女」（spec 示例即「女 · 少女」），无性别时用中性「青少年」。 */
function tagSummary(reference: StyleReferenceDto): string {
	const parts: string[] = []
	const gender = reference.tags?.gender
	if (gender) parts.push(gender === 'male' ? t('男') : t('女'))
	const age = reference.tags?.age
	if (age)
		parts.push(
			age === 'teen'
				? gender === 'male'
					? t('少年')
					: gender === 'female'
						? t('少女')
						: t('青少年')
				: {
						child: t('幼年'),
						teen: t('青少年'),
						adult: t('成年'),
						elder: t('老年'),
					}[age],
		)
	return parts.length ? parts.join(' · ') : t('未标')
}

/**
 * 单张参考图：图片 + 标签 Chip（点开弹层改分类/标签/彩色）+ 悬停删除。
 * 修改走 styleLibrary.updateReference（落库置 classificationEdited，
 * 重跑 classify 不覆盖）；选择即生效，不需要保存按钮。
 */
function ReferenceCard({
	styleId,
	reference,
	onDelete,
}: {
	styleId: string
	reference: StyleReferenceDto
	onDelete: (reference: StyleReferenceDto) => void
}) {
	const url = useStyleImage(styleId, reference.file)
	const toast = useToast()
	const inFlight = useRef(0)

	/* tags 整组替换：契约按 tags 对象整体落库；连续改两个字段时第二次合并
	   读本地编辑态——在途请求未落定前不让旧重读覆盖本地修改，失败时回滚。 */
	const [tags, setTags] = useState(reference.tags)
	const latestRefTags = useRef(reference.tags)
	latestRefTags.current = reference.tags
	useEffect(() => {
		if (inFlight.current === 0) setTags(reference.tags)
	}, [reference.tags])

	const update = (patch: {
		assetType?: StyleReferenceDto['assetType']
		color?: 'color' | 'mono'
		tags?: {
			gender?: 'male' | 'female'
			age?: 'child' | 'teen' | 'adult' | 'elder'
		}
	}) => {
		inFlight.current += 1
		void window.novelive
			.call('styleLibrary.updateReference', {
				styleId,
				referenceId: reference.id,
				...patch,
			})
			.promise.then(
				() => {
					inFlight.current = Math.max(0, inFlight.current - 1)
				},
				(failure: unknown) => {
					inFlight.current = Math.max(0, inFlight.current - 1)
					if (inFlight.current === 0) setTags(latestRefTags.current)
					const error = humanizeError(failure)
					toast(error.message)
				},
			)
	}

	const updateTags = (next: { gender?: string; age?: string }) => {
		const merged: {
			gender?: 'male' | 'female'
			age?: 'child' | 'teen' | 'adult' | 'elder'
		} = {}
		const gender = next.gender === undefined ? tags?.gender : next.gender
		const age = next.age === undefined ? tags?.age : next.age
		if (gender === 'male' || gender === 'female') merged.gender = gender
		if (age === 'child' || age === 'teen' || age === 'adult' || age === 'elder')
			merged.age = age
		setTags(Object.keys(merged).length ? merged : undefined)
		update({ tags: merged })
	}

	return (
		<li className={styles.refCard} data-testid={`style-ref-${reference.id}`}>
			<span className={styles.refImageShell}>
				{url ? (
					<img className={styles.refImage} src={url} alt="" decoding="async" />
				) : null}
				<span className={styles.refActions}>
					<button
						type="button"
						className={styles.refActionButton}
						aria-label={t('删除参考图')}
						title={t('删除参考图')}
						onClick={() => onDelete(reference)}
					>
						<Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
					</button>
				</span>
			</span>
			<span className={styles.refTags}>
				<TagEditorPopover
					label={t('修改分类与标签')}
					className={styles.refTagButton}
					trigger={
						<Chip className={styles.refTagChip}>
							<span data-testid={`style-ref-tag-${reference.id}`}>
								{tagSummary({ ...reference, tags })}
							</span>
							<ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
						</Chip>
					}
				>
					{() => (
						<span className={popoverStyles.form}>
							<Field label={t('素材类型')}>
								<CompactSelect
									value={reference.assetType}
									options={assetTypeOrder.map((value) => ({
										value,
										label: assetTypeLabel(value),
									}))}
									onChange={(value) => update({ assetType: value })}
									aria-label={t('素材类型')}
								/>
							</Field>
							<Field label={t('性别')}>
								<CompactSelect
									value={tags?.gender ?? ''}
									options={[
										{ value: '', label: t('未标') },
										{ value: 'male', label: t('男') },
										{ value: 'female', label: t('女') },
									]}
									onChange={(value) => updateTags({ gender: value })}
									aria-label={t('性别')}
								/>
							</Field>
							<Field label={t('年龄段')}>
								<CompactSelect
									value={tags?.age ?? ''}
									options={[
										{ value: '', label: t('未标') },
										{ value: 'child', label: t('幼年') },
										{ value: 'teen', label: t('青少年') },
										{ value: 'adult', label: t('成年') },
										{ value: 'elder', label: t('老年') },
									]}
									onChange={(value) => updateTags({ age: value })}
									aria-label={t('年龄段')}
								/>
							</Field>
							<Field label={t('色彩')}>
								<CompactSelect
									value={reference.color}
									options={[
										{ value: 'color', label: t('彩色') },
										{ value: 'mono', label: t('黑白') },
									]}
									onChange={(value) => update({ color: value })}
									aria-label={t('色彩')}
								/>
							</Field>
						</span>
					)}
				</TagEditorPopover>
				{reference.color === 'mono' ? <Chip>{t('黑白')}</Chip> : null}
			</span>
		</li>
	)
}

/**
 * 参考图区：按 立绘/场景/CG 分组（SectionLabel），行尾「添加参考图」。
 * 只列原图——样本是生成产物，在样本区确认；上传走 file input / 拖放，
 * 字节经 file.arrayBuffer() 读成 base64 调 uploadReference，
 * 后端回落未在跑的步到 pending，之后由创作者「继续分析」补跑。
 */
export function ReferencesSection({
	style,
	running,
	onDeleteReference,
}: {
	style: StyleDto
	running: boolean
	onDeleteReference: (reference: StyleReferenceDto) => void
}) {
	const toast = useToast()
	const picker = useRef<HTMLInputElement>(null)
	const [uploading, setUploading] = useState(false)
	const [dragging, setDragging] = useState(false)
	const dragDepth = useRef(0)

	const originals = style.references.filter(
		(reference) => reference.origin === 'original',
	)
	const groups = groupReferencesByAssetType(originals)

	const upload = async (files: File[]) => {
		if (uploading) return
		const images = files.filter((file) =>
			acceptExtensions.includes(extensionOf(file.name)),
		)
		if (images.length === 0) {
			if (files.length > 0) toast(t('参考图只支持 PNG、JPG、WebP。'))
			return
		}
		if (images.length < files.length) {
			toast(t('部分文件格式不支持，已跳过；参考图只支持 PNG、JPG、WebP。'))
		}
		setUploading(true)
		try {
			for (const file of images) {
				const bytes = new Uint8Array(await file.arrayBuffer())
				await window.novelive.call('styleLibrary.uploadReference', {
					styleId: style.id,
					fileName: file.name,
					bytesBase64: base64Encode(bytes),
				}).promise
			}
			toast(
				running
					? t('已上传参考图。')
					: t('已上传参考图，点「继续分析」后会把新图纳入分析。'),
			)
		} catch (failure) {
			toast(humanizeError(failure).message)
		} finally {
			setUploading(false)
		}
	}

	const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
		void upload([...(event.target.files ?? [])])
		event.target.value = ''
	}

	const onDrop = (event: DragEvent) => {
		event.preventDefault()
		dragDepth.current = 0
		setDragging(false)
		if (uploading) return
		void upload([...event.dataTransfer.files])
	}

	return (
		<section className={styles.section}>
			<SectionLabel>{t('参考图')}</SectionLabel>
			<div className={styles.refGroups}>
				{assetTypeOrder.map((assetType) => {
					const list = groups.get(assetType) ?? []
					if (list.length === 0) return null
					return (
						<div key={assetType} className={styles.section}>
							<SectionLabel>{assetTypeLabel(assetType)}</SectionLabel>
							<ul className={styles.refGrid}>
								{list.map((reference) => (
									<ReferenceCard
										key={reference.id}
										styleId={style.id}
										reference={reference}
										onDelete={onDeleteReference}
									/>
								))}
							</ul>
						</div>
					)
				})}
				<div className={styles.uploadRow}>
					<input
						ref={picker}
						type="file"
						accept={acceptTypes}
						multiple
						hidden
						onChange={onPickFiles}
					/>
					<Button
						variant="secondary"
						icon={ImagePlus}
						loading={uploading}
						disabled={uploading}
						className={styles.uploadButton}
						data-dragging={dragging || undefined}
						onClick={() => picker.current?.click()}
						onDragEnter={(event) => {
							event.preventDefault()
							if (uploading) return
							dragDepth.current += 1
							setDragging(true)
						}}
						onDragOver={(event) => {
							event.preventDefault()
							if (!uploading) event.dataTransfer.dropEffect = 'copy'
						}}
						onDragLeave={() => {
							dragDepth.current = Math.max(0, dragDepth.current - 1)
							if (dragDepth.current === 0) setDragging(false)
						}}
						onDrop={onDrop}
					>
						{uploading
							? t('正在上传…')
							: dragging
								? t('松开上传')
								: t('添加参考图')}
					</Button>
				</div>
			</div>
		</section>
	)
}
