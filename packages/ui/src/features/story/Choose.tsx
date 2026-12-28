import type {
	StoryRole,
	StoryRunHead,
	StoryWorld,
} from '@novelive/creator/contract'
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
	BackLink,
	Button,
	EmptyState,
	FadeImage,
	ScrollArea,
	Skeleton,
	Textarea,
	TextInput,
} from '../../kit'
import { Portrait } from './Portrait'
import s from './story.module.css'

const recommended = 6
const pageSize = 9

export function Choose({
	world,
	last,
	onLeave,
	onResume,
	onStart,
}: {
	world?: StoryWorld
	last?: StoryRunHead
	onLeave: () => void
	onResume: (runId: string) => void
	onStart: (
		role: StoryRole,
		start: { chapterId: string; sceneId: string },
	) => void
}) {
	const { t } = useTranslation('story')
	const [picked, pick] = useState<string>()
	const [page, setPage] = useState(0)
	const [all, showAll] = useState(false)
	const [name, setName] = useState('')
	const [about, setAbout] = useState('')
	const paths = useMemo(
		() => new Map(world?.assets.map((a) => [a.id, a])),
		[world],
	)
	const portraitOf = (id: string) =>
		world?.assets.find(
			(a) => a.id.startsWith(`${id}/`) && a.id.endsWith('/neutral'),
		)
	const roles = world?.roles ?? []
	const own = picked === ''
	const role = own
		? undefined
		: (roles.find((r) => r.characterId === picked) ?? roles[0])
	const scenes = (world?.chapters ?? []).flatMap((c) =>
		c.scenes
			.filter((scene) =>
				role
					? (scene.cast[role.characterId] ?? 0) > 0
					: Object.keys(scene.cast).length,
			)
			.map((scene) => ({
				...scene,
				chapter: c,
				weight:
					(scene.heat ?? 0) * 3 +
					Math.min(9, role ? scene.cast[role.characterId] : 4) / 3,
			})),
	)
	const best = new Set(
		scenes
			.toSorted((a, b) => b.weight - a.weight)
			.slice(0, recommended)
			.map((scene) => scene.sceneId),
	)
	const shown = all ? scenes : scenes.filter((scene) => best.has(scene.sceneId))
	const groups = [...Map.groupBy(shown, (scene) => scene.chapter)]
	const url = (id?: string) => {
		const path = id && paths.get(id)?.path
		return path ? window.novelive.resourceUrl(path) : undefined
	}
	const backdrop = url(shown[0]?.background)
	const figure = role && portraitOf(role.characterId)
	const start = (chapterId: string, sceneId: string) =>
		onStart(
			role
				? { characterId: role.characterId, name: role.name }
				: {
						name: name.trim() || t('旅人'),
						...(about.trim() ? { about: about.trim() } : {}),
					},
			{ chapterId, sceneId },
		)
	return (
		<div className={s.choose}>
			<section className={s.who}>
				{backdrop && (
					<FadeImage
						key={backdrop}
						className={s.backdrop}
						src={backdrop}
						alt=""
					/>
				)}
				{figure && (
					<FadeImage
						key={figure.id}
						className={s.figure}
						data-small={(figure.stature ?? 1) < 0.5 || undefined}
						src={window.novelive.resourceUrl(figure.path)}
						alt={role?.name ?? ''}
					/>
				)}
				<BackLink className={s.back} label={t('返回')} onClick={onLeave} />
				<div className={s.identity}>
					<h1>{role?.name ?? (world && t('原作里没有的人'))}</h1>
					{own && (
						<div className={s.own}>
							<TextInput
								value={name}
								onChange={setName}
								maxLength={40}
								placeholder={t('名字')}
								aria-label={t('名字')}
							/>
							<Textarea
								value={about}
								onChange={setAbout}
								maxLength={600}
								maxRows={5}
								placeholder={t('是什么人，为什么会在这里')}
								aria-label={t('是什么人，为什么会在这里')}
							/>
						</div>
					)}
					<div className={s.faces} role="radiogroup" aria-label={t('你是谁')}>
						{page > 0 && (
							<Button
								variant="unstyled"
								className={s.face}
								aria-label={t('上一组人物')}
								onClick={() => setPage(page - 1)}
							>
								<ChevronLeft size={18} strokeWidth={1.8} aria-hidden="true" />
							</Button>
						)}
						{roles.slice(page * pageSize, (page + 1) * pageSize).map((r) => (
							<Button
								key={r.characterId}
								variant="unstyled"
								role="radio"
								aria-checked={r === role}
								aria-label={r.name}
								title={r.name}
								className={s.face}
								onClick={() => {
									pick(r.characterId)
									showAll(false)
								}}
							>
								{portraitOf(r.characterId) ? (
									<Portrait asset={portraitOf(r.characterId)} />
								) : (
									r.name.slice(0, 1)
								)}
							</Button>
						))}
						{(page + 1) * pageSize < roles.length && (
							<Button
								variant="unstyled"
								className={s.face}
								aria-label={t('下一组人物')}
								onClick={() => setPage(page + 1)}
							>
								<ChevronRight size={18} strokeWidth={1.8} aria-hidden="true" />
							</Button>
						)}
						{world && (
							<Button
								variant="unstyled"
								role="radio"
								aria-checked={own}
								aria-label={t('自己写一个')}
								title={t('自己写一个')}
								className={s.face}
								onClick={() => {
									pick('')
									showAll(false)
								}}
							>
								<Plus size={18} strokeWidth={1.8} aria-hidden="true" />
							</Button>
						)}
					</div>
				</div>
			</section>
			<section className={s.where}>
				<header className={s.lead}>
					<h2>{t('从哪里开始')}</h2>
					<p>
						{role
							? t('先照原作播放，轮到{{name}}开口时交给你。', {
									name: role.name,
								})
							: t('你会直接站在这一场里，原作的人都不认识你。')}
					</p>
				</header>
				{world && last && (
					<Button
						variant="unstyled"
						className={s.resume}
						data-testid="story-resume"
						onClick={() => onResume(last.runId)}
					>
						<span>
							<strong>{t('接着上次')}</strong>
							<small>
								{[
									last.role.name,
									last.title,
									last.finished ? t('这条线已结束') : last.last,
								]
									.filter(Boolean)
									.join(' · ')}
							</small>
						</span>
						<ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
					</Button>
				)}
				<ScrollArea className={s.sceneScroll}>
					{!world ? (
						<Skeleton />
					) : !scenes.length ? (
						<EmptyState
							placement="page"
							text={t('已发布的章节里还没有他的戏。')}
						/>
					) : (
						<div className={s.scenes}>
							{groups.map(([chapter, list]) => (
								<section key={chapter.chapterId}>
									<h3>{chapter.title}</h3>
									{list.map((scene) => (
										<Button
											key={scene.sceneId}
											variant="unstyled"
											className={s.scene}
											data-testid="story-scene"
											onClick={() => start(chapter.chapterId, scene.sceneId)}
										>
											<span className={s.thumb}>
												{url(scene.background) && (
													<FadeImage
														className={s.place}
														src={url(scene.background)}
														alt=""
													/>
												)}
												{scene.sprites.map((id, i) => {
													const src = url(id)
													return (
														src && (
															<img
																key={id}
																src={src}
																alt=""
																style={
																	{
																		'--at': `${((i + 0.5) / scene.sprites.length) * 100}%`,
																	} as React.CSSProperties
																}
															/>
														)
													)
												})}
											</span>
											<span className={s.about}>
												<strong>{scene.title}</strong>
												<small>{scene.hook && scene.hook}</small>
											</span>
											<span className={s.go}>{t('从这里开始')}</span>
										</Button>
									))}
								</section>
							))}
							{scenes.length > recommended && (
								<Button variant="ghost" size="sm" onClick={() => showAll(!all)}>
									{all
										? t('只看推荐的开局')
										: t('看全部 {{count}} 场', { count: scenes.length })}
								</Button>
							)}
						</div>
					)}
				</ScrollArea>
			</section>
		</div>
	)
}
