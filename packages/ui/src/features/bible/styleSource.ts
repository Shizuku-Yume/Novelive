import { scoped } from '../../i18n'
import type { Archive } from './api'

const t = scoped('bible')

/** 画风从哪里来的一行说明。 */
export function styleSource(
	style: Archive['bible']['style'][number],
	{
		library,
		level,
		hasOriginals,
	}: {
		library?: { name?: string; version: number }
		level?: string
		hasOriginals: boolean
	},
) {
	const origins = {
		library: t('画风库'),
		illustration: t('原书插图'),
		sample: t('画风样张'),
		none: t('纯文字'),
	}
	const chosen =
		library &&
		[origins.library, library.name, `v${library.version}`]
			.filter(Boolean)
			.join(' · ')
	const recorded =
		style.source?.kind ?? (style.noReferenceImage ? 'none' : undefined)
	if (!recorded && chosen) return { label: t('本作所选画风'), text: chosen }
	// 没有选过参考时，绘图直接用保留下来的原书彩插。
	const kind =
		recorded ??
		(!style.references?.length && hasOriginals ? 'illustration' : undefined)
	return {
		label: t('参考来源'),
		text: kind
			? (kind === 'library' && chosen) || origins[kind]
			: [level, !style.references?.length && t('未记录来源类型')]
					.filter(Boolean)
					.join(' · '),
	}
}
