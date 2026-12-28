import { ambientSounds } from '@novelive/format/script'
import { AudioLines } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Field, IconButton, Popover, Select } from '../../kit'
import { useAudioLabels } from './cueLabels'
import { type Editor, type Scene, setSceneAudio } from './document'
import s from './Script.module.css'

export function SceneAudio({
	scene,
	editor,
	onChange,
}: {
	scene: Scene
	editor: Editor
	onChange: (scene: Scene) => void
}) {
	const { t } = useTranslation('script')
	const { name, audio } = useAudioLabels(editor)
	const [open, show] = useState(false)
	const close = useCallback(() => show(false), [])
	const anchor = useRef<HTMLButtonElement>(null)
	const find = (channel: 'sound' | 'music') =>
		scene.audio?.find(({ cue }) => cue.trimStart().startsWith('@' + channel))
	const sound = find('sound')?.cue.trim().split(/\s+/)[1] ?? 'none'
	const music = find('music')?.cue.trim().split(/\s+/)[1] ?? 'none'
	function set(channel: 'sound' | 'music', value: string) {
		onChange(setSceneAudio(scene, channel, value))
	}
	const summary = [
		sound !== 'none' && audio('sound', sound),
		music !== 'none' && audio('music', music),
	]
		.filter(Boolean)
		.join(' / ')
	return (
		<>
			<IconButton
				ref={anchor}
				icon={AudioLines}
				label={t('本场声音')}
				title={summary || t('本场声音')}
				variant={summary ? 'secondary' : 'ghost'}
				aria-expanded={open}
				onClick={() => show(!open)}
			/>
			<Popover
				open={open}
				anchorRef={anchor}
				title={t('本场声音')}
				closeLabel={t('关闭')}
				onClose={close}
				size="source"
				placement="bottom-end"
			>
				{open && (
					<div className={s.audioFields}>
						<Field label={t('环境声')}>
							<Select<string>
								value={sound}
								options={['none', ...ambientSounds].map((value) => ({
									value,
									label: name('sound', value),
								}))}
								onChange={(value) => set('sound', value)}
							/>
						</Field>
						{sound !== 'none' && (
							<p className={s.muted}>
								{t('环境声默认关闭，可在游玩设置中开启。')}
							</p>
						)}
						{(editor.musicTitles || music !== 'none') && (
							<Field label={t('配乐')}>
								<Select<string>
									value={music}
									options={[
										{ value: 'none', label: t('无') },
										...(music !== 'none' && !editor.musicTitles?.[music]
											? [
													{
														value: music,
														label: t('曲目已移除'),
														disabled: true,
													},
												]
											: []),
										...Object.entries(editor.musicTitles ?? {}).map(
											([value, label]) => ({ value, label }),
										),
									]}
									onChange={(value) => set('music', value)}
								/>
							</Field>
						)}
					</div>
				)}
			</Popover>
		</>
	)
}
