import type { CommandOutput } from '@novelive/creator/contract'
import {
	ArrowDown,
	ArrowLeft,
	ArrowRight,
	ArrowUp,
	Merge,
	Scissors,
	SplitSquareVertical,
	WandSparkles,
} from 'lucide-react'
import { useState } from 'react'
import { Button, IconButton } from '../../components/Button'
import { Card, SectionLabel } from '../../components/Card'
import { Banner, Checkbox, Tooltip } from '../../components/Extended'
import { ErrorNotice } from '../../components/Feedback'
import { Field, Select, TextInput, Toggle } from '../../components/Form'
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
import { encodingNames, WizardStepper } from './wizard'

const t = scoped('import')

type Result = CommandOutput<'import.file'>
type Wizard = Extract<Result, { status: 'ready' }>

export function Review({
	wizard,
	selectedIllustrations,
	onSelectIllustrations,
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
	const references = wizard.references.length + selectedIllustrations.length
	const [step, setStep] = useState(1)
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
						{wizard.illustrations.length === 0 && references === 0 && (
							<Banner kind="info">
								{t('这份原文没有需要额外设置的项目，可以直接开始制作。')}
							</Banner>
						)}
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
											disabled={busy || (!checked && references >= 3)}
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
							disabled={busy}
							onClick={() => setStep(1)}
						>
							{t('上一步')}
						</Button>
					) : (
						<span />
					)}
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
