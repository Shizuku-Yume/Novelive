import type { ShareProgress } from '@novelive/creator/contract'
import {
	ChevronDown,
	ChevronRight,
	Download,
	FolderOpen,
	PackageOpen,
	Plus,
	X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { formatBytes } from '../../format/bytes'
import { humanizeError, localizedMessage } from '../../format/errors'
import {
	Button,
	Card,
	Checkbox,
	EmptyState,
	FileDrop,
	IconButton,
	SegmentedTabs,
	StandardPage,
	StatusWord,
	TextInput,
	useToast,
	WorkCover,
} from '../../kit'
import {
	applyPackage,
	choose,
	destination,
	type Inspection,
	type Item,
	inspect,
	onOpen,
	openProjects,
	pathFor,
	pending,
	share,
	takeFile,
} from './api'
import s from './Install.module.css'

export function PackageNotice() {
	const { t } = useTranslation('install')
	const navigate = useNavigate()
	const toast = useToast()
	useEffect(() => {
		let active = true
		const check = async () => {
			if ((await pending()) && active)
				toast(t('收到作品包'), PackageOpen, {
					label: t('查看'),
					run: async () => {
						const paths: string[] = []
						while (await pending()) {
							const path = await takeFile()
							if (!path) break
							paths.push(path)
						}
						if (paths.length) navigate('/install', { state: { paths } })
					},
				})
		}
		const off = onOpen(check)
		void check()
		return () => {
			active = false
			off()
		}
	}, [navigate, t, toast])
	return null
}

function PackageWork({
	work: w,
	checked,
	change,
	project,
	locked,
}: {
	work: Item
	checked: boolean
	change: (next: boolean) => void
	project: boolean
	locked: boolean
}) {
	const { t, i18n } = useTranslation('install')
	const [open, setOpen] = useState(false)
	const stats = w.assetStats
	const labels = {
		sprite: t('立绘'),
		expression: t('表情'),
		background: t('背景'),
		cg: t('插画'),
	}
	const flags = {
		new: t('新作品'),
		update: t('可更新'),
		current: t('当前版'),
		older: t('旧版'),
	}
	return (
		<section className={s.work}>
			<div className={s.workInfo}>
				<div className={s.art}>
					<WorkCover
						seed={w.work.workId}
						coverUrl={w.coverUrl}
						title={w.title}
						compact
					/>
				</div>
				<div className={s.workTitle}>
					<h3>{w.title}</h3>
					<p>
						{t('{{count}} 章 · {{playable}} 章可游玩', {
							count: w.chapterCount,
							playable: w.playableCount,
						})}
					</p>
				</div>
				<div className={s.relation}>
					{!project && w.relation === 'update' ? (
						<Checkbox
							checked={checked}
							disabled={locked}
							label={flags.update}
							onChange={change}
						/>
					) : (
						<StatusWord tone={w.relation === 'update' ? 'accent' : 'neutral'}>
							{flags[w.relation]}
						</StatusWord>
					)}
					<p className="tabular-nums">
						{w.relation !== 'new' &&
							t('本地 {{version}} · ', { version: w.installedVersion })}
						{t('包内版本 {{version}}', { version: w.work.version })}
					</p>
				</div>
			</div>
			<Button
				variant="unstyled"
				className={s.disclosure}
				icon={open ? ChevronDown : ChevronRight}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<span className={s.fill}>{t('目录与素材')}</span>
				<StatusWord tone="neutral">
					{w.playableCount ? t('安装后游玩') : t('安装后查看目录')}
				</StatusWord>
			</Button>
			{open && (
				<div className={s.details}>
					<div className={s.assets}>
						{(Object.keys(labels) as Array<keyof typeof labels>).map((key) => (
							<p key={key}>
								{labels[key]} {stats[key].count} ·{' '}
								{formatBytes(stats[key].bytes, i18n.language)}
							</p>
						))}
					</div>
					{w.chapters.map((ch) => (
						<div className={s.chapter} key={ch.chapterId}>
							<span className={s.fill}>
								{t('第 {{index}} 章', { ns: 'format', index: ch.order })} ·{' '}
								{ch.title}
							</span>
							<StatusWord tone="neutral">
								{ch.content === 'playable' ? t('可游玩') : t('仅目录')}
							</StatusWord>
						</div>
					))}
				</div>
			)}
		</section>
	)
}

type Pack = Inspection & { approved: Set<string>; done?: boolean }
export function Install({
	back,
	go,
}: {
	back: () => void
	go: (path: string) => void
}) {
	const { t, i18n } = useTranslation('install')
	const toast = useToast()
	const [packs, setPacks] = useState<Pack[]>([])
	const [mode, setMode] = useState<'install' | 'project'>('install')
	const [folder, setFolder] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState('')
	const [progress, setProgress] = useState<ShareProgress>()
	const [running, setRunning] = useState('')
	const abort = useRef(false)
	const location = useLocation()
	const entries = location.state?.paths as string[] | undefined
	const seen = useRef('')
	const add = useCallback(
		async (paths: (string | undefined)[], replace = false) => {
			if (!paths.length) return
			if (paths.some((p) => !p)) {
				setError(t('请选择本地文件'))
				return
			}
			setBusy(true)
			setError('')
			try {
				const next: Pack[] = []
				for (const path of new Set(paths))
					if (path) {
						const found = await inspect(path)
						// 特意选了新版来装，默认就更新；不想更的再取消勾选。
						const updates = found.preview?.works.filter(
							(w) => w.relation === 'update',
						)
						next.push({
							...found,
							approved: new Set(updates?.map((w) => w.work.workId)),
						})
					}
				setPacks((prev) =>
					replace
						? next
						: [...prev.filter((x) => !paths.includes(x.path)), ...next],
				)
			} catch {
				setError(t('无法查验作品包，请检查文件后重试'))
			} finally {
				setBusy(false)
			}
		},
		[t],
	)
	useEffect(() => {
		if (!busy && entries?.length && seen.current !== location.key) {
			seen.current = location.key
			void add(entries)
		}
	}, [busy, location.key, entries, add])
	const openFolder = async () => {
		const directory = await destination()
		if (!directory) return
		setBusy(true)
		setError('')
		try {
			const { added } = await openProjects(directory)
			toast(
				added
					? t('已把 {{count}} 部作品放回书库', { count: added })
					: t('这些作品已经在书库里'),
			)
			go('/')
		} catch (cause) {
			setError(localizedMessage(cause) ?? humanizeError(cause).message)
		} finally {
			setBusy(false)
		}
	}
	const project = mode === 'project'
	const waiting = packs.filter((p) => p.preview && !p.done)
	const selected = waiting.flatMap(
		(p) =>
			p.preview?.works.filter(
				(w) =>
					w.relation === 'new' ||
					(w.relation === 'update' && p.approved.has(w.work.workId)),
			) ?? [],
	)
	const updates = selected.filter((w) => w.relation === 'update').length
	const playable = selected.reduce((sum, w) => sum + w.playableCount, 0)
	const targets = waiting.filter(
		(p) =>
			project ||
			p.approved.size ||
			p.preview?.works.some((w) => w.relation === 'new'),
	)
	const submit = async () => {
		setBusy(true)
		setError('')
		abort.current = false
		try {
			for (const pack of targets) {
				if (!pack.preview || abort.current) break
				const id = crypto.randomUUID()
				setRunning(id)
				setProgress(undefined)
				const result = await applyPackage(
					pack.path,
					pack.preview,
					pack.approved,
					id,
					project ? folder.trim() : undefined,
					setProgress,
				)
				if (!result.ok) {
					const code = result.error.code
					if (code === 'cancelled') return
					if (code === 'stale_import' || code === 'invalid_selection') {
						setPacks((prev) =>
							prev.map((entry) =>
								entry.path === pack.path
									? {
											path: pack.path,
											approved: new Set(),
											error: code,
											message: result.error.message,
										}
									: entry,
							),
						)
					} else setError(result.error.message)
					return
				}
				setPacks((prev) =>
					prev.map((p) => (p.path === pack.path ? { ...p, done: true } : p)),
				)
			}
			if (!abort.current && !packs.some((p) => p.error))
				go(project ? '/' : '/?tab=installed')
		} catch {
			setError(t('导入未完成，请重试'))
		} finally {
			setRunning('')
			setBusy(false)
			setProgress(undefined)
		}
	}
	const cancel = async () => {
		abort.current = true
		const result = await share().call({
			operation: 'cancel',
			operationId: running,
		})
		if (!result.ok) setError(t('无法取消，请检查书库'))
	}
	const stages = {
		copying: t('正在复制'),
		extracting: t('正在解压'),
		writing: t('正在写入'),
	}
	return (
		<StandardPage
			title={t('导入作品包')}
			parentLabel={t('书库')}
			onBack={back}
			testId="install-page"
		>
			{!packs.length ? (
				<EmptyState
					placement="page"
					visual={
						<div className={s.empty}>
							<FileDrop
								className={s.dropZone}
								title={
									<strong className={s.dropTitle}>
										{t('拖入作品包，或点击选择文件')}
									</strong>
								}
								description={
									<span className={s.dropMeta}>
										{t('支持同时选择多个 .novelive 文件')}
									</span>
								}
								accept=".novelive"
								disabled={busy}
								icon={<PackageOpen size={32} strokeWidth={1.8} />}
								onPick={async () => add(await choose())}
								onFiles={(files) => void add(files.map(pathFor))}
							/>
							{error && <p role="alert">{error}</p>}
							<div className={s.folder}>
								<p className={s.dropMeta}>
									{t('换了电脑，或者书库里少了作品？')}
								</p>
								<Button
									variant="ghost"
									icon={FolderOpen}
									disabled={busy}
									onClick={openFolder}
								>
									{t('打开工程文件夹')}
								</Button>
							</div>
						</div>
					}
				/>
			) : (
				<div className={s.layout}>
					<section className={s.stack}>
						<div className={s.heading}>
							<h2>{t('包内作品')}</h2>
							<Button
								disabled={busy}
								icon={Plus}
								onClick={async () => add(await choose())}
							>
								{t('添加作品包')}
							</Button>
							<Button
								disabled={busy}
								icon={FolderOpen}
								onClick={async () => add(await choose(), true)}
							>
								{t('重新选择')}
							</Button>
						</div>
						{packs.map((p) => (
							<Card key={p.path} padding="none" className={s.pack}>
								<div className={s.name}>
									<PackageOpen size={16} strokeWidth={1.8} />
									<strong className={s.fill} title={p.path}>
										{p.path.split(/[\\/]/).pop()}
									</strong>
									<span className={s.packCount}>
										{p.done
											? t('已完成')
											: p.preview &&
												t('{{count}} 部作品', {
													count: p.preview.works.length,
												})}
									</span>
									<IconButton
										icon={X}
										disabled={busy}
										label={t('移除')}
										onClick={() => setPacks(packs.filter((item) => item !== p))}
									/>
								</div>
								{p.error && (
									<div role="alert">
										{p.error === 'unsupported_reader' ||
										p.error === 'unsupported_format'
											? t('不支持这个版本的作品包')
											: (p.message ?? t('无法查验作品包，请检查文件后重试'))}
										<Button disabled={busy} onClick={() => add([p.path])}>
											{t('重试')}
										</Button>
									</div>
								)}
								{p.preview?.works.map((w) => (
									<PackageWork
										key={w.work.workId}
										work={w}
										checked={p.approved.has(w.work.workId)}
										project={project}
										locked={busy || !!p.done}
										change={(next) => {
											const approved = new Set(p.approved)
											if (next) approved.add(w.work.workId)
											else approved.delete(w.work.workId)
											setPacks(
												packs.map((item) =>
													item === p ? { ...item, approved } : item,
												),
											)
										}}
									/>
								))}
							</Card>
						))}
					</section>
					<Card className={s.aside}>
						<h2>{t('导入方式')}</h2>
						<SegmentedTabs
							fullWidth
							value={mode}
							onChange={setMode}
							items={[
								{ value: 'install', label: t('安装到书库'), disabled: busy },
								{ value: 'project', label: t('另存独立工程'), disabled: busy },
							]}
						/>
						{project ? (
							<div className={s.destination}>
								<strong>{t('工程位置')}</strong>
								<div className={s.lineup}>
									<TextInput
										aria-label={t('工程位置')}
										value={folder}
										title={folder}
										className={s.fill}
										disabled={busy}
										onChange={setFolder}
									/>
									<IconButton
										icon={FolderOpen}
										disabled={busy}
										label={t('选择文件夹')}
										onClick={async () => {
											const path = await destination()
											if (path) setFolder(path)
										}}
									/>
								</div>
							</div>
						) : (
							<>
								<div className={s.lineup}>
									{t('将安装')}
									<strong className="tabular-nums">
										{t('{{count}} 部作品', { count: selected.length })}
									</strong>
								</div>
								<div className={s.lineup}>
									{t('可游玩')}
									<strong className="tabular-nums">
										{t('{{count}} 章', { ns: 'series', count: playable })}
									</strong>
								</div>
								{updates > 0 && (
									<p>
										{t('{{count}} 部新作品', {
											count: selected.length - updates,
										})}{' '}
										· {t('已选更新')}{' '}
										{t('{{count}} 部作品', { count: updates })}
									</p>
								)}
							</>
						)}
						{progress && (
							<div role="status">
								{stages[progress.stage]}{' '}
								{progress.bytesDone !== null
									? `${formatBytes(progress.bytesDone, i18n.language)} / ${progress.bytesTotal ? formatBytes(progress.bytesTotal, i18n.language) : '…'}`
									: t('{{count}} / {{total}} 个文件', {
											count: progress.entriesDone,
											total: progress.entriesTotal ?? '…',
										})}
							</div>
						)}
						{error && <p role="alert">{error}</p>}
						{running ? (
							<Button onClick={cancel}>{t('取消')}</Button>
						) : (
							<Button
								variant="primary"
								icon={Download}
								disabled={!targets.length || (project && !folder.trim())}
								loading={busy}
								onClick={submit}
							>
								{error
									? t('重试')
									: project
										? t('导入为工程')
										: t('安装作品包')}
							</Button>
						)}
					</Card>
				</div>
			)}
		</StandardPage>
	)
}
