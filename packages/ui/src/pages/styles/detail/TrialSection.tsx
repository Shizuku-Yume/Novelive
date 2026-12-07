import {
	type StyleDto,
	type StyleTrialDto,
	styleAssetTypeValues,
} from '@novelive/creator/contract'
import {
	Expand,
	ImagePlus,
	Sparkles,
	Trash2,
	WandSparkles,
	X,
} from 'lucide-react'
import {
	type ChangeEvent,
	type DragEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import {
	Banner,
	Button,
	Chip,
	Field,
	IconButton,
	Modal,
	RadioGroup,
	SectionLabel,
	Spinner,
	Textarea,
	useDelayedVisible,
	useToast,
} from '../../../components'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import { base64Encode } from '../../../panels/agent/session'
import { useStyleImageState } from '../api'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

const acceptTypes = '.png,.jpg,.jpeg,.webp'
const acceptExtensions = ['png', 'jpg', 'jpeg', 'webp']

function extensionOf(name: string): string {
	const dot = name.lastIndexOf('.')
	return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

function assetTypeLabel(value: StyleTrialDto['assetType']): string {
	if (value === 'sprite') return t('立绘')
	if (value === 'scene') return t('场景')
	return t('CG')
}

type CharacterReferencePick = {
	file: File
	url: string
}

function TrialHistoryImage({
	styleId,
	file,
	onPreview,
}: {
	styleId: string
	file: string
	onPreview: () => void
}) {
	const { url, loading } = useStyleImageState(styleId, file)
	const showSpinner = useDelayedVisible(150)
	if (loading) {
		return (
			<div className={styles.trialHistoryStage}>
				{showSpinner ? <Spinner size={20} /> : null}
			</div>
		)
	}
	if (!url) return <div className={styles.trialHistoryStage} />
	return (
		<div className={styles.trialHistoryStage}>
			<button
				type="button"
				className={styles.trialPreviewButton}
				aria-label={t('放大预览')}
				onClick={onPreview}
			>
				<img src={url} alt="" decoding="async" />
			</button>
			<IconButton
				icon={Expand}
				label={t('放大预览')}
				size={26}
				iconSize={13}
				className={styles.zoomButton}
				onClick={onPreview}
			/>
		</div>
	)
}

function TrialPreviewImage({
	styleId,
	file,
	alt,
}: {
	styleId: string
	file: string
	alt: string
}) {
	const { url } = useStyleImageState(styleId, file)
	if (!url) return null
	return <img src={url} alt={alt} decoding="async" />
}

function TrialHistoryCharRefThumb({
	styleId,
	file,
}: {
	styleId: string
	file: string
}) {
	const { url } = useStyleImageState(styleId, file)
	if (!url) return null
	return (
		<img
			className={styles.trialHistoryCharRef}
			src={url}
			alt=""
			decoding="async"
		/>
	)
}

function TrialHistoryCard({
	styleId,
	trial,
	disabled,
	deleting,
	onPreview,
	onDelete,
}: {
	styleId: string
	trial: StyleTrialDto
	disabled: boolean
	deleting: boolean
	onPreview: (trial: StyleTrialDto) => void
	onDelete: (trial: StyleTrialDto) => void
}) {
	return (
		<li
			className={styles.trialHistoryCard}
			data-testid={`style-trial-item-${trial.id}`}
		>
			<TrialHistoryImage
				styleId={styleId}
				file={trial.file}
				onPreview={() => onPreview(trial)}
			/>
			<div className={styles.trialHistoryBody}>
				<div className={styles.trialHistoryHead}>
					<div className={styles.trialHistoryMeta}>
						<Chip>{assetTypeLabel(trial.assetType)}</Chip>
						{trial.characterReference ? (
							<TrialHistoryCharRefThumb
								styleId={styleId}
								file={trial.characterReference}
							/>
						) : null}
					</div>
					<IconButton
						icon={Trash2}
						label={t('删除试画')}
						size={28}
						disabled={disabled || deleting}
						data-testid={`style-trial-delete-${trial.id}`}
						onClick={() => onDelete(trial)}
					/>
				</div>
				<p className={styles.trialHistoryPrompt}>{trial.prompt}</p>
				{trial.characterDescription ? (
					<p className={styles.trialHistoryCharDesc}>
						{trial.characterDescription}
					</p>
				) : null}
			</div>
		</li>
	)
}

/**
 * 手动试画区（可跳过）：选素材类型、可选人物参考图与人物描述（立绘/CG）、
 * 写提示词或点「AI 润色」/「AI 想一张」把内容填回提示词框，然后点「试画」
 * 立即生成一张看效果（不进样本）。分析进行中禁用并提示原因。
 */
export function TrialSection({
	style,
	analysisRunning,
	onReload,
}: {
	style: StyleDto
	analysisRunning: boolean
	onReload: () => void
}) {
	const toast = useToast()
	const [assetType, setAssetType] =
		useState<StyleTrialDto['assetType']>('sprite')
	const [prompt, setPrompt] = useState('')
	const [characterDescription, setCharacterDescription] = useState('')
	const [characterReference, setCharacterReference] =
		useState<CharacterReferencePick>()
	const [dragging, setDragging] = useState(false)
	const [composing, setComposing] = useState<'polish' | 'suggest' | null>(null)
	const [drawing, setDrawing] = useState(false)
	const [deletingId, setDeletingId] = useState<string | null>(null)
	const [preview, setPreview] = useState<StyleTrialDto | null>(null)
	const [error, setError] = useState<string>()

	const picker = useRef<HTMLInputElement>(null)
	const dragDepth = useRef(0)
	const charRefUrlRef = useRef<string | undefined>(undefined)
	charRefUrlRef.current = characterReference?.url

	useEffect(
		() => () => {
			if (charRefUrlRef.current) URL.revokeObjectURL(charRefUrlRef.current)
		},
		[],
	)

	const showCharacterFields = assetType === 'sprite' || assetType === 'cg'
	const controlsDisabled = analysisRunning || composing !== null || drawing
	const history = useMemo(
		() => [...style.trials].reverse().sort((a, b) => b.at - a.at),
		[style.trials],
	)

	const pickCharacterReference = (files: File[]) => {
		if (controlsDisabled) return
		const image = files.find((file) =>
			acceptExtensions.includes(extensionOf(file.name)),
		)
		if (!image) {
			if (files.length > 0) toast(t('参考图只支持 PNG、JPG、WebP。'))
			return
		}
		setCharacterReference((current) => {
			if (current) URL.revokeObjectURL(current.url)
			return { file: image, url: URL.createObjectURL(image) }
		})
	}

	const clearCharacterReference = () => {
		setCharacterReference((current) => {
			if (current) URL.revokeObjectURL(current.url)
			return undefined
		})
	}

	const onPickFile = (event: ChangeEvent<HTMLInputElement>) => {
		pickCharacterReference([...(event.target.files ?? [])])
		event.target.value = ''
	}

	const onDrop = (event: DragEvent) => {
		event.preventDefault()
		dragDepth.current = 0
		setDragging(false)
		pickCharacterReference([...event.dataTransfer.files])
	}

	const composePrompt = async (mode: 'polish' | 'suggest') => {
		if (controlsDisabled) return
		if (mode === 'polish' && !prompt.trim()) return
		setComposing(mode)
		setError(undefined)
		try {
			const trimmedPrompt = prompt.trim()
			const trimmedCharDesc = characterDescription.trim()
			const result = await window.novelive.call(
				'styleLibrary.composeTrialPrompt',
				{
					styleId: style.id,
					assetType,
					mode,
					...(mode === 'polish' && trimmedPrompt
						? { prompt: trimmedPrompt }
						: {}),
					...(showCharacterFields && trimmedCharDesc
						? { characterDescription: trimmedCharDesc }
						: {}),
				},
			).promise
			setPrompt(result.prompt)
		} catch (failure) {
			setError(formatErrorText(humanizeError(failure)))
		} finally {
			setComposing(null)
		}
	}

	const drawTrial = async () => {
		if (controlsDisabled) return
		const trimmedPrompt = prompt.trim()
		if (!trimmedPrompt) return
		setDrawing(true)
		setError(undefined)
		try {
			const trimmedCharDesc = characterDescription.trim()
			let encodedRef: { fileName: string; bytesBase64: string } | undefined
			if (showCharacterFields && characterReference) {
				const bytes = new Uint8Array(
					await characterReference.file.arrayBuffer(),
				)
				encodedRef = {
					fileName: characterReference.file.name,
					bytesBase64: base64Encode(bytes),
				}
			}
			await window.novelive.call('styleLibrary.drawTrial', {
				styleId: style.id,
				assetType,
				prompt: trimmedPrompt,
				...(showCharacterFields && trimmedCharDesc
					? { characterDescription: trimmedCharDesc }
					: {}),
				...(encodedRef ? { characterReference: encodedRef } : {}),
			}).promise
			onReload()
		} catch (failure) {
			setError(formatErrorText(humanizeError(failure)))
		} finally {
			setDrawing(false)
		}
	}

	const deleteTrial = async (trial: StyleTrialDto) => {
		if (analysisRunning || deletingId) return
		setDeletingId(trial.id)
		try {
			await window.novelive.call('styleLibrary.deleteTrial', {
				styleId: style.id,
				trialId: trial.id,
			}).promise
			onReload()
		} catch (failure) {
			toast(formatErrorText(humanizeError(failure)))
		} finally {
			setDeletingId(null)
		}
	}

	return (
		<section className={styles.section} data-testid="style-trial-section">
			<div className={styles.trialHead}>
				<SectionLabel>{t('试画（可选）')}</SectionLabel>
				<p className={styles.trialNote}>
					{t(
						'试画使用与正式制作相同的参考图和提示词通道查看效果，不会成为画风样本。',
					)}
				</p>
			</div>

			{analysisRunning ? (
				<div data-testid="style-trial-disabled-reason">
					<Banner kind="info">{t('分析正在进行中，完成后再试画。')}</Banner>
				</div>
			) : null}

			<div className={`glass-panel ${styles.trialComposer}`}>
				<div className={styles.trialTypeRow}>
					<span
						className={`label-caps label-caps-zh ${styles.trialFieldLabel}`}
					>
						{t('素材类型')}
					</span>
					<RadioGroup
						value={assetType}
						disabled={controlsDisabled}
						onChange={setAssetType}
						options={styleAssetTypeValues.map((value) => ({
							value,
							label: (
								<span data-testid={`style-trial-type-${value}`}>
									{assetTypeLabel(value)}
								</span>
							),
						}))}
					/>
				</div>

				{showCharacterFields ? (
					<div className={styles.trialCharGrid}>
						<div className={styles.trialCharRefField}>
							<span
								className={`label-caps label-caps-zh ${styles.trialFieldLabel}`}
							>
								{t('人物参考图（可选）')}
							</span>
							<input
								ref={picker}
								type="file"
								accept={acceptTypes}
								hidden
								data-testid="style-trial-char-ref-input"
								onChange={onPickFile}
							/>
							{characterReference ? (
								<div
									className={styles.trialCharPreview}
									data-testid="style-trial-char-ref-preview"
								>
									<img
										src={characterReference.url}
										alt={characterReference.file.name}
									/>
									<button
										type="button"
										className={styles.trialCharRemove}
										aria-label={t('移除人物参考图')}
										title={t('移除人物参考图')}
										disabled={controlsDisabled}
										data-testid="style-trial-char-ref-remove"
										onClick={clearCharacterReference}
									>
										<X size={12} strokeWidth={1.8} aria-hidden="true" />
									</button>
								</div>
							) : (
								<button
									type="button"
									className={`${styles.trialCharDrop}${dragging ? ` ${styles.trialCharDropActive}` : ''}`}
									disabled={controlsDisabled}
									data-testid="style-trial-char-ref-drop"
									onClick={() => picker.current?.click()}
									onDragEnter={(event) => {
										event.preventDefault()
										if (controlsDisabled) return
										dragDepth.current += 1
										setDragging(true)
									}}
									onDragOver={(event) => {
										event.preventDefault()
										if (!controlsDisabled)
											event.dataTransfer.dropEffect = 'copy'
									}}
									onDragLeave={() => {
										dragDepth.current = Math.max(0, dragDepth.current - 1)
										if (dragDepth.current === 0) setDragging(false)
									}}
									onDrop={onDrop}
								>
									<ImagePlus size={18} strokeWidth={1.6} aria-hidden="true" />
									<span>{t('上传或拖入参考图')}</span>
								</button>
							)}
						</div>
						<Field
							label={t('人物描述（可选）')}
							htmlFor="style-trial-char-desc"
						>
							<Textarea
								id="style-trial-char-desc"
								data-testid="style-trial-char-desc"
								value={characterDescription}
								onChange={setCharacterDescription}
								disabled={controlsDisabled}
								rows={3}
								maxRows={8}
								placeholder={t('外貌、发型、服装等，用于保持人物特征')}
								aria-label={t('人物描述（可选）')}
							/>
						</Field>
					</div>
				) : null}

				<Field label={t('画面提示词')} htmlFor="style-trial-prompt">
					<Textarea
						id="style-trial-prompt"
						data-testid="style-trial-prompt"
						value={prompt}
						onChange={(value) => {
							setPrompt(value)
							if (error) setError(undefined)
						}}
						disabled={controlsDisabled}
						rows={3}
						maxRows={10}
						placeholder={t(
							'描写想试画的画面内容，也可以让 AI 帮忙润色或想一张',
						)}
						aria-label={t('画面提示词')}
					/>
				</Field>

				{error ? (
					<div data-testid="style-trial-error">
						<Banner kind="error">{error}</Banner>
					</div>
				) : null}

				<div className={styles.trialActions}>
					<Button
						variant="secondary"
						icon={WandSparkles}
						loading={composing === 'polish'}
						disabled={controlsDisabled || !prompt.trim()}
						data-testid="style-trial-polish"
						onClick={() => void composePrompt('polish')}
					>
						{t('AI 润色')}
					</Button>
					<Button
						variant="secondary"
						icon={Sparkles}
						loading={composing === 'suggest'}
						disabled={controlsDisabled}
						data-testid="style-trial-suggest"
						onClick={() => void composePrompt('suggest')}
					>
						{t('AI 想一张')}
					</Button>
					<Button
						variant="primary"
						className={styles.trialDrawButton}
						loading={drawing}
						disabled={controlsDisabled || !prompt.trim()}
						data-testid="style-trial-draw"
						onClick={() => void drawTrial()}
					>
						{drawing ? t('正在试画…') : t('试画')}
					</Button>
				</div>
			</div>

			{history.length > 0 ? (
				<div className={styles.section} data-testid="style-trial-history">
					<SectionLabel>{t('试画记录')}</SectionLabel>
					<ul className={styles.trialHistoryList}>
						{history.map((trial) => (
							<TrialHistoryCard
								key={trial.id}
								styleId={style.id}
								trial={trial}
								disabled={analysisRunning}
								deleting={deletingId === trial.id}
								onPreview={setPreview}
								onDelete={(item) => void deleteTrial(item)}
							/>
						))}
					</ul>
				</div>
			) : null}

			<Modal
				open={preview !== null}
				title={preview ? assetTypeLabel(preview.assetType) : ''}
				onClose={() => setPreview(null)}
				width={760}
				footer={
					<Button variant="ghost" onClick={() => setPreview(null)}>
						{t('关闭')}
					</Button>
				}
			>
				{preview ? (
					<div
						className={styles.imagePreview}
						data-testid="style-image-preview"
					>
						<TrialPreviewImage
							styleId={style.id}
							file={preview.file}
							alt={preview.prompt}
						/>
					</div>
				) : null}
			</Modal>
		</section>
	)
}
