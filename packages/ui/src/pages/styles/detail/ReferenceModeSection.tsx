import type { StyleDto } from '@novelive/creator/contract'
import {
	InfoTooltip,
	RadioGroup,
	SectionLabel,
	useToast,
} from '../../../components'
import { humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

/**
 * 参考资产区：用生成样本（默认）/ 用原图。ⓘ 是全页唯一允许的说明——
 * 原图效果更好、导出作品包只带样本，是创作者看不出来的后果。
 */
export function ReferenceModeSection({ style }: { style: StyleDto }) {
	const toast = useToast()

	const setMode = (mode: 'samples' | 'originals') => {
		if (mode === style.referenceMode) return
		void window.novelive
			.call('styleLibrary.setReferenceMode', { styleId: style.id, mode })
			.promise.catch((failure: unknown) => {
				toast(humanizeError(failure).message)
			})
	}

	return (
		<section className={styles.section}>
			<SectionLabel>{t('参考资产')}</SectionLabel>
			<div className={styles.modeRow}>
				<RadioGroup
					value={style.referenceMode}
					onChange={(value) => setMode(value)}
					options={[
						{
							value: 'samples',
							label: (
								<span data-testid="style-mode-samples">{t('用生成样本')}</span>
							),
						},
						{
							value: 'originals',
							label: (
								<span data-testid="style-mode-originals">{t('用原图')}</span>
							),
						},
					]}
				/>
				<InfoTooltip
					label={t('关于样本与原图')}
					text={t('原图效果更好（女性角色更明显）；导出作品包时只带生成样本')}
				/>
			</div>
		</section>
	)
}
