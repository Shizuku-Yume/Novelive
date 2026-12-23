import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useJob } from '../../hooks/useJob'
import { scoped } from '../../i18n'
import {
	Button,
	ImageLightbox,
	StatusWord,
	Tile,
	type TileStripAspect,
	ZoomTile,
} from '../../kit'
import s from './Candidates.module.css'
import type { Candidate } from './candidates'
import { DiscardCandidate } from './DiscardCandidate'

const t = scoped('candidates')
export function candidateLabel(c: Candidate) {
	switch (c.state) {
		case 'pending':
			return t('待选')
		case 'adopted':
			return t('已采用')
		case 'rejected':
			if (/^技术检查：/u.test(c.reason ?? '')) return t('技术检查未过')
			if (/^用户放弃/u.test(c.reason ?? '')) return t('已放弃')
			return c.reason?.trim() ? t('审核退回') : t('未采用')
	}
}
export function labelCandidate(c: Candidate) {
	return t('候选 {{n}}', { n: c.number })
}
export function CandidateList({
	workId,
	assetId,
	rows,
	afterWrite,
	redraw,
	testId,
	selectedId,
	onPick,
	tileTestId,
	stripAspect,
	large,
	aside,
	showActions = true,
}: {
	workId: string
	assetId: string
	rows: Candidate[]
	afterWrite: () => void | Promise<void>
	redraw?: (candidate: Candidate) => void
	testId?: string
	selectedId?: string
	onPick?: (id: string) => void
	tileTestId?: string
	stripAspect?: TileStripAspect
	/** 大图：立绘竖版，场景横版；缺省为小条。 */
	large?: 'portrait' | 'scene'
	/** 排在候选旁边的对照，如正在用的那张。 */
	aside?: ReactNode
	showActions?: boolean
}) {
	const { t } = useTranslation('candidates')
	const [picked, pick] = useState<string>()
	const [preview, setPreview] = useState(false)
	const SourceTile = onPick ? Tile : ZoomTile
	const chosen =
		rows.find((c) => c.candidateId === (onPick ? selectedId : picked)) ??
		(onPick ? undefined : (rows.find((c) => c.state === 'adopted') ?? rows[0]))
	if (!rows.length) return null
	return (
		<div className={s.list} data-testid={testId}>
			<div className={s.lineup}>
				{rows.map((c) => {
					const state = candidateLabel(c)
					const name = labelCandidate(c)
					return (
						<SourceTile
							key={c.candidateId}
							variant={large ?? 'strip'}
							stripAspect={stripAspect}
							fit="contain"
							src={c.cachePath && window.novelive.resourceUrl(c.cachePath)}
							testId={tileTestId}
							alt={name}
							ariaLabel={name}
							selected={rows.length > 1 && chosen === c}
							onClick={() =>
								onPick ? onPick(c.candidateId) : pick(c.candidateId)
							}
							caption={
								<div>
									{name} ·{' '}
									<StatusWord
										tone={
											c.state === 'adopted'
												? 'success'
												: c.state === 'rejected'
													? 'warning'
													: 'neutral'
										}
									>
										{state}
									</StatusWord>
									{c.reason && <div className={s.reason}>{c.reason}</div>}
								</div>
							}
						/>
					)
				})}
				{aside}
			</div>
			{chosen && showActions && (
				<div className={s.lineup}>
					{onPick && chosen.cachePath && (
						<>
							<Button onClick={() => setPreview(true)}>
								{t('查看大图', { ns: 'kit' })}
							</Button>
							<ImageLightbox
								open={preview}
								src={window.novelive.resourceUrl(chosen.cachePath)}
								alt={labelCandidate(chosen)}
								onClose={() => setPreview(false)}
							/>
						</>
					)}
					<CandidateActions
						workId={workId}
						assetId={assetId}
						candidate={chosen}
						primary={Boolean(large) && chosen.state === 'pending'}
						afterWrite={afterWrite}
						redraw={redraw}
					/>
				</div>
			)}
		</div>
	)
}

export function CandidateActions({
	workId,
	assetId,
	candidate,
	afterWrite,
	adopt,
	redraw,
	disabled,
	primary,
}: {
	workId: string
	assetId: string
	candidate: Candidate
	afterWrite: () => void | Promise<void>
	/** Replaces the plain adoption when the page resolves a bound failure. */
	adopt?: (c: Candidate) => Promise<void>
	redraw?: (c: Candidate) => void
	disabled?: boolean
	/** 这一页最该点的就是采用。 */
	primary?: boolean
}) {
	const { t } = useTranslation('candidates')
	const { run, busy } = useJob()
	return (
		<>
			<Button
				variant={primary ? 'primary' : 'secondary'}
				disabled={
					disabled ||
					busy ||
					!candidate.cachePath ||
					candidate.state === 'adopted'
				}
				onClick={() =>
					void run(async () => {
						if (adopt) return adopt(candidate)
						const result = await window.novelive.call(
							'bibleAssets.adoptCandidate',
							{
								workId,
								assetId,
								candidateId: candidate.candidateId,
								targetRevision: candidate.targetRevision,
							},
						).promise
						if (!('currentContent' in result))
							throw new Error(t('已有其他处理，请核对最新结果'))
						await afterWrite()
					})
				}
			>
				{t('采用这张')}
			</Button>
			{redraw && (
				<Button
					disabled={disabled || busy || !candidate.cachePath}
					onClick={() => redraw(candidate)}
				>
					{t('按我的意见重画')}
				</Button>
			)}
			<DiscardCandidate
				workId={workId}
				assetId={assetId}
				candidate={candidate}
				afterWrite={afterWrite}
				disabled={disabled || busy || !candidate.cachePath}
			/>
		</>
	)
}
