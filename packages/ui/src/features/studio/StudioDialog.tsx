import type {
	CommandOutput,
	CrewItem,
	MaskedConfig,
	WorkSettingsV2Patch,
} from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import { Button, ButtonLink, Checkbox, Dialog, Textarea } from '../../kit'
import { useSessions } from '../sessions'
import { configErrorLabel, RequirementsField } from '../settings'
import { type Board, type Chapter, call } from './api'
import s from './Studio.module.css'
export type Destination = { title: string } & (
	| { type: 'stage'; stage: Board['stages'][number] }
	| { type: 'need'; item: CrewItem }
	| { type: 'retry'; failed: Chapter[] }
	| { type: 'redo' | 'redraw'; row?: Chapter }
	| { type: 'settings' }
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
	const { workId, controls } = board.overview
	const [error, setError] = useState<string>()
	const [busy, setBusy] = useState(false)
	const [settings, setSettings] = useState<{
		work: CommandOutput<'workSettings.get'>
		config: MaskedConfig
	}>()
	const [draft, setDraft] = useState<WorkSettingsV2Patch>({})
	const [preview, setPreview] = useState<CommandOutput<'crew.rework.preview'>>()
	const [text, setText] = useState('')
	const [selected, setSelected] = useState(
		'row' in target && target.row ? [target.row.chapterId] : [],
	)
	useEffect(() => {
		if (target.type !== 'settings') return
		let active = true
		void Promise.all([
			call('workSettings.get', { workId }),
			call('config.get', {}),
		]).then(
			([work, config]) => {
				if (!active) return
				if ('configError' in config)
					setError(configErrorLabel(config.configError.reason))
				else setSettings({ work, config })
			},
			(error) => {
				if (active) setError(humanizeError(error).message)
			},
		)
		return () => {
			active = false
		}
	}, [target.type, workId])
	async function submit() {
		setBusy(true)
		setError(undefined)
		try {
			if (target.type === 'settings' && settings)
				await call('workSettings.save', {
					workId,
					revision: settings.work.revision,
					patch: draft,
				})
			if (target.type === 'retry') {
				for (const chapterId of selected) {
					await call('workflow.chapter.retry', {
						workId,
						chapterId,
						startProduction: !controls.stopped && !controls.resumeRequired,
					})
					setSelected((old) => old.filter((id) => id !== chapterId))
				}
			}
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
	const rows =
		target.type === 'retry'
			? target.failed
			: rework && target.row
				? [target.row]
				: board.rows
	return (
		<Dialog
			open
			onClose={close}
			closeDisabled={busy}
			testId="studio-detail"
			title={target.title}
			footer={
				(rework || target.type === 'retry' || target.type === 'settings') && (
					<Button
						variant="primary"
						disabled={
							busy ||
							(target.type === 'settings'
								? !settings || !Object.keys(draft).length
								: !selected.length)
						}
						onClick={() => void submit()}
					>
						{rework
							? preview
								? t('提交提案')
								: t('预览影响')
							: target.type === 'retry'
								? t('重试所选章节')
								: t('保存')}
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
				{target.type === 'settings' && (
					<>
						<ButtonLink to="/work-settings">{t('完整作品设置')}</ButtonLink>
						{settings && (
							<RequirementsField
								{...settings}
								label={t('改编要求')}
								draft={draft}
								set={setDraft}
							/>
						)}
					</>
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
				{target.type === 'need' && (
					<>
						<p>{display(target.item.impact)}</p>
						<Button
							onClick={() => {
								const item = target.item
								open({
									workId,
									role:
										item.ownerRoute.role ??
										(item.failedAttemptId ? 'painter' : 'producer'),
									item,
									page: item.ownerRoute,
									focus: item.ownerRoute.focus,
									anchorKind: item.ownerRoute.anchorKind,
									anchorId: item.ownerRoute.anchorId,
								})
								close()
							}}
						>
							{t('查看会话')}
						</Button>
					</>
				)}
				{(rework || target.type === 'retry') &&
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
