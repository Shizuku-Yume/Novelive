import {
	BookOpen,
	Check,
	FastForward,
	LibraryBig,
	LogOut,
	Play,
	RotateCcw,
} from 'lucide-react'
import { msg, scoped } from '../../../i18n'
import { Button, ProgressMeter } from '../../../kit'
import { chapterPhaseFraction } from '../../playback'
import type { PlaytestApproval } from '../PlayActions'
import type { ControlChapter, PlayerControlsProps } from './control-types'
import { renderIcon } from './QuickBar'

const t = scoped('player')

const progressWords = new Set<string>([
	msg('制作中'),
	msg('写作'),
	msg('审稿'),
	msg('演出'),
	msg('出图'),
	msg('等待'),
	msg('完成'),
	msg('已发布'),
])

export function progressText(progress?: string) {
	return progress
		?.split(' · ')
		.map((part) => (progressWords.has(part) ? t(part) : t('等待')))
		.join(' · ')
}

// 让 Tab 从结尾动作开始；不要把翻页时仍按住的回车交给重播按钮。
function focusEnding(title: HTMLHeadingElement | null) {
	title?.focus({ focusVisible: false })
}

export function EndOverlays({
	approval,
	onDraftEnd,
	waiting,
	awaitingClick,
	nextChapter,
	ended,
	reread,
	screen,
	auto,
	skipRead,
	onResume,
	exit,
	onLibrary,
	complete,
	storyLink,
	onReplay,
}: {
	approval?: PlaytestApproval
	onDraftEnd?: () => void
	waiting?: ControlChapter
	awaitingClick: boolean
	nextChapter?: ControlChapter
	ended: boolean
	reread: boolean
	screen: unknown
	auto: boolean
	skipRead: boolean
	onResume(): void
	exit?: PlayerControlsProps['exit']
	onLibrary(): void
	complete: boolean
	storyLink?: PlayerControlsProps['storyLink']
	onReplay(): void
}) {
	if (ended && onDraftEnd) {
		if (screen) return null
		return (
			<div className="play-end-overlay" role="status">
				<div className="play-end-card play-end-card-center">
					<h3 className="play-end-headline">{t('草稿试玩结束')}</h3>
					<p className="play-end-note">
						{t('修改尚未应用。请回到剧本处理草稿后，再试玩正式版本。')}
					</p>
					<div className="play-end-actions">
						<Button variant="primary" onClick={onDraftEnd}>
							{t('去剧本修改')}
						</Button>
						<Button icon={RotateCcw} onClick={onReplay}>
							{t('重新播放')}
						</Button>
					</div>
				</div>
			</div>
		)
	}
	if (ended && approval) {
		if (screen) return null
		return (
			<div className="play-end-overlay" role="status">
				<div className="play-end-card play-end-card-center">
					{waiting && <span className="play-end-label">{t('本章结束')}</span>}
					<h3 className="play-end-headline">
						{waiting
							? t('下一章 · {{title}}', { title: waiting.title })
							: t('本章结束')}
					</h3>
					{waiting && (
						<p className="play-end-note">
							{t('确认本章后，制作组会继续制作下一章。')}
						</p>
					)}
					<div className="play-end-actions">
						<Button
							variant="primary"
							icon={Check}
							loading={approval.saving}
							onClick={approval.approve}
						>
							{t('确认本章')}
						</Button>
						<Button variant="secondary" icon={RotateCcw} onClick={onReplay}>
							{t('重新播放')}
						</Button>
					</div>
				</div>
			</div>
		)
	}
	if (complete) {
		if (screen) return null
		return (
			<div className="play-end-overlay play-finale">
				<div className="play-finale-strip">
					<h3 ref={focusEnding} tabIndex={-1}>
						{t('全书完')}
					</h3>
					<div className="play-finale-actions">
						<Button variant="ghost" icon={RotateCcw} onClick={onReplay}>
							{t('重新播放')}
						</Button>
						<Button variant="ghost" icon={LibraryBig} onClick={onLibrary}>
							{t('回到书库')}
						</Button>
						{storyLink}
					</div>
				</div>
			</div>
		)
	}
	const waitProgress = waiting
		? chapterPhaseFraction(waiting.progress.split(' · '))
		: undefined
	const finale = exit ?? { label: t('返回书库'), run: onLibrary }
	return (
		<>
			{waiting && (
				<div className="play-end-overlay" role="status">
					<div className="play-end-card play-chapter-wait">
						<span className="play-end-label">{t('本章结束')}</span>
						<h3 className="play-end-headline">
							{t('下一章 · {{title}}', { title: waiting.title })}
						</h3>
						{waiting.progress.includes(msg('等待')) &&
						!waiting.progress.includes(msg('制作中')) ? (
							<p className="play-end-note">
								{progressText(waiting.progress)} · {t('做完会自动载入开头')}
							</p>
						) : (
							<div className="play-end-progress">
								<ProgressMeter value={waitProgress} active />
								<p className="play-end-note">
									{progressText(waiting.progress)} · {t('做完会自动载入开头')}
								</p>
							</div>
						)}
					</div>
				</div>
			)}
			{!waiting && awaitingClick && (
				<div className="play-end-overlay" role="status">
					<div className="play-end-card play-end-card-click">
						<span className="play-end-label">{t('已载入开头')}</span>
						{nextChapter && (
							<h3 className="play-end-headline">
								{t('「{{title}}」', { title: nextChapter.title })}
							</h3>
						)}
						<Button
							className="play-action"
							variant="primary"
							icon={Play}
							onClick={onResume}
						>
							{t('下一章已就绪，点击开始')}
						</Button>
					</div>
				</div>
			)}
			{ended &&
				!waiting &&
				!awaitingClick &&
				!screen &&
				!nextChapter?.published && (
					<div className="play-end-overlay" role="status">
						<div className="play-end-card play-end-card-center">
							<span className="play-end-icon">
								<BookOpen size={22} strokeWidth={1.8} aria-hidden="true" />
							</span>
							<h3 className="play-end-headline">
								{reread ? t('重看结束') : t('已读到最新进度')}
							</h3>
							<div className="play-end-actions">
								<Button
									className="play-action"
									variant="primary"
									icon={exit ? LogOut : LibraryBig}
									onClick={finale.run}
								>
									{finale.label}
								</Button>
								<Button
									className="play-action"
									variant="secondary"
									icon={RotateCcw}
									onClick={onReplay}
								>
									{t('重新播放')}
								</Button>
							</div>
						</div>
					</div>
				)}
			{!screen && (auto || skipRead) && (
				<div className="play-play-indicator" aria-hidden="true">
					{renderIcon(skipRead ? FastForward : Play, 15)}
					{skipRead ? t('跳过中') : t('自动')}
				</div>
			)}
		</>
	)
}
