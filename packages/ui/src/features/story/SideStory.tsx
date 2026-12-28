import type { CommandOutput } from '@novelive/creator/contract'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	Checkbox,
	Drawer,
	TextInput,
	useToast,
	ZoomTile,
} from '../../kit'
import type { StoryWork } from './api'
import type { Play } from './play'
import css from './SideStory.module.css'
import s from './story.module.css'

type Preview = CommandOutput<'story.sidePreview'>

export function SideStory({
	work,
	play,
	onBack,
}: {
	work: StoryWork
	play: Play
	onBack: () => void
}) {
	const { t, i18n } = useTranslation('story')
	const { busy, run } = useJob()
	const toast = useToast()
	const go = useNavigate()
	const [first, startAt] = useState<number>()
	const [last, endAt] = useState<number>()
	const [preview, show] = useState<Preview>()
	const [excluded, exclude] = useState<number[]>([])
	const [approved, approve] = useState<number[]>([])
	const [title, rename] = useState(t('番外'))
	const [folder, destination] = useState('')
	const viewport = useRef<HTMLDivElement>(null)
	const {
		runId,
		state: { beats },
	} = play.run
	const range =
		first !== undefined && last !== undefined
			? {
					...work,
					runId,
					start: Math.min(first, last),
					end: Math.max(first, last),
				}
			: undefined
	const selected =
		preview?.lines.filter((l) => !excluded.includes(l.index)) ?? []
	const people = Array.from(
		new Set(preview?.lines.flatMap((line) => (line.name ? [line.name] : []))),
	)
	const images = new Set(selected.flatMap((line) => line.images))
	const back = () => {
		if (busy) return
		if (preview) show(undefined)
		else onBack()
	}
	const review = async () => {
		if (!range) return
		await play.save()
		const [data, config] = await Promise.all([
			window.novelive.call('story.sidePreview', range).promise,
			window.novelive.call('config.get', {}).promise,
		])
		if (!folder && !('configError' in config)) destination(config.projectDir)
		exclude(data.lines.filter((line) => line.private).map((line) => line.index))
		approve([])
		show(data)
		if (viewport.current) viewport.current.scrollTop = 0
	}
	const create = async () => {
		if (!preview || !range) return
		const { workId } = await window.novelive.call('story.sideCreate', {
			...range,
			fingerprint: preview.fingerprint,
			title: title.trim(),
			language: i18n.language,
			folder,
			lines: selected.map((l) => l.index),
			images: approved.filter((i) => images.has(i)),
		}).promise
		toast(t('已存为独立草稿。在剧本中应用修改后，可发布番外。'))
		go(`/?details=${workId}`)
	}
	return (
		<Drawer
			open
			title={preview ? t('预览番外') : t('整理成番外')}
			onClose={back}
			viewportRef={viewport}
			testId="story-side"
			subtitle={
				preview
					? t('只带勾选的句子和画面，不会自动绘图或发布。')
					: first === undefined || range
						? t('选择起句，再选择止句。')
						: t('请选择止句。')
			}
			footer={
				<div className={css.actions}>
					<span>
						{t('共 {{count}} 句', {
							count: preview
								? selected.length
								: range
									? range.end - range.start + 1
									: 0,
						})}
					</span>
					<Button variant="ghost" disabled={busy} onClick={back}>
						{preview ? t('重选') : t('取消')}
					</Button>
					{preview ? (
						<Button
							loading={busy}
							variant="primary"
							disabled={!title.trim() || !folder || !selected.length}
							onClick={() => void run(create)}
						>
							{t('生成番外草稿')}
						</Button>
					) : (
						<Button
							loading={busy}
							variant="primary"
							disabled={!range}
							onClick={() => void run(review)}
						>
							{t('预览')}
						</Button>
					)}
				</div>
			}
		>
			{!preview ? (
				<ol className={s.log}>
					{beats.map((beat, i) => {
						const active = range
							? i >= range.start && i <= range.end
							: i === first
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: 句序就是存档中的选段坐标
							<li key={i} data-me={beat.me}>
								<Button
									variant="unstyled"
									disabled={busy}
									className={s.entry}
									aria-pressed={active}
									aria-current={active || undefined}
									onClick={() => {
										if (first === undefined || range) {
											startAt(i)
											endAt(undefined)
										} else endAt(i)
									}}
								>
									<strong>
										{(range?.start ?? first) === i && t('起句')}{' '}
										{range?.end === i && t('止句')} {i + 1} ·{' '}
										{beat.name || t('旁白')}
									</strong>
									<span>{beat.text}</span>
								</Button>
							</li>
						)
					})}
				</ol>
			) : (
				<div className={css.preview}>
					<label className={css.title} htmlFor="side-story-title">
						{t('番外名')}
						<TextInput
							id="side-story-title"
							value={title}
							onChange={rename}
							disabled={busy}
							maxLength={100}
						/>
					</label>
					<div>
						<Button
							size="sm"
							disabled={busy}
							onClick={() =>
								void run(async () => {
									const path = await window.novelive.pickFolder()
									if (path) destination(path)
								})
							}
						>
							{t('保存位置')}
						</Button>{' '}
						{folder}
					</div>
					{people.length > 0 && (
						<section>
							<strong>{t('人物')}</strong>
							<div className={css.people}>
								{people.map((name) => {
									const lines = preview.lines.filter((l) => l.name === name)
									const shared = new Set(
										lines.filter((l) => !l.private).map((l) => l.index),
									)
									const included = lines.filter(
										(l) => !excluded.includes(l.index),
									)
									return (
										<Checkbox
											key={name}
											label={name}
											disabled={busy || (!included.length && !shared.size)}
											checked={!!included.length}
											onChange={(checked) =>
												exclude(
													checked
														? excluded.filter((i) => !shared.has(i))
														: [...excluded, ...included.map((l) => l.index)],
												)
											}
										/>
									)
								})}
							</div>
						</section>
					)}
					<section>
						<strong>{t('经历')}</strong>
						{preview.lines.map((l) => (
							<Checkbox
								key={l.index}
								disabled={busy}
								label={`${l.private ? `${t('私下说的话')} · ` : ''}${l.name ? `${l.name} · ` : ''}${l.text}`}
								checked={!excluded.includes(l.index)}
								onChange={(checked) =>
									exclude(
										checked
											? excluded.filter((i) => i !== l.index)
											: [...excluded, l.index],
									)
								}
							/>
						))}
					</section>
					<section>
						<strong>{t('画面')}</strong>
						{!images.size && <span>{t('没有可用画面，可先保留文字。')}</span>}
						{[...images].map((i) => {
							const { thumbnail, kind } = preview.images[i]
							const speaker = selected.find((l) => l.images.includes(i))?.name
							const label =
								kind === 'portrait'
									? t('{{name}}的立绘', { name: speaker })
									: kind === 'cg'
										? t('插图')
										: t('背景')
							return thumbnail ? (
								<div className={css.imageChoice} key={i}>
									<ZoomTile
										variant={kind === 'portrait' ? 'look' : 'scene'}
										src={`data:image/webp;base64,${thumbnail}`}
										alt={label}
									/>
									<Checkbox
										label={label}
										disabled={busy}
										checked={approved.includes(i)}
										onChange={(checked) =>
											approve(
												checked
													? [...approved, i]
													: approved.filter((n) => n !== i),
											)
										}
									/>
								</div>
							) : (
								<span key={i}>
									{label} · {t('缺图，不会自动绘制')}
								</span>
							)
						})}
					</section>
				</div>
			)}
		</Drawer>
	)
}

export function SideStoryPublish({
	workId,
	chapterId,
	disabled,
	onPublished,
}: {
	workId: string
	chapterId: string
	disabled: boolean
	onPublished: () => void
}) {
	const { t } = useTranslation('story')
	const { busy, run, fail } = useJob()
	const [revision, set] = useState<number>()
	const toast = useToast()
	useEffect(() => {
		if (disabled) return
		let live = true
		set(undefined)
		void window.novelive
			.call('story.sideStatus', { workId, chapterId })
			.promise.then((status) => {
				if (live && status.eligible) set(status.revision)
			}, fail)
		return () => {
			live = false
		}
	}, [workId, chapterId, disabled, fail])
	if (revision === undefined) return null
	return (
		<Button
			size="sm"
			disabled={disabled}
			loading={busy}
			onClick={() =>
				void run(async () => {
					await window.novelive.call('story.sidePublish', {
						workId,
						chapterId,
						revision,
					}).promise
					set(undefined)
					toast(t('番外已发布，可导出作品包。'))
					onPublished()
				})
			}
		>
			{t('发布番外')}
		</Button>
	)
}
