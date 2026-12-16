import type { WorkSettings } from '@novelive/format/model'
import type { CardChange } from '../../../contract/refs'

/** Project only the changed fields that can be displayed, never the saved document. */
export function fieldChanges(
	before: Record<string, string>,
	after: Record<string, string>,
): CardChange {
	const labels = [
		...new Set([...Object.keys(before), ...Object.keys(after)]),
	].filter((key) => before[key] !== after[key])
	const show = (fields: Record<string, string>) =>
		labels.map((label) => label + '：' + (fields[label] || '未设置')).join('\n')
	return { kind: 'text', before: show(before), after: show(after) }
}

function settingsFields(settings: WorkSettings, language?: string) {
	const toggle = (value: boolean) => (value ? '开启' : '关闭')
	return {
		目标语言: language ?? '',
		改编尺度: {
			faithful: '忠实还原',
			balanced: '平衡改编',
			condensed: '精简节奏',
		}[settings.adaptation],
		调度密度: { loose: '舒缓', standard: '标准', aggressive: '紧凑' }[
			settings.stagingDensity
		],
		要求: settings.requirements,
		作品规则: settings.rules.join('\n'),
		章节规则: Object.values(settings.chapterRules).flat().join('\n'),
		编剧预设: settings.writerPresetId ?? '',
		忠实度检查: toggle(settings.fidelityReview),
		风格检查: toggle(settings.styleReview),
		自动定稿: toggle(settings.autoFinalize),
		首章确认: toggle(settings.confirmFirstChapter),
		自定义标注: Object.entries(settings.customMarks)
			.map(([name, m]) => name + '：' + m.css + (m.perChar ? '（逐字）' : ''))
			.join('\n'),
		分辨率: settings.outputResolution,
		主色调: settings.accent ?? '',
		主色来源:
			settings.accentSource === 'main-visual'
				? '主视觉'
				: settings.accentSource === 'manual'
					? '手动'
					: '',
	}
}

export function settingsChange(
	before: WorkSettings,
	after: WorkSettings,
	beforeLanguage?: string,
	afterLanguage?: string,
) {
	return fieldChanges(
		settingsFields(before, beforeLanguage),
		settingsFields(after, afterLanguage),
	)
}
