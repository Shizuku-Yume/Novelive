import type { StoryRunHead, StoryWorld } from '@novelive/creator/contract'
import { Trash2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
	Button,
	Drawer,
	IconButton,
	Modal,
	ProgressMeter,
	SegmentedTabs,
	ZoomTile,
} from '../../kit'
import type { StoryWork } from './api'
import { recap, routeTree } from './history'
import { Portrait } from './Portrait'
import type { Play } from './play'
import { beatLabel, type Memo } from './run'
import { SideStory } from './SideStory'
import s from './story.module.css'

type Tab = 'log' | 'people' | 'self' | 'runs'

/** 一个人和我的关系：称呼、关系、好感、他怎么看我。 */
export function Person({
	name,
	known,
	present,
}: {
	name: string
	present?: boolean
	known?: Memo['people'][string]
}) {
	const { t } = useTranslation('story')
	const score = Math.max(4, Math.min(100, 50 + (known?.score ?? 0) * 6))
	return (
		<div className={s.person}>
			<strong>{name}</strong>
			<small>
				{present && `${t('在场')} · `}
				{known?.relation || t('刚认识')}
			</small>
			<ProgressMeter
				className={s.warmth}
				size="sm"
				ariaLabel={t('好感')}
				value={score}
				max={100}
			/>
			{known?.view && <p>{known.view}</p>}
		</div>
	)
}

export function Panel({
	open,
	onClose,
	play,
	work,
	runs,
	portraitOf,
	pictureOf,
	onBack,
	onSwitch,
	onRemove,
	onNextChapter,
}: {
	open: boolean
	onClose: () => void
	play: Play
	work: StoryWork
	runs: StoryRunHead[]
	portraitOf: (id: string) => StoryWorld['assets'][number] | undefined
	pictureOf: (id: string) => StoryWorld['assets'][number] | undefined
	onBack: (index: number) => void
	onSwitch: (runId: string) => void
	onRemove: (runId: string) => Promise<void>
	onNextChapter: () => void
}) {
	const { t, i18n } = useTranslation('story')
	const [tab, setTab] = useState<Tab>('log')
	const [deletion, setDeletion] = useState<{
		runId: string
		label: string
		trigger: HTMLButtonElement
	}>()
	const cancel = useRef<HTMLButtonElement>(null)
	const activeRoute = useRef<HTMLButtonElement>(null)
	const [removing, setRemoving] = useState(false)
	const [selecting, select] = useState(false)
	const viewport = useRef<HTMLDivElement>(null)
	const [picked, pick] = useState<number>()
	const selected = useRef<HTMLButtonElement>(null)
	const { beats, divergedAt, memo, from } = play.run.state
	const me = play.run.role.characterId
	useLayoutEffect(() => {
		if (!deletion) return
		const { trigger } = deletion
		const drawer = trigger.closest<HTMLElement>('[role="dialog"]')
		const dialog = cancel.current?.closest<HTMLElement>('[role="dialog"]')
		if (!drawer || !dialog) return
		drawer.inert = true
		dialog.inert = false
		cancel.current?.focus()
		const keepFocus = (event: KeyboardEvent) => {
			if (event.key !== 'Tab') return
			const controls =
				dialog.querySelectorAll<HTMLButtonElement>('button:enabled')
			const first = controls[0]
			const last = controls[controls.length - 1]
			if (
				!first ||
				document.activeElement === (event.shiftKey ? first : last)
			) {
				event.preventDefault()
				if (first) (event.shiftKey ? last : first).focus()
			}
		}
		window.addEventListener('keydown', keepFocus)
		return () => {
			window.removeEventListener('keydown', keepFocus)
			// 退场期间弹窗仍在 DOM 中，不能再次提交。
			dialog.inert = true
			drawer.inert = false
			const target = trigger.isConnected ? trigger : activeRoute.current
			target?.focus({ preventScroll: true })
		}
	}, [deletion])
	useEffect(() => {
		if (!open) {
			select(false)
			pick(undefined)
			return
		}
		if (selecting) return
		const frame = requestAnimationFrame(() => {
			if (selected.current) {
				selected.current.focus({ preventScroll: true })
				selected.current.scrollIntoView({ block: 'center' })
			} else if (viewport.current) {
				viewport.current.scrollTop =
					tab === 'log' ? viewport.current.scrollHeight : 0
			}
		})
		return () => cancelAnimationFrame(frame)
	}, [open, tab, selecting])
	if (selecting && open)
		return (
			<SideStory
				key={play.run.runId}
				play={play}
				work={work}
				onBack={() => select(false)}
			/>
		)
	const groups = open && tab === 'self' ? recap(play.run) : []
	const present = open && tab === 'people' ? play.present : []
	const people = new Set(present)
	if (open && tab === 'people') {
		for (let i = beats.length - 1; i >= 0; i--) {
			const beat = beats[i]
			if (beat.characterId && !beat.me) people.add(beat.characterId)
			for (const id of beat.memo?.present ?? []) people.add(id)
		}
		if (me) people.delete(me)
		people.delete('me')
	}
	return (
		<Drawer
			open={open}
			title={t('回看与现状')}
			onClose={() => {
				if (!deletion) onClose()
			}}
			viewportRef={viewport}
			testId="story-panel"
			footer={
				tab === 'log' &&
				!!beats.length && (
					<Button onClick={() => select(true)}>{t('整理成番外')}</Button>
				)
			}
		>
			<div className={s.views}>
				<SegmentedTabs<Tab>
					size="sm"
					ariaLabel={t('回看与现状')}
					value={tab}
					onChange={(value) => {
						pick(undefined)
						setTab(value)
					}}
					items={[
						{ value: 'log', label: t('回看') },
						{ value: 'people', label: t('人物') },
						{ value: 'self', label: t('现状') },
						{ value: 'runs', label: t('走过的线') },
					]}
				/>
			</div>
			{tab === 'log' && (
				<ol className={s.log}>
					{beats.map((beat, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: 记录只在末尾增长
						<li key={i} data-me={beat.me}>
							{divergedAt === i && (
								<p className={s.fork}>{t('从这里开始和原作不同')}</p>
							)}
							{from?.beats === i && divergedAt !== i && (
								<p className={s.fork}>{t('从这里另走')}</p>
							)}
							<Button
								ref={picked === i ? selected : undefined}
								variant="unstyled"
								className={s.entry}
								aria-expanded={picked === i}
								onClick={() => pick(picked === i ? undefined : i)}
							>
								{(beat.name || beat.inner || beat.private) && (
									<strong>
										{[
											beatLabel(beat),
											beat.inner ? t('心声') : beat.private ? t('私下') : null,
										]
											.filter(Boolean)
											.join(' · ')}
									</strong>
								)}
								<span>{beat.text}</span>
							</Button>
							{picked === i && (
								<div className={s.rewind}>
									<Button size="sm" onClick={() => onBack(i)}>
										{beat.me ? t('另走一条，换一句说') : t('从这句之后另走')}
									</Button>
								</div>
							)}
							{beat.picture && pictureOf(beat.picture) && (
								<ZoomTile
									variant="scene"
									className={s.picture}
									src={window.novelive.resourceUrl(
										pictureOf(beat.picture)?.path ?? '',
									)}
									alt={t('这一幕的画')}
								/>
							)}
						</li>
					))}
				</ol>
			)}
			{tab === 'people' && (
				<ul className={s.people}>
					{[...people].map((id) => (
						<li key={id}>
							<Portrait asset={portraitOf(id)} />
							<Person
								name={play.nameOf(id)}
								known={play.relationOf(id)}
								present={present.includes(id)}
							/>
						</li>
					))}
					{!people.size && <li>{t('还没遇见谁。')}</li>}
				</ul>
			)}
			{tab === 'self' && (
				<div className={s.self}>
					{(memo.where || memo.goal || memo.self) && (
						<section>
							<h3>{t('眼下')}</h3>
							{memo.where && <p>{memo.where}</p>}
							{memo.goal && <p>{memo.goal}</p>}
							{memo.self && <p>{memo.self}</p>}
						</section>
					)}
					{!!Object.keys(memo.items).length && (
						<section>
							<h3>{t('随身')}</h3>
							{Object.entries(memo.items).map(([name, note]) => (
								<p key={name}>
									{name}
									{note && <small>{note}</small>}
								</p>
							))}
						</section>
					)}
					<section>
						<h3>{t('公开回顾')}</h3>
						{groups.map((group) => (
							<div key={group[0].id} className={s.moments}>
								{group.map((item) => (
									<Button
										key={item.id}
										variant="unstyled"
										className={s.entry}
										onClick={() => {
											pick(item.beat)
											setTab('log')
										}}
									>
										{item.label && <strong>{item.label}</strong>}
										<span>{item.text}</span>
										{item.pending && <small>{t('还没听说结果')}</small>}
									</Button>
								))}
							</div>
						))}
						{!groups.length && <p>{t('还没有可回顾的公开记录。')}</p>}
					</section>
					{play.diverged && play.nextChapter && (
						<Button onClick={onNextChapter}>
							{t('进入下一章')} · {play.nextChapter.title}
						</Button>
					)}
				</div>
			)}
			{tab === 'runs' && (
				<ul className={s.runs}>
					{routeTree(runs).map(({ run, label, parent, depth }) => (
						<li key={run.runId} data-depth={Math.min(depth, 3)}>
							<Button
								variant="unstyled"
								className={s.entry}
								ref={run.runId === play.run.runId ? activeRoute : undefined}
								aria-current={run.runId === play.run.runId || undefined}
								onClick={() => onSwitch(run.runId)}
							>
								<strong>
									{[
										t('路线 {{number}}', { number: label }),
										run.runId === play.run.runId && t('当前路线'),
										run.finished && t('这条线已结束'),
									]
										.filter(Boolean)
										.join(' · ')}
								</strong>
								{run.from && (
									<span>
										{[
											parent
												? t('从路线 {{number}} 分出', { number: parent })
												: t('原路线已删除'),
											run.from.beats
												? t('第 {{number}} 句之后', { number: run.from.beats })
												: t('从开头分出'),
										].join(' · ')}
									</span>
								)}
								<small>
									{[
										run.role.name,
										run.runId === play.run.runId
											? run.last
											: new Date(run.updatedAt).toLocaleString(i18n.language),
									]
										.filter(Boolean)
										.join(' · ')}
								</small>
							</Button>
							{run.runId !== play.run.runId && (
								<IconButton
									className={s.drop}
									icon={Trash2}
									size="sm"
									label={t('删除这条线')}
									onClick={(event) =>
										setDeletion({
											runId: run.runId,
											label,
											trigger: event.currentTarget,
										})
									}
								/>
							)}
						</li>
					))}
				</ul>
			)}
			<Modal
				open={!!deletion}
				size="confirm"
				title={t('删除路线 {{number}}？', { number: deletion?.label })}
				closeDisabled={removing}
				onClose={() => setDeletion(undefined)}
				footer={
					<>
						<Button
							ref={cancel}
							variant="ghost"
							disabled={removing}
							onClick={() => setDeletion(undefined)}
						>
							{t('取消')}
						</Button>
						<Button
							variant="danger"
							loading={removing}
							onClick={async () => {
								if (!deletion) return
								setRemoving(true)
								await onRemove(deletion.runId)
								setRemoving(false)
								setDeletion(undefined)
							}}
						>
							{t('删除这条线')}
						</Button>
					</>
				}
			>
				<p>{t('删除后无法恢复。其他路线会保留。')}</p>
			</Modal>
		</Drawer>
	)
}
