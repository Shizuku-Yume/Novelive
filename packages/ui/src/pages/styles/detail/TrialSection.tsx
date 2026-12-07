import type { StyleDto, StyleReferenceDto } from '@novelive/creator/contract'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
	Button,
	CompactSelect,
	SectionLabel,
	Spinner,
} from '../../../components'
import { useDelayedVisible } from '../../../components/Motion'
import { scoped } from '../../../i18n'
import { useStyleImage, useStyleImageState } from '../api'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

/**
 * 试画对比的同性别参考：契约口径——origin=original、彩色、立绘、
 * tags.gender 匹配的用户上传原图，按库内顺序取第一张。样本（AI 生成产物）
 * 本身就是被验证对象的同类产物，不作对比基准；没有同性别原图时
 * 参考位显示「没有同性别参考图」。
 */
function sameGenderReferences(
	style: StyleDto,
	gender: 'male' | 'female',
): StyleReferenceDto[] {
	return style.references
		.filter(
			(reference) =>
				reference.origin === 'original' &&
				reference.assetType === 'sprite' &&
				reference.color === 'color' &&
				reference.tags?.gender === gender,
		)
		.slice(0, 1)
}

function TrialImageInner({
	styleId,
	file,
	testId,
}: {
	styleId: string
	file: string
	testId: string
}) {
	const { url, loading } = useStyleImageState(styleId, file)
	const showSpinner = useDelayedVisible(150)
	if (loading) {
		return (
			<div className={styles.trialStage}>
				{showSpinner ? <Spinner size={20} /> : null}
			</div>
		)
	}
	if (!url) {
		return (
			<div className={styles.trialStage}>
				<span className={styles.trialEmptyText}>{t('还没有试画')}</span>
			</div>
		)
	}
	return (
		<div className={styles.trialStage}>
			<img src={url} alt="" decoding="async" data-testid={testId} />
		</div>
	)
}

function TrialImage({
	styleId,
	file,
	testId,
	running,
}: {
	styleId: string
	file: string | undefined
	testId: string
	running: boolean
}) {
	if (running)
		return (
			<div className={styles.trialStage}>
				<Spinner size={22} />
			</div>
		)
	if (!file)
		return (
			<div className={styles.trialStage}>
				<span className={styles.trialEmptyText}>{t('还没有试画')}</span>
			</div>
		)
	return <TrialImageInner styleId={styleId} file={file} testId={testId} />
}

function ReferenceThumb({ styleId, file }: { styleId: string; file: string }) {
	const url = useStyleImage(styleId, file)
	if (!url) return null
	return <img src={url} alt="" decoding="async" />
}

function ReferenceThumbs({
	styleId,
	references,
}: {
	styleId: string
	references: StyleReferenceDto[]
}) {
	return (
		<div className={styles.trialStage}>
			{references.length === 0 ? (
				<span className={styles.trialEmptyText}>{t('没有同性别参考图')}</span>
			) : (
				references.map((reference) => (
					<ReferenceThumb
						key={reference.id}
						styleId={styleId}
						file={reference.file}
					/>
				))
			)}
		</div>
	)
}

/**
 * 试画对比区：男/女测试角色各一行，左边同性别参考、右边试画（支持版本切换对比），
 * 等高 320px、contain。重画进行中（trial 步 running）试画位换 Spinner。
 */
export function TrialSection({
	style,
	trialRunning,
	showRedraw,
	redrawBusy,
	onRedraw,
}: {
	style: StyleDto
	trialRunning: boolean
	/** review 态才在区内放「改描述后重画」；ready 态由页头主操作「重新试画」覆盖。 */
	showRedraw: boolean
	redrawBusy: boolean
	onRedraw: () => void
}) {
	const latest = style.trials.at(-1)
	const [selectedVersion, setSelectedVersion] = useState<number | undefined>(
		latest?.version,
	)
	const latestVersionRef = useRef(latest?.version)
	useEffect(() => {
		if (latest?.version !== latestVersionRef.current) {
			latestVersionRef.current = latest?.version
			setSelectedVersion(latest?.version)
		}
	}, [latest?.version])

	const shown =
		(selectedVersion !== undefined
			? style.trials.find((entry) => entry.version === selectedVersion)
			: undefined) ?? latest
	const showLoading = trialRunning && shown?.version === latest?.version

	const maleReferences = useMemo(
		() => sameGenderReferences(style, 'male'),
		[style],
	)
	const femaleReferences = useMemo(
		() => sameGenderReferences(style, 'female'),
		[style],
	)

	return (
		<section className={styles.section}>
			<div className={styles.sectionHead}>
				<SectionLabel>{t('试画对比')}</SectionLabel>
				{style.trials.length > 1 ? (
					<CompactSelect
						aria-label={t('试画版本')}
						value={String(shown?.version ?? '')}
						options={[...style.trials].reverse().map((entry) => ({
							value: String(entry.version),
							label:
								entry.version === latest?.version
									? t('v{{version}}（最新）', { version: entry.version })
									: t('v{{version}}', { version: entry.version }),
						}))}
						onChange={(value) => setSelectedVersion(Number(value))}
						data-testid="style-trial-version-select"
					/>
				) : null}
			</div>
			<div className={styles.trialRows}>
				{(
					[
						{
							gender: 'male' as const,
							label: t('测试男角色'),
							references: maleReferences,
							file: shown?.male,
							testId: 'style-trial-male',
						},
						{
							gender: 'female' as const,
							label: t('测试女角色'),
							references: femaleReferences,
							file: shown?.female,
							testId: 'style-trial-female',
						},
					] as const
				).map((row) => (
					<div key={row.gender} className={styles.trialRow}>
						<span className={styles.trialCaption}>{row.label}</span>
						<div className={styles.trialPair}>
							<div className={styles.trialCell}>
								<span className={styles.trialCaption}>{t('同性别参考')}</span>
								<ReferenceThumbs
									styleId={style.id}
									references={row.references}
								/>
							</div>
							<div className={styles.trialCell}>
								<span className={styles.trialCaption}>
									{shown
										? t('试画 · v{{version}}', { version: shown.version })
										: t('试画')}
								</span>
								<TrialImage
									styleId={style.id}
									file={row.file}
									testId={row.testId}
									running={showLoading}
								/>
							</div>
						</div>
					</div>
				))}
			</div>
			{showRedraw ? (
				<div className={styles.trialActions}>
					<Button
						variant="secondary"
						loading={redrawBusy || trialRunning}
						data-testid="style-redraw"
						onClick={onRedraw}
					>
						{t('改描述后重画')}
					</Button>
				</div>
			) : null}
		</section>
	)
}
