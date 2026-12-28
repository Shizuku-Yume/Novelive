import type { AmbientSound } from '@novelive/format/script'
import { useTranslation } from 'react-i18next'
import type { CueLabels, Editor } from './document'

export function useAudioLabels(editor: Editor) {
	const { t } = useTranslation('script')
	const sounds: Record<AmbientSound, string> = {
		rain: t('雨声'),
		wind: t('风声'),
		crowd: t('人群'),
		fire: t('炉火'),
		insects: t('虫鸣'),
	}
	const name = (channel: 'sound' | 'music', value: string) => {
		if (value === 'none') return t('无')
		return channel === 'sound'
			? sounds[value as AmbientSound]
			: (editor.musicTitles?.[value] ?? t('曲目已移除'))
	}
	const audio: CueLabels['audio'] = (channel, value) =>
		[channel === 'sound' ? t('环境声') : t('配乐'), name(channel, value)].join(
			' · ',
		)
	return { name, audio }
}

export function useCueLabels(editor: Editor): CueLabels {
	const { t } = useTranslation('script')
	const { audio } = useAudioLabels(editor)
	return {
		audio,
		bg: t('背景'),
		action: t('演出指令'),
		hide: t('退场'),
		shadow: (mode) => (mode === 'on' ? t('隐藏面容') : t('恢复面容')),
		wait: (sec) => t('停顿 {{sec}} 秒', { sec }),
		picture: (n) => t('画面 {{n}}', { n }),
		expression: (n) => t('表情 {{n}}', { n }),
		slots: {
			left: t('左侧'),
			center: t('中央'),
			right: t('右侧'),
		},
	}
}
