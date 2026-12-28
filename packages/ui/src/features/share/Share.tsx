import type { ShareProgress } from '@novelive/creator/contract'
import { Download, FolderOpen, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import {
	Button,
	Card,
	Checkbox,
	EmptyState,
	ErrorNotice,
	IconButton,
	KvRow,
	ProgressMeter,
	ScrollArea,
	SegmentedTabs,
	Skeleton,
	StandardPage,
	TextInput,
} from '../../kit'
import type { LibrarySelection } from '../library'
import {
	choose,
	desktop,
	inspect,
	type Preview,
	reveal,
	type Scope,
	type Warning,
	write,
} from './api'
import { Manifest } from './Manifest'
import { Nameplates } from './Nameplates'
import s from './Share.module.css'

type Props = {
	selectedWork?: LibrarySelection
	onSelectWork: (w: LibrarySelection) => void
}
export function Share({ selectedWork, onSelectWork }: Props) {
	return !selectedWork || selectedWork.imported ? (
		<Navigate to="/" replace />
	) : (
		<Export
			key={selectedWork.workId}
			workId={selectedWork.workId}
			select={onSelectWork}
		/>
	)
}
function Export({
	workId,
	select,
}: {
	workId: string
	select: Props['onSelectWork']
}) {
	const { t } = useTranslation('share')
	const navigate = useNavigate()
	const origin = useLocation().state?.from
	const [scope, changeScope] = useState<Scope>('work')
	const [includeSource, include] = useState(false)
	const [preview, show] = useState<Preview>()
	const [generation, reload] = useState(0)
	const [destination, path] = useState('')
	const [busy, start] = useState('')
	const [unifying, setUnifying] = useState(false)
	const options = useRef<HTMLHeadingElement>(null)
	const [progress, update] = useState<ShareProgress>()
	const [failure, fail] = useState<string>()
	const [cancelled, setCancelled] = useState(false)
	const [result, finish] = useState<Awaited<ReturnType<typeof write>>>()
	const host = desktop()
	const explain = useCallback(
		(error: unknown) => {
			if (typeof error === 'object' && error && 'code' in error) {
				switch (error.code) {
					case 'stale_export':
						return t('作品版本已变化，请刷新清单。')
					case 'write_failed':
					case 'corrupt_package':
					case 'internal':
						if ('message' in error && typeof error.message === 'string')
							return error.message
						break
					case 'invalid_selection':
						return t('无法导出所选范围，请检查工程内容。')
				}
			}
			return humanizeError(error).message
		},
		[t],
	)
	useEffect(() => {
		let live = true
		void generation
		show(undefined)
		setCancelled(false)
		fail(undefined)
		finish(undefined)
		if (host)
			void inspect(workId, scope, includeSource).then(
				(p) => {
					if (live) show(p)
				},
				(e) => {
					if (live) fail(explain(e))
				},
			)
		return () => {
			live = false
		}
	}, [workId, scope, includeSource, generation, host, explain])
	function visit(w: Warning) {
		const book = preview?.library.find((b) => b.workId === w.workId)
		if (!book) {
			fail(t('找不到对应作品，请刷新清单。'))
			return
		}
		select(book)
		if (w.assetId) navigate('/redraw', { state: { assetId: w.assetId } })
		else navigate('/studio', { state: { chapterId: w.chapterId } })
	}
	async function pick() {
		const title = preview?.library.find((b) => b.workId === workId)?.title ?? ''
		const next = await choose(title)
		if (next) path(next)
		return next
	}
	async function run() {
		if (!preview) return
		const target = destination || (await pick())
		if (!target) return
		const id = crypto.randomUUID()
		start(id)
		setCancelled(false)
		fail(undefined)
		update(undefined)
		try {
			finish(await write(preview.manifest.manifestId, target, id, update))
		} catch (error) {
			if (typeof error === 'object' && error && 'code' in error) {
				if (error.code === 'cancelled') return setCancelled(true)
				if (error.code === 'stale_export') show(undefined)
			}
			fail(explain(error))
		} finally {
			start('')
		}
	}
	async function cancel() {
		const response = await host?.call({
			operation: 'cancel',
			operationId: busy,
		})
		if (response && !response.ok) fail(explain(response.error))
	}
	const books = preview?.manifest.volumes.flatMap((v) => v.works) ?? []
	const chapters = books.reduce((sum, w) => sum + w.chapterCount, 0)
	const playable = books.reduce((sum, w) => sum + w.playableCount, 0)
	const refresh = () => reload((n) => n + 1)
	return (
		<StandardPage
			title={t('导出与分享')}
			parentLabel={
				origin === '/studio'
					? t('制作台')
					: origin === '/work'
						? t('作品页')
						: t('书库')
			}
			onBack={() => navigate(origin ?? '/')}
			testId="export"
			scroll={false}
		>
			{!host ? (
				<EmptyState
					placement="page"
					icon={Download}
					text={t('请在桌面版中打开工程后导出。')}
				/>
			) : (
				<div className={s.split}>
					<ScrollArea viewportTestId="manifest-scroll">
						{preview ? (
							<div className={s.package}>
								{!result && (
									<Nameplates
										workId={workId}
										busy={!!busy || unifying}
										setBusy={setUnifying}
										onDone={() => {
											options.current?.focus()
											refresh()
										}}
									/>
								)}
								<Manifest
									preview={preview}
									visit={visit}
									chapterCount={chapters}
								/>
							</div>
						) : failure ? (
							<Button icon={RefreshCw} onClick={refresh}>
								{t('刷新清单')}
							</Button>
						) : (
							<Skeleton />
						)}
					</ScrollArea>
					<ScrollArea>
						<Card className={s.stack}>
							{result ? (
								<>
									<h2>{t('已导出作品包')}</h2>
									{result.map((r) => (
										<KvRow
											key={r.workId}
											label={
												preview?.library.find((w) => w.workId === r.workId)
													?.title
											}
										>
											{'v' + r.version}
										</KvRow>
									))}
									<p>{destination}</p>
									<Button
										variant="primary"
										icon={FolderOpen}
										onClick={() => reveal(destination)}
									>
										{t('打开所在文件夹')}
									</Button>
									<Button onClick={refresh}>{t('再次导出')}</Button>
								</>
							) : busy ? (
								<>
									<h2>{t('正在导出')}</h2>
									<ProgressMeter
										indeterminate={progress?.entriesTotal == null}
										value={progress?.entriesDone}
										max={progress?.entriesTotal ?? undefined}
									/>
									<p role="status">
										{progress?.entriesTotal != null
											? t('已写入 {{done}} / {{total}} 个文件', {
													done: progress.entriesDone,
													total: progress.entriesTotal,
												})
											: t('正在准备文件')}
									</p>
									<Button onClick={cancel}>{t('取消导出')}</Button>
								</>
							) : (
								<>
									<h2 tabIndex={-1} ref={options}>
										{t('导出选项')}
									</h2>
									<div className={s.flow}>
										<strong>{t('导出范围')}</strong>
										<SegmentedTabs
											fullWidth
											ariaLabel={t('导出范围')}
											value={scope}
											onChange={changeScope}
											items={[
												{ value: 'work', label: t('本作'), disabled: unifying },
												{
													value: 'volume',
													label: t('本卷'),
													disabled: unifying,
												},
												{
													value: 'series',
													label: t('全系列'),
													disabled: unifying,
												},
											]}
										/>
									</div>
									<Checkbox
										checked={includeSource}
										onChange={include}
										disabled={unifying}
										label={t('附带原文')}
									/>
									{includeSource && (
										<p>{t('请确认你有权分享随包原文与素材。')}</p>
									)}
									<div className={s.flow}>
										<strong>{t('导出位置')}</strong>
										<div className={s.destination}>
											<TextInput
												aria-label={t('导出位置')}
												value={destination}
												title={destination}
												placeholder={t('选择位置')}
												readOnly
											/>
											<IconButton
												icon={FolderOpen}
												label={destination ? t('更改位置') : t('选择位置')}
												onClick={() => void pick()}
											/>
										</div>
									</div>
									{preview && (
										<div className={s.divider}>
											<div className={s.spread}>
												<span>{t('可游玩')}</span>
												<span className="tabular-nums">
													{t('{{n}} 章', {
														n: [playable, chapters].join(' / '),
													})}
												</span>
											</div>
										</div>
									)}
									<Button
										variant="primary"
										icon={Download}
										disabled={!preview || unifying}
										onClick={run}
									>
										{failure ? t('重试导出') : t('导出作品包')}
									</Button>
								</>
							)}
							{cancelled && <p role="status">{t('已取消导出。')}</p>}
							{failure && <ErrorNotice error={{ message: failure }} />}
						</Card>
					</ScrollArea>
				</div>
			)}
		</StandardPage>
	)
}
