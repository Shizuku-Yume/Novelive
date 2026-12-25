import type { CommandOutput } from '@novelive/creator/contract'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { Button, Checkbox, Dialog, Textarea } from '../../kit'
import { useSessions } from '../sessions'
import { type Board, type Chapter, call } from './api'
import s from './Studio.module.css'
export type Destination = { title: string } & (
	| { type: 'stage'; stage: Board['stages'][number] }
	| { type: 'redo' | 'redraw'; row?: Chapter }
)
export function StudioDialog({
	target,
	board,
	close,
}: {
	target: Destination
	board: Board
	close: () => void
}) {
	const { t } = useTranslation('studio')
	const { open } = useSessions()
	const { workId } = board.overview
	const [error, setError] = useState<string>()
	const [busy, setBusy] = useState(false)
	const [preview, setPreview] = useState<CommandOutput<'crew.rework.preview'>>()
	const [text, setText] = useState('')
	const [selected, setSelected] = useState(
		'row' in target && target.row ? [target.row.chapterId] : [],
	)
	async function submit() {
		setBusy(true)
		setError(undefined)
		try {
			if (target.type === 'redo' || target.type === 'redraw') {
				const actionKind =
					target.type === 'redo'
						? ('redo_chapter' as const)
						: ('redraw_chapter_assets' as const)
				const reason =
					text.trim() ||
					target.title +
						' · ' +
						board.rows
							.filter((row) => selected.includes(row.chapterId))
							.map((row) => row.title)
							.join(' / ')
				const plan = { workId, actionKind, reason, targets: selected }
				if (!preview) {
					setPreview(await call('crew.rework.preview', plan))
					return
				}
				const proposal = await call('crew.rework.propose', {
					...plan,
					previewRef: preview.previewRef,
				})
				open({
					workId,
					role: 'producer',
					proposalId: proposal.proposalId,
					batchId: proposal.batchId,
				})
			}
			close()
		} catch (reason) {
			setError(humanizeError(reason).message)
		} finally {
			setBusy(false)
		}
	}
	const rework = target.type === 'redo' || target.type === 'redraw'
	const rows = rework && target.row ? [target.row] : board.rows
	return (
		<Dialog
			open
			onClose={close}
			closeDisabled={busy}
			testId="studio-detail"
			title={target.title}
			footer={
				rework && (
					<Button
						variant="primary"
						disabled={busy || !selected.length}
						onClick={() => void submit()}
					>
						{preview ? t('提交提案') : t('预览影响')}
					</Button>
				)
			}
		>
			<div className={s.stack}>
				{error && (
					<span className={s.warning} role="alert">
						{error}
					</span>
				)}
				{target.type === 'stage' && (
					<>
						<strong>
							{t('成果 {{count}} 项', { count: target.stage.results.length })}
						</strong>
						{target.stage.results.map((result) => (
							<span key={result.kind + result.id}>
								{board.rows.find(
									(row) => row.chapterId === (result.chapterId ?? result.id),
								)?.title ?? board.overview.title}
							</span>
						))}
						<Button
							onClick={() => {
								open({
									workId,
									role: 'producer',
									page: { workId, view: target.stage.stepId },
								})
								close()
							}}
						>
							{t('与制片讨论')}
						</Button>
					</>
				)}
				{rework &&
					rows.map((row) => (
						<Checkbox
							key={row.chapterId}
							label={row.title}
							checked={selected.includes(row.chapterId)}
							disabled={busy || !!preview}
							onChange={(checked) =>
								setSelected((previous) =>
									checked
										? [...previous, row.chapterId]
										: previous.filter((id) => id !== row.chapterId),
								)
							}
						/>
					))}
				{rework && (
					<Textarea
						value={text}
						onChange={setText}
						disabled={busy || !!preview}
						placeholder={t('补充要求')}
					/>
				)}
				{preview && (
					<p data-testid="rework-preview">
						{t('目标 {{count}} 项，后续影响 {{impact}} 项。', {
							count: preview.frozenTargets.length,
							impact: preview.impact.length,
						})}
					</p>
				)}
			</div>
		</Dialog>
	)
}
