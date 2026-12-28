import { useTranslation } from 'react-i18next'
import {
	Button,
	ErrorNotice,
	Pane,
	ReadingColumn,
	WorkbenchPage,
} from '../../kit'
import {
	type Editor,
	formLabel,
	type Line,
	lineText,
	plain,
	type Scene,
	speakerLabel,
} from './document'
import s from './Script.module.css'

export function ConflictView({
	editor,
	base,
	current,
	draft,
	busy,
	error,
	onBack,
	onUseCurrent,
	onRebaseDraft,
}: {
	editor: Editor
	base: Scene[]
	current: Scene[]
	draft: Scene[]
	busy: boolean
	error?: string
	onBack: () => void
	onUseCurrent: () => void
	onRebaseDraft: () => void
}) {
	const { t } = useTranslation('script')
	const sceneIds = Array.from(
		new Set([
			...base.map((sc) => sc.sceneId),
			...current.map((sc) => sc.sceneId),
			...draft.map((sc) => sc.sceneId),
		]),
	)
	function renderLineRow(line?: Line) {
		if (!line) return <span className={s.muted}>{t('无')}</span>
		const speaker =
			(line.form && formLabel(line.form, t)) ||
			speakerLabel(line, editor.speakerNames[line.speaker]) ||
			(line.kind === 'wait'
				? t('停顿')
				: line.kind === 'caption'
					? t('字幕')
					: t('旁白'))
		return (
			<div className={s.diffLine}>
				<strong>{speaker}</strong> {plain(line.body)}
			</div>
		)
	}

	return (
		<WorkbenchPage
			title={t('正式稿已变化')}
			context={editor.chapter.title}
			onBack={busy ? undefined : onBack}
			testId="script-conflict"
			actions={
				<div className={s.actions}>
					<Button size="sm" disabled={busy} onClick={onUseCurrent}>
						{t('改用现稿')}
					</Button>
					<Button
						size="sm"
						variant="primary"
						loading={busy}
						onClick={onRebaseDraft}
					>
						{t('以现稿为基准保留草稿')}
					</Button>
				</div>
			}
		>
			<Pane>
				<ReadingColumn width={820}>
					{error && <ErrorNotice error={{ message: error }} />}
					<h2 className={s.title}>{t('逐行对照')}</h2>
					{sceneIds.map((sid, idx) => {
						const bScene = base.find((sc) => sc.sceneId === sid)
						const cScene = current.find((sc) => sc.sceneId === sid)
						const dScene = draft.find((sc) => sc.sceneId === sid)
						const title =
							cScene?.title ?? dScene?.title ?? bScene?.title ?? t('场次')
						const lineIds = Array.from(
							new Set([
								...(bScene?.lines.map((l) => l.id) ?? []),
								...(cScene?.lines.map((l) => l.id) ?? []),
								...(dScene?.lines.map((l) => l.id) ?? []),
							]),
						)
						const changedIds = lineIds.filter((lid) => {
							const bLine = bScene?.lines.find((l) => l.id === lid)
							const cLine = cScene?.lines.find((l) => l.id === lid)
							const dLine = dScene?.lines.find((l) => l.id === lid)
							const bText = bLine ? lineText(bLine) : ''
							const cText = cLine ? lineText(cLine) : ''
							const dText = dLine ? lineText(dLine) : ''
							return bText !== cText || bText !== dText || cText !== dText
						})
						if (!changedIds.length) return null
						return (
							<section key={sid} className={s.block}>
								<div className={s.diffSceneHead}>
									<h3>
										{t('第 {{n}} 场', { n: idx + 1 })} · {title}
									</h3>
								</div>
								<div className={s.diffList}>
									{changedIds.map((lid) => {
										const bLine = bScene?.lines.find((l) => l.id === lid)
										const cLine = cScene?.lines.find((l) => l.id === lid)
										const dLine = dScene?.lines.find((l) => l.id === lid)
										return (
											<div key={lid} className={s.diffPair}>
												<div className={s.diff} data-kind="base">
													<span>{t('本次基准')}</span>
													<div className={s.diffLines}>
														{renderLineRow(bLine)}
													</div>
												</div>
												<div className={s.diff} data-kind="before">
													<span>{t('现稿')}</span>
													<div className={s.diffLines}>
														{renderLineRow(cLine)}
													</div>
												</div>
												<div className={s.diff} data-kind="after">
													<span>{t('草稿')}</span>
													<div className={s.diffLines}>
														{renderLineRow(dLine)}
													</div>
												</div>
											</div>
										)
									})}
								</div>
							</section>
						)
					})}
				</ReadingColumn>
			</Pane>
		</WorkbenchPage>
	)
}
