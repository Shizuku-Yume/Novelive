import type { ConfigUpdate, MaskedConfig } from '@novelive/creator/contract'
import {
	ArrowUpRight,
	BookOpen,
	Check,
	CircleAlert,
	CircleCheck,
	Contrast,
	Folder,
	FolderOpen,
	Languages,
	Monitor,
	RefreshCw,
	RotateCcw,
	Settings,
	Volume2,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { i18n, localeNames } from '../../i18n'
import { Banner, Button, ConfirmDialog } from '../../kit'
import { about, chooseFolder, resetConfig } from './api'
import { discardGlobalDrafts, useSettingsDraft } from './drafts'
import {
	Choice,
	Count,
	Group,
	type PreferencesProps,
	RangeCount,
	Row,
	Switch,
	useHeaderSave,
	useOperation,
} from './Preferences'
import s from './Preferences.module.css'
export function Restore({
	onReset,
}: {
	onReset: (config: MaskedConfig) => void
}) {
	const { t } = useTranslation('settings')
	const [open, set] = useState(false)
	const { run, busy } = useOperation()
	return (
		<>
			<Button icon={RotateCcw} onClick={() => set(true)}>
				{t('重置配置')}
			</Button>
			<ConfirmDialog
				danger
				open={open}
				title={t('重置配置')}
				message={t('将移除模型密钥、预设与偏好。作品不会删除。')}
				onCancel={() => set(false)}
				busy={busy}
				onConfirm={() =>
					void run(async () => {
						onReset(await resetConfig())
						discardGlobalDrafts()
						set(false)
					})
				}
			/>
		</>
	)
}
export function General({
	config,
	save,
	onReset,
}: PreferencesProps & { onReset: (config: MaskedConfig) => void }) {
	const { t } = useTranslation('settings')
	const [draft = {}, set] = useSettingsDraft('general')
	const alter = (patch: ConfigUpdate) => set({ ...draft, ...patch })
	const current = { ...config, ...draft }
	const { busy, run } = useOperation()
	useHeaderSave({
		dirty: Object.keys(draft).length > 0,
		reset: () => set(undefined),
		save: async () => {
			await save(draft)
			set(undefined)
		},
	})
	const labels = {
		confirm: [t('等待确认'), Check],
		attention: [t('需要处理'), CircleAlert],
		chapterReady: [t('新章就绪'), BookOpen],
		workDone: [t('制作完成'), CircleCheck],
		sound: [t('提示音'), Volume2],
	} as const
	return (
		<>
			<Group title={t('界面')}>
				<Row icon={Languages} label={t('界面语言')}>
					<Choice
						label={t('界面语言')}
						value={current.language}
						options={localeNames}
						onChange={(language) => alter({ language })}
					/>
				</Row>
				<Row icon={Contrast} label={t('主题')}>
					<Choice
						label={t('主题')}
						value={current.theme}
						options={{
							light: t('亮色'),
							dark: t('暗色'),
							system: t('跟随系统'),
						}}
						onChange={(theme) => alter({ theme })}
					/>
				</Row>
				<Row icon={Monitor} label={t('关闭窗口时')}>
					<Choice
						label={t('关闭窗口时')}
						value={current.closeAction ?? 'ask'}
						options={{
							ask: t('每次询问'),
							tray: t('最小化到托盘'),
							quit: t('退出应用'),
						}}
						onChange={(closeAction) => alter({ closeAction })}
					/>
				</Row>
			</Group>
			<Group title={t('桌面通知')}>
				<div className={s.notificationGrid}>
					{(Object.keys(labels) as (keyof typeof labels)[]).map((key) => (
						<Switch
							key={key}
							label={labels[key][0]}
							icon={labels[key][1]}
							on={current.notifications?.[key] ?? true}
							onChange={(value) =>
								alter({
									notifications: { ...current.notifications, [key]: value },
								})
							}
						/>
					))}
				</div>
			</Group>
			<Group title={t('存储与恢复')}>
				<Row
					icon={Folder}
					label={t('作品文件夹')}
					description={current.projectDir || t('默认位置')}
				>
					<Button
						icon={FolderOpen}
						loading={busy}
						onClick={() =>
							void run(async () => {
								const projectDir = await chooseFolder()
								if (projectDir) alter({ projectDir })
							})
						}
					>
						{t('更改')}
					</Button>
				</Row>
				<Row icon={Settings} label={t('重置配置')}>
					<Restore
						onReset={(c) => {
							set(undefined)
							onReset(c)
						}}
					/>
				</Row>
			</Group>
		</>
	)
}
export function PlayPreferences({ config, save }: PreferencesProps) {
	const { t } = useTranslation('settings')
	const [draft, set] = useSettingsDraft('playback')
	const v = draft ?? config.playerDefaults
	const edit = (patch: MaskedConfig['playerDefaults']) =>
		set({ ...v, ...patch })
	useHeaderSave({
		dirty: !!draft,
		reset: () => set(undefined),
		save: async () => {
			await save({ playerDefaults: draft })
			set(undefined)
		},
	})
	return (
		<>
			<Group title={t('阅读节奏')}>
				<RangeCount
					label={t('文字速度')}
					value={v?.textMillisecondsPerCharacter ?? 70}
					min={0}
					max={200}
					step={5}
					suffix={t('ms/字')}
					onChange={(textMillisecondsPerCharacter) =>
						edit({ textMillisecondsPerCharacter })
					}
				/>
				<RangeCount
					label={t('自动播放倍率')}
					value={v?.autoPlaySpeedMultiplier ?? 1}
					min={0.1}
					max={3}
					step={0.1}
					suffix="×"
					onChange={(autoPlaySpeedMultiplier) =>
						edit({ autoPlaySpeedMultiplier })
					}
				/>
				<Switch
					label={t('已读跳过')}
					on={v?.skipRead ?? false}
					onChange={(skipRead) => edit({ skipRead })}
				/>
				<Switch
					label={t('角色光照')}
					on={v?.characterLighting ?? true}
					onChange={(characterLighting) => edit({ characterLighting })}
				/>
				<Switch
					label={t('全屏')}
					on={v?.fullscreen ?? false}
					onChange={(fullscreen) => edit({ fullscreen })}
				/>
			</Group>
			<Group title={t('声音')}>
				<Switch
					label={t('静音')}
					on={v?.muted ?? false}
					onChange={(muted) => edit({ muted })}
				/>
				<Switch
					label={t('环境声')}
					on={v?.ambienceEnabled ?? false}
					onChange={(ambienceEnabled) => edit({ ambienceEnabled })}
				/>
				<Switch
					label={t('配乐')}
					on={v?.musicEnabled ?? true}
					onChange={(musicEnabled) => edit({ musicEnabled })}
				/>
			</Group>
			<Group title={t('画面')}>
				<RangeCount
					label={t('字号')}
					value={v?.fontSize ?? 24}
					min={12}
					max={48}
					step={1}
					suffix="px"
					onChange={(fontSize) => edit({ fontSize })}
				/>
				<RangeCount
					label={t('对话框不透明度')}
					value={v?.dialogueOpacity ?? 0.9}
					min={0}
					max={1}
					step={0.05}
					onChange={(dialogueOpacity) => edit({ dialogueOpacity })}
				/>
				<Row label={t('对话框样式')}>
					<Choice
						label={t('对话框样式')}
						value={v?.dialogueStyle === 'paper' ? 'paper' : 'soft'}
						options={{ soft: t('柔边通栏'), paper: t('浅色纸笺') }}
						onChange={(dialogueStyle) => edit({ dialogueStyle })}
					/>
				</Row>
			</Group>
		</>
	)
}
export function Advanced({ config, save }: PreferencesProps) {
	const { t } = useTranslation('settings')
	const [draft = {}, set] = useSettingsDraft('advanced')
	const img = { ...config.models.image, ...draft.models?.image }
	const edit = (patch: NonNullable<ConfigUpdate['models']>['image']) =>
		set({ ...draft, models: { image: { ...draft.models?.image, ...patch } } })
	useHeaderSave({
		dirty: Object.keys(draft).length > 0,
		reset: () => set(undefined),
		save: async () => {
			await save(draft)
			set(undefined)
		},
	})
	return (
		<>
			<Group title={t('制作资源')}>
				<Count
					label={t('文本并发')}
					min={1}
					max={64}
					value={
						draft.production?.textConcurrency ??
						config.production.textConcurrency ??
						6
					}
					onChange={(textConcurrency) =>
						set({ ...draft, production: { textConcurrency } })
					}
				/>
				<Count
					label={t('同时出图数')}
					min={1}
					value={img.concurrency}
					onChange={(concurrency) => edit({ concurrency })}
				/>
				<Count
					label={t('生图失败重试数')}
					value={img.retries}
					onChange={(retries) => edit({ retries })}
				/>
			</Group>
			<Group title={t('图片输出')}>
				<Row label={t('后处理')}>
					<Choice
						label={t('后处理')}
						value={img.postProcess}
						options={{ off: t('关闭'), single: t('一次'), double: t('两次') }}
						onChange={(postProcess) => edit({ postProcess })}
					/>
				</Row>
				<Row label={t('放大档位')}>
					<Choice
						label={t('放大档位')}
						value={img.upscaleTier}
						options={{ anime: t('动画'), fast: t('快速'), detail: t('精细') }}
						onChange={(upscaleTier) => edit({ upscaleTier })}
					/>
				</Row>
			</Group>
		</>
	)
}
export function About() {
	const { t } = useTranslation('settings')
	const [version, set] = useState('')
	const host = about()
	useEffect(() => {
		if (host) void host.info().then((info) => set(info.version))
	}, [host])
	const links = {
		license: t('开源许可'),
		notices: t('第三方许可'),
		source: t('源代码'),
	}
	return (
		<>
			<Group title={t('Novelive')}>
				<Row label={t('版本')} description={version}>
					<Button
						icon={RefreshCw}
						disabled={!host}
						onClick={() => host?.checkUpdates()}
					>
						{t('检查更新')}
					</Button>
				</Row>
				<Row label={t('界面语言')}>
					{localeNames[i18n.language as keyof typeof localeNames]}
				</Row>
			</Group>
			<Group title={t('开放源代码')}>
				{(Object.keys(links) as (keyof typeof links)[]).map((key) => (
					<Row key={key} label={links[key]}>
						<Button
							icon={ArrowUpRight}
							disabled={!host}
							onClick={() => host?.open(key)}
						>
							{t('打开')}
						</Button>
					</Row>
				))}
			</Group>
			{!host && (
				<Banner>{t('请在桌面应用中检查更新或打开许可与源代码。')}</Banner>
			)}
		</>
	)
}
