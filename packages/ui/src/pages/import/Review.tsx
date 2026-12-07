import type { CommandOutput, VisualIdea } from '@novelive/creator/contract'
import {
	ArrowDown,
	ArrowLeft,
	ArrowRight,
	ArrowUp,
	Image,
	ImagePlus,
	Merge,
	Scissors,
	SplitSquareVertical,
	WandSparkles,
} from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, IconButton } from '../../components/Button'
import { Card, SectionLabel } from '../../components/Card'
import { Banner, Checkbox, Tooltip } from '../../components/Extended'
import { ErrorNotice } from '../../components/Feedback'
import {
	Field,
	Select,
	Textarea,
	TextInput,
	Toggle,
} from '../../components/Form'
import { Page } from '../../components/Page'
import {
	formatChapterLabel,
	formatChapterNumeral,
	formatChapterRange,
	formatParagraphLabel,
	formatVolumeLabel,
} from '../../format/chapter'
import type { HumanizedError } from '../../format/errors'
import { formatLanguage, languages } from '../../format/language'
import { scoped } from '../../i18n'
import { useStyles } from '../styles/api'
import styles from './ImportPage.module.css'
import {
	chapterLength,
	type ImportLayout,
	isVolumeStart,
	mergeChapter,
	mergeVolume,
	nudgeVolume,
	renameChapter,
	renameVolume,
	splitChapter,
	startVolume,
} from './layout'
import {
	DropZone,
	encodingNames,
	extensionOf,
	FileRow,
	WizardStepper,
} from './wizard'

const t = scoped('import')

const imageExtensions = ['png', 'jpg', 'jpeg', 'webp']

type Result = CommandOutput<'import.file'>
type Wizard = Extract<Result, { status: 'ready' }>

export function Review({
	wizard,
	selectedIllustrations,
	onSelectIllustrations,
	visualIdea,
	onChangeVisualIdea,
	layout,
	busy,
	error,
	progress,
	onCancel,
	onChange,
	onFinish,
}: {
	wizard: Wizard
	selectedIllustrations: string[]
	onSelectIllustrations(ids: string[]): void
	visualIdea: VisualIdea
	onChangeVisualIdea(next: VisualIdea): void
	layout: ImportLayout
	busy: boolean
	error: HumanizedError | undefined
	/** IMP-3：开始制作（重写章节）期间的真实阶段文案；undefined 表示空闲。 */
	progress?: string
	/** IMP-3：取消在途的 revise 调用；后端随取消回滚到重写前的状态。 */
	onCancel?: () => void
	onChange(layout: ImportLayout): void
	onFinish(): void
}) {
	const total = wizard.paragraphs
	const chapterAt = (paragraph: number) =>
		layout.chapters.findLastIndex((chapter) => chapter.start <= paragraph)
	const valid =
		layout.title.trim() &&
		layout.chapters.every((chapter) => chapter.title.trim()) &&
		layout.volumes.every((volume) => volume.title.trim())
	const [step, setStep] = useState(1)
	const { styles: styleList } = useStyles()
	const readyStyles = (styleList ?? []).filter(
		(entry) => entry.status === 'ready',
	)
	// 参考图与插图分开计数：插图勾选上限仍是 3，视觉想法的参考图不再占用它。
	const illustrationCap = 3
	const referenceCap = 8
	const ideaEmpty =
		!visualIdea.styleId &&
		!visualIdea.extraStyleText?.trim() &&
		visualIdea.references.length === 0
	const [rejectedDrop, setRejectedDrop] = useState(false)
	const addReferences = (paths: string[]) => {
		// 核对在途（busy）时参考图清单整体只读：DropZone 的 disabled 只挡
		// 交互入口，文件管理器的异步回投仍可能落在核对中途——清单此时
		// 改动会被进行中的 revise 无声吞掉或错位，直接拒收。
		if (busy) return
		const images = paths.filter((item) =>
			imageExtensions.includes(extensionOf(item)),
		)
		// 不合法的后缀不静默吞掉（DropZone 约定）：与点击选取同一文案反馈。
		// 全部合法时清掉上一次的警告——警告只针对最近一次拖/选。
		setRejectedDrop(images.length < paths.length)
		if (!images.length) {
			return
		}
		onChangeVisualIdea({
			...visualIdea,
			references: [...new Set([...visualIdea.references, ...images])].slice(
				0,
				referenceCap,
			),
		})
	}
	const pickReferences = () => {
		void window.novelive.pickFiles('image').then((paths) => {
			if (paths.length) addReferences(paths)
		})
	}
	const advance = () => {
		setStep(2)
	}
	const languageOptions = [
		...languages.map(([value]) => ({ value, label: formatLanguage(value) })),
		...(!languages.some(([value]) => value === layout.language)
			? [{ value: layout.language, label: layout.language }]
			: []),
	]
	return (
		<Page eyebrow={t('从原文开始')} title={t('新建工程')} width="form">
			<div className={styles.flow}>
				<WizardStepper current={step} />
				{error && <ErrorNotice error={error} />}
				{step === 1 && (
					<Card className={styles.cardBody}>
						<div className={styles.grid}>
							<Field label={t('作品名')}>
								<TextInput
									value={layout.title}
									onChange={(title) => onChange({ ...layout, title })}
								/>
							</Field>
							<Field
								label={t('原文语言')}
								hint={`${
									wizard.format === 'markdown'
										? 'Markdown'
										: wizard.format.toUpperCase()
								}${
									wizard.format === 'txt' && wizard.encoding
										? ` · ${t(encodingNames[wizard.encoding])}`
										: ''
								}`}
							>
								<Select
									value={layout.language}
									onChange={(language) => onChange({ ...layout, language })}
									options={languageOptions}
								/>
							</Field>
						</div>
						{wizard.findings.length > 0 && (
							<section className={styles.findings} aria-label={t('整理建议')}>
								<div className={styles.sectionHead}>
									<SectionLabel>{t('整理建议')}</SectionLabel>
									<Button
										variant="ghost"
										size="sm"
										onClick={() =>
											onChange({
												...wizard.suggested,
												title: layout.title,
												language: layout.language,
												autoFinalize: layout.autoFinalize,
												confirmFirstChapter: layout.confirmFirstChapter,
											})
										}
									>
										{t('恢复建议划分')}
									</Button>
								</div>
								{wizard.findings.map((finding, i) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: findings are a fixed list from the import report
									<div key={i} className={styles.finding}>
										<strong>
											{finding.paragraph === undefined
												? t('全书')
												: layout.chapters[chapterAt(finding.paragraph)]?.title}
										</strong>
										<span>{finding.note}</span>
									</div>
								))}
							</section>
						)}
						<SectionLabel>
							{t('分卷 · {{volumes}} 卷 {{chapters}} 章', {
								volumes: layout.volumes.length,
								chapters: layout.chapters.length,
							})}
						</SectionLabel>
						{layout.volumes.map((volume, v) => {
							const end = layout.volumes[v + 1]?.start ?? layout.chapters.length
							const nextEnd =
								layout.volumes[v + 2]?.start ?? layout.chapters.length
							const canNudgeDown =
								v < layout.volumes.length - 1 &&
								layout.volumes[v + 1].start + 1 < nextEnd
							const canNudgeUp =
								v < layout.volumes.length - 1 &&
								layout.volumes[v + 1].start - 1 > volume.start
							return (
								<section
									key={volume.start}
									className={styles.volume}
									aria-label={formatVolumeLabel({ index: v + 1 })}
								>
									<div className={`hover-row ${styles.volumeHead}`}>
										<TextInput
											className={styles.volumeTitle}
											aria-label={t('第 {{value}} 卷标题', { value: v + 1 })}
											value={volume.title}
											onChange={(title) =>
												onChange(renameVolume(layout, v, title))
											}
										/>
										<span className={styles.meta}>
											{volume.start + 1 === end
												? formatChapterLabel({ index: end })
												: formatChapterRange(volume.start + 1, end)}
										</span>
										<span className={`row-actions ${styles.volumeActions}`}>
											<Tooltip text={t('往下挪一章')}>
												<IconButton
													icon={ArrowDown}
													label={t('往下挪一章')}
													size={26}
													iconSize={14}
													disabled={!canNudgeDown || busy}
													onClick={() =>
														onChange(
															nudgeVolume(layout, v, 1, layout.chapters.length),
														)
													}
												/>
											</Tooltip>
											<Tooltip text={t('往上收一章')}>
												<IconButton
													icon={ArrowUp}
													label={t('往上收一章')}
													size={26}
													iconSize={14}
													disabled={!canNudgeUp || busy}
													onClick={() =>
														onChange(
															nudgeVolume(
																layout,
																v,
																-1,
																layout.chapters.length,
															),
														)
													}
												/>
											</Tooltip>
											{v > 0 && (
												<Tooltip text={t('并入上一卷')}>
													<IconButton
														icon={Merge}
														label={t('并入上一卷')}
														size={26}
														iconSize={14}
														disabled={busy}
														onClick={() => onChange(mergeVolume(layout, v))}
													/>
												</Tooltip>
											)}
										</span>
									</div>
									{layout.chapters
										.slice(volume.start, end)
										.map((chapter, offset) => {
											const i = volume.start + offset
											const length = chapterLength(layout, i, total)
											const locked = i === 0 || isVolumeStart(layout, i)
											return (
												<fieldset
													key={`${i}-${chapter.start}`}
													className={`hover-row ${styles.chapter}`}
													aria-label={formatChapterLabel({ index: i + 1 })}
												>
													<span className={styles.index}>
														{formatChapterNumeral(i)}
													</span>
													<TextInput
														className={styles.chapterTitle}
														aria-label={t('第 {{value}} 章标题', {
															value: i + 1,
														})}
														value={chapter.title}
														onChange={(title) =>
															onChange(renameChapter(layout, i, title))
														}
													/>
													<span className={styles.meta}>
														{t('{{length}} 段', { length })}
													</span>
													<span
														className={`row-actions ${styles.chapterActions}`}
													>
														<Tooltip text={t('拆分')}>
															<IconButton
																icon={Scissors}
																label={t('拆分')}
																size={26}
																iconSize={14}
																disabled={length < 2 || busy}
																onClick={() =>
																	onChange(splitChapter(layout, i, total))
																}
															/>
														</Tooltip>
														<Tooltip text={t('并入上一章')}>
															<IconButton
																icon={Merge}
																label={t('并入上一章')}
																size={26}
																iconSize={14}
																disabled={locked || busy}
																onClick={() =>
																	onChange(mergeChapter(layout, i))
																}
															/>
														</Tooltip>
														<Tooltip text={t('从此分卷')}>
															<IconButton
																icon={SplitSquareVertical}
																label={t('从此分卷')}
																size={26}
																iconSize={14}
																disabled={locked || busy}
																onClick={() => onChange(startVolume(layout, i))}
															/>
														</Tooltip>
													</span>
												</fieldset>
											)
										})}
								</section>
							)
						})}
					</Card>
				)}
				{step === 2 && (
					<Card className={styles.cardBody}>
						{ideaEmpty && wizard.illustrations.length === 0 && (
							<Banner kind="info">
								{t(
									'视觉想法可以跳过——不选画风、不写要求、不放参考图，直接开始制作也行。',
								)}
							</Banner>
						)}
						<section className={styles.ideaSection} aria-label={t('画风')}>
							<SectionLabel>{t('画风')}</SectionLabel>
							{styleList === undefined || readyStyles.length > 0 ? (
								<Select
									aria-label={t('画风')}
									disabled={busy || styleList === undefined}
									value={visualIdea.styleId ?? ''}
									onChange={(styleId) =>
										onChangeVisualIdea({
											...visualIdea,
											styleId: styleId || undefined,
										})
									}
									options={[
										{ value: '', label: t('不指定画风') },
										...readyStyles.map((entry) => ({
											value: entry.id,
											label: entry.name,
										})),
									]}
								/>
							) : (
								<span className={styles.ideaEmptyLine}>
									{t('画风库还没有可用的画风')}
									<Link className={styles.ideaLink} to="/styles">
										{t('去画风库新建')}
									</Link>
								</span>
							)}
						</section>
						<Field label={t('补充画风要求')}>
							<Textarea
								value={visualIdea.extraStyleText ?? ''}
								disabled={busy}
								placeholder={t('例如：线条细一些，发色按原作，整体亮一点')}
								onChange={(extraStyleText) =>
									onChangeVisualIdea({
										...visualIdea,
										extraStyleText: extraStyleText || undefined,
									})
								}
							/>
						</Field>
						<section className={styles.ideaSection} aria-label={t('参考图')}>
							<DropZone
								icon={ImagePlus}
								title={t('参考图（可选）')}
								caption={t(
									'画风或人物参考，拖进来或点击选择，最多 8 张，已选 {{length}} 张',
									{
										length: visualIdea.references.length,
									},
								)}
								aria-label={t('添加参考图')}
								disabled={busy || visualIdea.references.length >= referenceCap}
								onPick={pickReferences}
								onDropFiles={addReferences}
							/>
							{rejectedDrop && (
								<Banner kind="warning">
									{t('参考图只支持 PNG、JPG、WebP。')}
								</Banner>
							)}

							{visualIdea.references.length > 0 && (
								<div className={styles.files}>
									{visualIdea.references.map((path) => (
										<FileRow
											key={path}
											path={path}
											icon={Image}
											tag={t('参考图')}
											onRemove={() =>
												onChangeVisualIdea({
													...visualIdea,
													references: visualIdea.references.filter(
														(item) => item !== path,
													),
												})
											}
										/>
									))}
								</div>
							)}
							<span className={styles.hint}>
								{t('准备时自动识别是画风参考还是人物参考')}
							</span>
						</section>
						{wizard.illustrations.length > 0 && (
							<fieldset className={styles.illustrations}>
								<legend
									className={`label-caps label-caps-zh ${styles.fieldLabel}`}
								>
									{t('插图参考（最多 3 张）')}
								</legend>
								{wizard.illustrations.map((candidate, index) => {
									const checked = selectedIllustrations.includes(candidate.id)
									const chapter = formatChapterLabel({
										index: candidate.chapter + 1,
									})
									const coordinate = [
										formatVolumeLabel({ index: candidate.volume + 1 }),
										chapter,
										candidate.paragraph === undefined
											? ''
											: formatParagraphLabel(candidate.paragraph + 1),
									]
										.filter(Boolean)
										.join(' · ')
									const caption = (
										<span>
											{t('插图 {{value}} · {{chapter}}', {
												value: index + 1,
												chapter,
											})}
										</span>
									)
									return (
										<Checkbox
											key={candidate.id}
											className={`${styles.illustration} ${
												checked ? styles.illustrationSelected : ''
											}`}
											checked={checked}
											disabled={
												busy ||
												(!checked &&
													selectedIllustrations.length >= illustrationCap)
											}
											onChange={(next) =>
												onSelectIllustrations(
													next
														? [...selectedIllustrations, candidate.id]
														: selectedIllustrations.filter(
																(id) => id !== candidate.id,
															),
												)
											}
											label={
												<span className={styles.illustrationBody}>
													{candidate.preview !== undefined && (
														<img
															src={candidate.preview}
															alt={t('插图 {{value}}', { value: index + 1 })}
														/>
													)}
													<Tooltip text={coordinate}>{caption}</Tooltip>
												</span>
											}
										/>
									)
								})}
							</fieldset>
						)}
						<div className={styles.toggleRow}>
							<span className={styles.toggleCopy}>
								<strong>{t('自动定稿')}</strong>
								<span className={styles.hint}>
									{t('候选画完后自动定稿并开工，不用逐张确认。')}
								</span>
							</span>
							<Toggle
								on={layout.autoFinalize}
								disabled={busy}
								aria-label={t('自动定稿')}
								onChange={(autoFinalize) =>
									onChange({ ...layout, autoFinalize })
								}
							/>
						</div>
						<div className={styles.toggleRow}>
							<span className={styles.toggleCopy}>
								<strong>{t('第一章做完后停下')}</strong>
								<span className={styles.hint}>
									{t('关闭后第一章发布，后续章节不停直接继续做。')}
								</span>
							</span>
							<Toggle
								on={layout.confirmFirstChapter}
								disabled={busy}
								aria-label={t('第一章做完后停下')}
								onChange={(confirmFirstChapter) =>
									onChange({ ...layout, confirmFirstChapter })
								}
							/>
						</div>
					</Card>
				)}
				<footer className={styles.footer}>
					{step === 2 ? (
						<Button
							variant="ghost"
							icon={ArrowLeft}
							className={styles.footerBack}
							disabled={busy}
							onClick={() => setStep(1)}
						>
							{t('上一步')}
						</Button>
					) : null}
					<span className={styles.footerActions}>
						{step === 1 ? (
							<>
								<Button
									variant="ghost"
									disabled={busy}
									onClick={() => advance()}
								>
									{t('跳过核对')}
								</Button>
								<Button
									variant="primary"
									icon={ArrowRight}
									disabled={busy || !valid}
									onClick={() => advance()}
								>
									{t('下一步')}
								</Button>
							</>
						) : (
							<>
								{busy && progress && (
									<span className={styles.footerProgress}>{t(progress)}</span>
								)}
								{busy && onCancel ? (
									<Button variant="ghost" onClick={onCancel}>
										{t('取消')}
									</Button>
								) : null}
								<Button
									variant="primary"
									icon={WandSparkles}
									loading={busy}
									disabled={busy}
									onClick={() => onFinish()}
								>
									{t('开始制作')}
								</Button>
							</>
						)}
					</span>
				</footer>
			</div>
		</Page>
	)
}
