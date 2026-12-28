import type { CommandOutput } from '@novelive/creator/contract'
import { CircleAlert, Music, Pencil, Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Button,
	ConfirmDialog,
	Field,
	IconButton,
	ListRow,
	TextInput,
	useToast,
} from '../../kit'
import { call } from './api'
import { Group, useOperation } from './Preferences'
import s from './Preferences.module.css'

type Track = CommandOutput<'music.list'>['music'][number]
type Edit = Pick<Track, 'title' | 'mood'> &
	({ path: string; contentId: string } | { id: string })

export function MusicLibrary({ workId }: { workId: string }) {
	const { t } = useTranslation('settings')
	const [music, setMusic] = useState<Track[]>()
	const [authorizing, authorize] = useState(false)
	const [draft, edit] = useState<Edit>()
	const [remove, ask] = useState<Track>()
	const { busy, run } = useOperation()
	const toast = useToast()
	useEffect(() => {
		let live = true
		void call('music.list', { workId }).then(
			(result) => {
				if (live) setMusic(result.music)
			},
			(error) => {
				if (live) toast(humanizeError(error).message, CircleAlert)
			},
		)
		return () => {
			live = false
		}
	}, [workId, toast])
	const failed = () =>
		toast(
			t('无法导入配乐，请选择不超过 32 MB 的本地 WAV、MP3 或 OGG 音频。'),
			CircleAlert,
		)
	async function pick() {
		try {
			authorize(false)
			const picked = await window.novelive.pickMusic?.(true)
			if (!picked) return
			const name = picked.path.split(/[\\/]/).at(-1) ?? ''
			edit({
				...picked,
				title: name.replace(/\.[^.]+$/, '').slice(0, 120),
				mood: '',
			})
		} catch {
			failed()
		}
	}
	async function save(track: Edit) {
		const fields = {
			workId,
			title: track.title.trim(),
			mood: track.mood.trim(),
		}
		if ('path' in track) {
			try {
				const result = await call('music.import', {
					...fields,
					path: track.path,
					contentId: track.contentId,
					authorized: true,
				})
				if (music?.some((item) => item.contentId === track.contentId))
					toast(t('已导入过这首曲子，原有曲名和情绪不变。'))
				setMusic(result.music)
			} catch {
				failed()
				return
			}
		} else {
			setMusic((await call('music.update', { ...fields, id: track.id })).music)
		}
		edit(undefined)
	}
	return (
		<Group title={t('配乐')}>
			{!draft ? (
				<div className={s.settingRow}>
					<span className={s.muted}>
						{window.novelive.pickMusic
							? t('WAV、MP3 或 OGG，每首不超过 32 MB。')
							: t('请在桌面端导入配乐。')}
					</span>
					{window.novelive.pickMusic && (
						<Button
							icon={Plus}
							disabled={busy || !music}
							onClick={() => authorize(true)}
						>
							{t('导入配乐')}
						</Button>
					)}
				</div>
			) : (
				<div className={s.markRow}>
					<div className={s.pair}>
						<Field label={t('曲名')}>
							<TextInput
								disabled={busy}
								maxLength={120}
								value={draft.title}
								onChange={(title) => edit({ ...draft, title })}
							/>
						</Field>
						<Field label={t('情绪')}>
							<TextInput
								disabled={busy}
								maxLength={120}
								value={draft.mood}
								onChange={(mood) => edit({ ...draft, mood })}
							/>
						</Field>
					</div>
					<div className={s.end}>
						<Button
							variant="ghost"
							disabled={busy}
							onClick={() => edit(undefined)}
						>
							{t('取消')}
						</Button>
						<Button
							loading={busy}
							disabled={!draft.title.trim()}
							onClick={() => void run(() => save(draft))}
						>
							{'path' in draft ? t('添加配乐') : t('保存曲目')}
						</Button>
					</div>
				</div>
			)}
			<ConfirmDialog
				open={authorizing}
				title={t('导入配乐')}
				message={t('请选择你有权在本作品中使用的本地音频。')}
				confirmLabel={t('我有权使用，选择文件')}
				onCancel={() => authorize(false)}
				onConfirm={() => void run(pick)}
			/>
			{music?.map(({ id, title, mood }, i) => (
				<ListRow
					key={id}
					className={s.ruleRow}
					leading={<Music size={16} />}
					title={title}
					subtitle={mood}
					actions={
						!draft && (
							<>
								<IconButton
									disabled={busy}
									icon={Pencil}
									label={t('编辑曲目')}
									onClick={() => edit({ id, title, mood })}
								/>
								<IconButton
									disabled={busy}
									icon={Trash2}
									label={t('移除配乐')}
									onClick={() => ask(music[i])}
								/>
							</>
						)
					}
				/>
			))}
			{remove && (
				<ConfirmDialog
					danger
					open
					title={t('移除《{{title}}》？', { title: remove.title })}
					message={t(
						'已发布的章节仍会播放这首曲子。再次发布前，请更换或清除剧本中的配乐。',
					)}
					onCancel={() => ask(undefined)}
					busy={busy}
					onConfirm={() =>
						void run(async () => {
							setMusic(
								(await call('music.remove', { workId, id: remove.id })).music,
							)
							ask(undefined)
						})
					}
				/>
			)}
		</Group>
	)
}
