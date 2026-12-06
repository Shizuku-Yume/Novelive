import type { StyleDto, StyleReferenceDto } from '@novelive/creator/contract'
import { useMemo } from 'react'
import { Button, SectionLabel, Spinner } from '../../../components'
import { scoped } from '../../../i18n'
import { useStyleImage } from '../api'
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
	const url = useStyleImage(styleId, file)
	if (!url) return <div className={styles.trialEmpty}>{t('还没有试画')}</div>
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
			<div className={styles.trialEmpty}>
				<Spinner size={22} />
			</div>
		)
	if (!file) return <div className={styles.trialEmpty}>{t('还没有试画')}</div>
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
				<span className={styles.trialCaption}>{t('没有同性别参考图')}</span>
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
 * 试画对比区：男/女测试角色各一行，左边同性别参考、右边最新试画，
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
			<SectionLabel>{t('试画对比')}</SectionLabel>
			<div className={styles.trialRows}>
				{(
					[
						{
							gender: 'male' as const,
							label: t('测试男角色'),
							references: maleReferences,
							file: latest?.male,
							testId: 'style-trial-male',
						},
						{
							gender: 'female' as const,
							label: t('测试女角色'),
							references: femaleReferences,
							file: latest?.female,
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
									{latest
										? t('试画 · v{{version}}', { version: latest.version })
										: t('试画')}
								</span>
								<TrialImage
									styleId={style.id}
									file={row.file}
									testId={row.testId}
									running={trialRunning}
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
