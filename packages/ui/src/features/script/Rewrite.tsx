import type { DraftContent } from '@novelive/creator/contract'
import { Check, Sparkles } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { Button, Checkbox, Drawer, ErrorNotice, Textarea } from '../../kit'
import { call } from '../source'
import { RenderText } from './Apply'
import { type Editor, type Pending, pending, type Scene } from './document'
import s from './Script.module.css'

export function Rewrite({
	editor,
	initialPick,
	scene,
	items,
	replace,
	close,
	adopt,
}: {
	editor: Editor
	initialPick?: string
	scene: Scene
	items: Pending[]
	replace: (items: Pending[]) => void
	close: () => void
	adopt: (pick: NonNullable<DraftContent['rewrite']>) => Promise<void>
}) {
	const { t } = useTranslation('script')
	const [instruction, setInstruction] = useState('')
	const [error, setError] = useState<string>()
	const [working, setWorking] = useState(false)
	const cancel = useRef<() => void>(undefined)
	const [picked, setPicked] = useState(new Set<string>())
	const [id, changeId] = useState<string | undefined>(initialPick)
	const { workId, chapterId, revision } = editor.chapter
	const { sceneId, sourceIds } = scene
	const at = { workId, chapterId }
	const choices = items.filter(
		(p): p is Extract<Pending, { kind: 'rewrite' }> =>
			p.kind === 'rewrite' && p.sceneId === sceneId,
	)
	const active = choices.find((p) => p.pendingId === id) ?? choices[0]
	function run(fn: () => Promise<void>) {
		setWorking(true)
		setError(undefined)
		void fn()
			.catch((reason) => setError(humanizeError(reason).message))
			.finally(() => {
				setWorking(false)
				cancel.current = undefined
			})
	}
	async function submit() {
		const job = window.novelive.call('editor.rewriteScene', {
			...at,
			sceneId,
			sourceIds,
			instruction: instruction.trim(),
			expectedRevision: revision,
		})
		cancel.current = () => job.cancel()
		const result = await job.promise
		const rows = await pending(at)
		const match = rows.find(
			(row) =>
				row.kind === 'rewrite' && row.proposal.proposalId === result.proposalId,
		)
		if (!match) throw new Error('Missing proposal')
		replace(rows)
		changeId(match.pendingId)
		setPicked(new Set())
	}
	async function discard() {
		if (
			!(
				await call('editor.discardPending', {
					workId,
					pendingId: active.pendingId,
				})
			).discarded
		)
			throw new Error('Missing pending rewrite')
		replace(await pending(at))
		setPicked(new Set())
		changeId(undefined)
		close()
	}
	return (
		<Drawer
			open
			mode="inline"
			title={active ? t('改写对照') : t('改写本场')}
			subtitle={scene.title}
			onClose={() => {
				if (!working) close()
			}}
			testId="rewrite"
			className={s.rewriteDrawer}
			footer={
				<div className={s.tools}>
					{working ? (
						<Button
							size="sm"
							disabled={!cancel.current}
							onClick={() => cancel.current?.()}
						>
							{t('停止生成')}
						</Button>
					) : active ? (
						<>
							<Button size="sm" variant="ghost" onClick={() => run(discard)}>
								{t('放弃结果')}
							</Button>
							<Button size="sm" onClick={close}>
								{t('稍后处理')}
							</Button>
							<Button
								size="sm"
								variant="primary"
								icon={Check}
								disabled={!picked.size}
								onClick={() =>
									run(() =>
										adopt({
											sceneId,
											itemId: active.pendingId,
											hunkIds: [...picked],
											sourceIds,
										}),
									)
								}
							>
								{t('采用所选差异')}
							</Button>
						</>
					) : (
						<Button
							size="sm"
							variant="primary"
							icon={Sparkles}
							disabled={!instruction.trim()}
							onClick={() => run(submit)}
						>
							{t('交给编剧')}
						</Button>
					)}
				</div>
			}
		>
			<div className={s.stack}>
				{error && <ErrorNotice error={{ message: error }} />}
				{active ? (
					<>
						{choices.length > 1 && (
							<div className={s.tools}>
								{choices.map((item) => (
									<Button
										key={item.pendingId}
										size="sm"
										variant={
											item.pendingId === active.pendingId
												? 'secondary'
												: 'ghost'
										}
										onClick={() => {
											changeId(item.pendingId)
											setPicked(new Set())
										}}
									>
										{item.instruction}
									</Button>
								))}
							</div>
						)}
						<p className={s.muted}>{active.instruction}</p>
						{active.proposal.hunks.map((h, i) => (
							<div className={s.diffPair} key={h.id}>
								<Checkbox
									checked={picked.has(h.id)}
									label={t('差异 {{n}}', { n: i + 1 })}
									onChange={(checked) => {
										const next = new Set(picked)
										if (checked) next.add(h.id)
										else next.delete(h.id)
										setPicked(next)
									}}
								/>
								<div className={s.diff}>
									<span>{t('原稿')}</span>
									<div className={s.diffLines}>
										<RenderText editor={editor} text={h.before.join('\n')} />
									</div>
								</div>
								<div className={s.diff}>
									<span>{t('改写')}</span>
									<div className={s.diffLines}>
										<RenderText editor={editor} text={h.after.join('\n')} />
									</div>
								</div>
							</div>
						))}
					</>
				) : (
					<>
						<p className={s.muted}>
							{editor.chapter.paragraphs
								.filter((p) => sourceIds.includes(p.id))
								.map((p) => p.text)
								.join('\n')}
						</p>
						<Textarea
							rows={4}
							aria-label={t('改写要求')}
							value={instruction}
							onChange={setInstruction}
							placeholder={t('告诉编剧想保留什么、改动什么。')}
						/>
					</>
				)}
			</div>
		</Drawer>
	)
}
