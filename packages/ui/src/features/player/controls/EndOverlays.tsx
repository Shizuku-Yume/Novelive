import {
	BookOpen,
	FastForward,
	LibraryBig,
	LogOut,
	Play,
	RotateCcw,
} from 'lucide-react'
import { msg, scoped } from '../../../i18n'
import { Button, ProgressMeter } from '../../../kit'
import type { ControlChapter } from './control-types'
import { chapterPhaseFraction } from './controller'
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

export function EndOverlays({
	waiting,
	awaitingClick,
	nextChapter,
	ended,
	reread,
	screen,
	auto,
	skipRead,
	onResume,
	onWorkPage,
	onLibrary,
	onReplayChapter,
}: {
	waiting?: ControlChapter
	awaitingClick: boolean
	nextChapter?: ControlChapter
	ended: boolean
	reread: boolean
	screen: unknown
	auto: boolean
	skipRead: boolean
	onResume(): void
	onWorkPage?: () => void
	onLibrary?: () => void
	onReplayChapter?: () => void
}) {
	const waitProgress = waiting
		? chapterPhaseFraction(waiting.progress.split(' · '))
		: undefined
	const finalePrimary = onWorkPage
		? { label: t('返回作品页'), action: onWorkPage }
		: onLibrary
			? { label: t('返回书库'), action: onLibrary }
			: null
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
								{finalePrimary && (
									<Button
										className="play-action"
										variant="primary"
										icon={onWorkPage ? LogOut : LibraryBig}
										onClick={finalePrimary.action}
									>
										{finalePrimary.label}
									</Button>
								)}
								<Button
									className="play-action"
									variant="secondary"
									icon={RotateCcw}
									onClick={() => onReplayChapter?.()}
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
