import { commandError, plannedPictureRange } from '@novelive/creator/contract'
import {
	Book,
	BookPlus,
	CheckCircle,
	ChevronDown,
	ChevronRight,
	Clapperboard,
	FileText,
	FileUp,
	FolderOpen,
	Library,
	Play,
	Plus,
	WandSparkles,
	X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useSearchParams } from 'react-router-dom'
import { formatErrorText, humanizeError } from '../../format/errors'
import { localeNames, locales } from '../../i18n'
import {
	Button,
	Card,
	CompactSelect,
	FileDrop,
	IconButton,
	MetaLine,
	ScrollArea,
	SegmentedTabs,
	Select,
	SortableDragHandle,
	SortableList,
	StandardPage,
	Textarea,
	TextInput,
	Tile,
	TileGrid,
} from '../../kit'
import type { LibrarySelection } from '../library'
import { SeriesPicker, type Target } from '../series'
import {
	blank,
	choose,
	create,
	type Draft,
	discard,
	type Encoding,
	finish,
	folder,
	forget,
	type Inspection,
	importedWork,
	inspect,
	pathFor,
	preflight,
	resume,
	type Stage,
	series,
	settings,
} from './api'
import s from './Create.module.css'
import { Sample, sampleReturnKey } from './Sample'

const draftKey = 'novelive.create.return'
type ImportProgress = {
	draft: Draft
	id: string
	sample: boolean
	directory?: string
	workId?: string
}
const progressKey = (join: string | null) => `${draftKey}.import.${join ?? ''}`
type Navigation = {
	go: (path: string) => void
	back: () => void
	onSelectWork: (work: LibrarySelection) => void
}

const basename = (p: string) => p.split(/[\\/]/).pop() ?? ''
function initial(restore: boolean): Draft {
	const saved = restore && sessionStorage.getItem(draftKey)
	return saved ? JSON.parse(saved) : blank
}
export function Create(props: Navigation) {
	const [query] = useSearchParams()
	const workId = query.get('sample')
	if (workId)
		return (
			<Sample
				key={workId}
				workId={workId}
				fromLibrary={query.get('from') === 'library'}
				go={props.go}
				onSelectWork={props.onSelectWork}
			/>
		)
	const sample = query.has('resume') && sessionStorage.getItem(sampleReturnKey)
	return sample ? <Navigate to={sample} replace /> : <ImportForm {...props} />
}

function ImportForm({ go, back, onSelectWork }: Navigation) {
	const { t, i18n } = useTranslation('create')
	const languageNames = new Intl.DisplayNames([i18n.language], {
		type: 'language',
	})
	const [query] = useSearchParams()
	const join = query.get('join')
	const restore = query.has('resume')
	const [progress, setProgress] = useState<ImportProgress | undefined>(() => {
		const saved = sessionStorage.getItem(progressKey(join))
		return saved ? JSON.parse(saved) : undefined
	})
	const remember = (value: ImportProgress | undefined) => {
		setProgress(value)
		if (value) sessionStorage.setItem(progressKey(join), JSON.stringify(value))
		else sessionStorage.removeItem(progressKey(join))
	}
	const seededDefaults = useRef(restore || !!progress)
	const [d, set] = useState(() => progress?.draft ?? initial(restore))
	const update = (patch: Partial<Draft>) => {
		if (progress) remember(undefined)
		set((prev) => ({ ...prev, ...patch }))
	}
	const [config, setConfig] = useState<Awaited<ReturnType<typeof settings>>>()
	const [result, show] = useState<Inspection>()
	const [issue, fail] = useState('')
	const [picking, pick] = useState(false)
	const [preview, expand] = useState(false)
	const [busy, lock] = useState(false)
	const [stage, step] = useState<Stage>()
	const [paused, pause] = useState(false)
	const pending = progress?.directory
	const created = progress?.workId
	const [reconnected, reconnect] = useState(0)
	const cancel = useRef<(() => void) | undefined>(undefined)

	const owned = d.ownership === 'join'
	const project = owned ? d.target?.projectDir : d.folder
	const parsed = result?.status === 'ready' ? result : undefined
	const pictures =
		parsed &&
		plannedPictureRange(
			parsed.pictures,
			config?.presets.find((p) => p.name === d.preset)?.steps,
		)
	const done = !!(pending || created)
	const errorText = (error: unknown) =>
		error &&
		typeof error === 'object' &&
		'code' in error &&
		error.code === 'project_not_empty'
			? t('上次导入留下未完成的工程。原目录未改动，请选择其他位置继续。')
			: formatErrorText(humanizeError(error))
	useEffect(
		() => window.novelive.on('creator.ready', () => reconnect((n) => n + 1)),
		[],
	)
	const stages = {
		read: t('正在读取'),
		parse: t('正在解析'),
		build: t('正在建立工程'),
		copy: t('正在复制原文'),
	}
	const pathForSettings = () => {
		sessionStorage.removeItem(sampleReturnKey)
		sessionStorage.setItem(draftKey, JSON.stringify(d))
		go('/settings/models?returnTo=/create&resume=1')
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: Re-read after a Creator reconnect.
	useEffect(() => {
		let active = true
		void Promise.all([settings(), join ? series(join) : undefined]).then(
			([info, target]) => {
				if (!active) return
				setConfig(info)
				const def = info.defaults
				if (!seededDefaults.current) {
					seededDefaults.current = true
					set((prev) => ({
						...prev,
						folder: prev.folder || info.projectDir,
						language: def?.language ?? prev.language,
						adaptation: def?.adaptation ?? prev.adaptation,
						preset: def?.workflowPreset ?? prev.preset,
						requirements: def?.requirements ?? prev.requirements,
						...(target ? { ownership: 'join', target } : {}),
					}))
				}
			},
			() => {
				if (active) fail(t('无法读取设置或系列，请返回后重试'))
			},
		)
		return () => {
			active = false
		}
	}, [join, t, reconnected])
	// biome-ignore lint/correctness/useExhaustiveDependencies: Rebuild the read-only preview after a Creator reconnect.
	useEffect(() => {
		const paths = d.paths
		if (!paths.length) {
			show(undefined)
			return
		}
		let active = true
		const run = inspect(paths, d.encoding)
		cancel.current = () => run.cancel()
		lock(true)
		pause(false)
		show(undefined)
		void run.promise
			.then(
				(value) => {
					if (!active) return
					show(value)
					if (value.status === 'ready')
						set((prev) => ({ ...prev, title: prev.title || value.title }))
				},
				(error) => {
					if (!active) return
					if (commandError.check(error) && error.code === 'cancelled')
						pause(true)
					else fail(formatErrorText(humanizeError(error)))
				},
			)
			.finally(() => {
				if (active) {
					lock(false)
					cancel.current = undefined
				}
			})
		return () => {
			active = false
			run.cancel()
		}
	}, [d.paths, d.encoding, reconnected])
	const files = (paths: (string | undefined)[]) => {
		if (paths.some((p) => !p)) {
			fail(t('请选择本地文件'))
			return
		}
		if (parsed) void forget(parsed.parseRef)
		pause(false)
		expand(false)
		fail('')
		update({
			paths: [...new Set(paths.filter((p): p is string => !!p))],
			encoding: undefined,
			title: '',
		})
	}
	const add = async () => {
		const paths = await choose()
		if (paths.length) files([...d.paths, ...paths])
	}
	const select = (target: Target) => {
		update({
			ownership: 'join',
			target,
			order:
				target.volumeCount === undefined ? undefined : target.volumeCount + 1,
		})
		pick(false)
	}
	const submit = async (sample: boolean) => {
		if ((!parsed && !progress) || !project || busy) return
		lock(true)
		fail('')
		pause(false)
		let draft = pending
		let id = created
		const attempt = {
			...(progress ?? { draft: d, id: crypto.randomUUID() }),
			sample,
		}
		try {
			if (!id && !draft) {
				if (!sample && !progress && !(await preflight()).ok) {
					pathForSettings()
					return
				}
				remember(attempt)
				const run = create(d, parsed?.parseRef, attempt.id, step)
				cancel.current = run.cancel
				const imported = await run.promise
				cancel.current = undefined
				step(undefined)
				if (imported.status === 'joined') {
					id = imported.workId
					remember({ ...attempt, workId: id })
				} else if (imported.status === 'ready') {
					draft = imported.projectDir
					remember({ ...attempt, directory: draft })
					id = await finish(imported)
				} else {
					fail(
						imported.status === 'error'
							? errorText(imported)
							: t('请选择能正确显示原文的编码'),
					)
					if (
						imported.status !== 'error' ||
						imported.code !== 'project_not_empty'
					)
						remember(undefined)
					return
				}
			} else if (!id && draft) {
				const recovered = await resume(draft)
				if (recovered.status !== 'ready') {
					if (recovered.code === 'import_reviewed') {
						// The previous review write succeeded without an IPC reply.
						const result = await create(d, parsed?.parseRef, attempt.id, step)
							.promise
						if (result.status !== 'joined') throw result
						id = result.workId
					} else {
						fail(errorText(recovered))
						return
					}
				} else id = await finish(recovered)
			}
			if (!id) return
			remember({ ...attempt, workId: id })
			const work = await importedWork(id, d.title.trim())
			if (!sample)
				await window.novelive.call('crew.start', { workId: id }).promise
			remember(undefined)
			sessionStorage.removeItem(draftKey)
			if (parsed)
				void forget(parsed.parseRef).catch((error: unknown) => {
					console.warn('Unable to release the import preview', error)
				})
			if (sample) go(`/create?sample=${encodeURIComponent(id)}&from=library`)
			else {
				onSelectWork(work)
				go('/studio')
			}
		} catch (error) {
			if (commandError.check(error) && error.code === 'cancelled') pause(true)
			else
				fail(
					id
						? `${t('作品已导入，未能开始制作，请重试')} ${errorText(error)}`
						: errorText(error),
				)
		} finally {
			cancel.current = undefined
			step(undefined)
			lock(false)
		}
	}
	const abandon = async () => {
		if (pending && !(await discard(pending)).discarded) {
			fail(t('无法清理工程，请检查文件夹'))
			return
		}
		remember(undefined)
		files([])
	}
	const kinds = [
		{
			value: 'single',
			label: t('独立作品'),
			detail: t('单独制作与游玩'),
			Icon: Book,
		},
		{
			value: 'join',
			label: t('加入已有系列'),
			detail: t('沿用系列设定'),
			Icon: Library,
		},
		{
			value: 'new',
			label: t('新建系列'),
			detail: t('从本书开始'),
			Icon: BookPlus,
		},
	] as const
	const presets = [
		...new Set([
			'default',
			'full_auto',
			...(config?.presets.map((p) => p.name) ?? []),
		]),
	].map((value) => ({
		value,
		label:
			value === 'default'
				? t('默认')
				: value === 'full_auto'
					? t('全自动')
					: value === 'refined'
						? t('精修')
						: value,
	}))
	const fieldDisabled = busy || done
	const cannotImport =
		(!config && !progress) ||
		(!parsed && !progress) ||
		!d.title.trim() ||
		!project?.trim() ||
		(d.ownership === 'new' && !d.series.trim())
	return (
		<StandardPage
			title={t('新建作品')}
			parentLabel={t('书库')}
			onBack={back}
			testId="create-page"
		>
			<div className={s.layout}>
				<section
					className={s.source}
					data-series={d.ownership !== 'single' || undefined}
				>
					<h2>{t('原文')}</h2>
					{!d.paths.length ? (
						<FileDrop
							className={s.dropZone}
							title={
								<strong className={s.dropTitle}>
									{t('拖入原文，或点击选择文件')}
								</strong>
							}
							description={
								<span className={s.dropMeta}>
									{t('支持多选 TXT、EPUB、Markdown、DOCX 和 PDF')}
								</span>
							}
							accept=".txt,.md,.markdown,.pdf,.epub,.docx"
							icon={<FileUp size={26} strokeWidth={1.8} />}
							onFiles={(list) => files(list.map(pathFor))}
							onPick={add}
						/>
					) : (
						<Card padding="compact" className={s.stack}>
							<SortableList
								items={d.paths}
								disabled={fieldDisabled}
								getId={(p) => p}
								onReorder={(items) => files(items)}
								renderItem={(path, ctx) => {
									const info = parsed?.files[ctx.index]
									return (
										<div className={s.lineup}>
											<SortableDragHandle
												{...ctx.handleProps}
												disabled={fieldDisabled}
											/>
											<span className={s.fileIcon}>
												<FileText size={22} strokeWidth={1.8} />
											</span>
											<div className={s.fill}>
												<strong title={path}>{basename(path)}</strong>
												{info && (
													<p>
														<MetaLine
															separator=" · "
															items={[
																info.format === 'markdown'
																	? 'Markdown'
																	: info.format.toUpperCase(),
																info.encoding !== 'unicode' &&
																	info.encoding.toUpperCase(),
																/^[a-z]{2,3}(-[a-zA-Z]{2,4})?$/.test(
																	info.language,
																)
																	? languageNames.of(info.language)
																	: info.language,
																info.author,
															]}
														/>
													</p>
												)}
											</div>
											<IconButton
												icon={X}
												disabled={fieldDisabled}
												label={t('移除')}
												onClick={() => files(d.paths.filter((p) => p !== path))}
											/>
										</div>
									)
								}}
							/>
							{result?.status === 'unsupported' && (
								<p role="alert">
									{t('这份 PDF 没有可复制的文字，请改用文字版。')}
								</p>
							)}
							{result?.status === 'error' && (
								<p role="alert">{errorText(result)}</p>
							)}
							{result?.status === 'encoding' && (
								<div className={s.candidates}>
									<strong>{t('选择能正确显示原文的编码')}</strong>
									{result.candidates.map((c) => (
										<Button
											variant="unstyled"
											key={c.encoding}
											className={s.candidate}
											onClick={() =>
												update({ encoding: c.encoding as Encoding })
											}
										>
											<strong>{c.encoding.toUpperCase()}</strong>
											<span className={s.candidatePreview}>
												{c.preview.slice(0, 80)}
											</span>
										</Button>
									))}
								</div>
							)}
							{pictures && (
								<p
									className="tabular-nums"
									data-testid="import-pictures"
									role="status"
								>
									{!pictures.max
										? t('此预设不生成图片')
										: parsed && parsed.volumes.length > 1
											? t(
													'按原文粗估，首卷需生成 {{min}}–{{max}} 张图',
													pictures,
												)
											: t(
													'按原文粗估，整书需生成 {{min}}–{{max}} 张图',
													pictures,
												)}
								</p>
							)}
							<div className={s.fileActions}>
								{parsed && (
									<Button
										variant="unstyled"
										className={s.inspect}
										size="sm"
										icon={preview ? ChevronDown : ChevronRight}
										aria-expanded={preview}
										onClick={() => expand(!preview)}
									>
										{t(
											'{{volumes}} 卷 · {{chapters}} 章 · 原文含 {{images}} 张插图',
											{
												volumes: parsed.volumes.length,
												chapters: parsed.chapterCount,
												images: parsed.imageCount,
											},
										)}
									</Button>
								)}
								<Button
									icon={Plus}
									className={s.addFile}
									disabled={fieldDisabled}
									onClick={add}
								>
									{t('添加文件')}
								</Button>
							</div>
							{parsed &&
								preview &&
								parsed.volumes.map((v) => (
									<div key={`${v.title}:${v.chapters.join()}`}>
										<strong>{v.title}</strong>
										<p>{v.chapters.join(' · ')}</p>
									</div>
								))}
							{busy && (
								<div role="status" className={s.lineup}>
									{stage ? stages[stage] : t('正在处理')}
									{cancel.current && (
										<Button onClick={() => cancel.current?.()}>
											{t('取消')}
										</Button>
									)}
								</div>
							)}
							{(paused || pending) && (
								<div className={s.lineup}>
									{paused ? t('已取消') : t('工程尚未核对，可继续或放弃')}
									<Button
										disabled={busy}
										onClick={() =>
											parsed || progress
												? void submit(progress?.sample ?? false)
												: update({ paths: [...d.paths] })
										}
									>
										{t('继续')}
									</Button>
									<Button disabled={busy} onClick={abandon}>
										{t('放弃')}
									</Button>
								</div>
							)}
						</Card>
					)}
					{parsed && (
						<div className={s.field}>
							<strong>{t('作品名称')}</strong>
							<TextInput
								disabled={fieldDisabled}
								aria-label={t('作品名称')}
								value={d.title}
								onChange={(title) => update({ title })}
							/>
						</div>
					)}
					<div className={s.lineup}>
						<strong>{t('工程位置')}</strong>
						<div className={s.fill}>
							<TextInput
								aria-label={t('工程位置')}
								value={project ?? ''}
								readOnly={owned}
								title={project}
								disabled={fieldDisabled}
								onChange={(folder) => update({ folder })}
							/>
						</div>
						<IconButton
							label={t('选择文件夹')}
							disabled={fieldDisabled}
							icon={FolderOpen}
							onClick={async () => {
								if (owned) {
									pick(true)
									return
								}
								const path = await folder()
								if (path) update({ folder: path })
							}}
						/>
					</div>
					<h2>{t('作品归属')}</h2>
					<div className={s.kinds}>
						{kinds.map(({ value, label, Icon, detail }) => (
							<Button
								key={value}
								variant="unstyled"
								className={s.kind}
								disabled={fieldDisabled}
								aria-pressed={d.ownership === value}
								onClick={() =>
									value === 'join' ? pick(true) : update({ ownership: value })
								}
							>
								<span className={s.lineup}>
									<Icon size={20} strokeWidth={1.8} />
									{d.ownership === value && (
										<CheckCircle size={16} strokeWidth={1.8} />
									)}
								</span>
								<strong>{label}</strong>
								<span>
									{value === 'join' && d.target ? d.target.title : detail}
								</span>
							</Button>
						))}
					</div>
					{d.ownership === 'new' && (
						<div className={s.field}>
							<strong>{t('系列名称')}</strong>
							<TextInput
								disabled={fieldDisabled}
								aria-label={t('系列名称')}
								value={d.series}
								onChange={(series) => update({ series })}
							/>
						</div>
					)}
					{owned && d.target && (
						<div className={s.lineup}>
							<strong className={s.fill}>
								{d.target.works === undefined
									? d.target.title
									: t('{{title}} · 已有 {{count}} 部', {
											title: d.target.title,
											count: d.target.works,
										})}
							</strong>
							{d.target.volumeCount !== undefined && (
								<CompactSelect
									aria-label={t('阅读顺序')}
									disabled={fieldDisabled}
									options={Array.from(
										{ length: d.target.volumeCount + 1 },
										(_, i) => ({
											value: String(i + 1),
											label: t('第 {{index}} 卷', { index: i + 1 }),
										}),
									)}
									value={String(d.order ?? d.target.volumeCount + 1)}
									onChange={(v) => update({ order: Number(v) })}
								/>
							)}
						</div>
					)}
					<div className={s.notes}>
						<strong>{t('改编要求')}</strong>
						<Textarea
							rows={2}
							className={s.requirements}
							disabled={fieldDisabled}
							aria-label={t('改编要求')}
							placeholder={t('写下想保留的情节、人物称呼或叙事节奏。')}
							value={d.requirements}
							onChange={(requirements) => update({ requirements })}
						/>
					</div>
				</section>
				<section className={s.options}>
					<h2>{t('作品设置')}</h2>
					<Card className={s.settings} padding="none">
						<div className={s.field}>
							<strong>{t('改编方向')}</strong>
							<SegmentedTabs
								ariaLabel={t('改编方向')}
								fullWidth
								value={d.adaptation}
								items={[
									{
										value: 'faithful',
										label: t('忠实'),
										disabled: fieldDisabled,
									},
									{
										value: 'balanced',
										label: t('均衡'),
										disabled: fieldDisabled,
									},
									{
										value: 'condensed',
										label: t('精简'),
										disabled: fieldDisabled,
									},
								]}
								onChange={(adaptation) => update({ adaptation })}
							/>
						</div>
						<div className={s.field}>
							<strong>{t('目标语言')}</strong>
							<Select
								disabled={fieldDisabled}
								aria-label={t('目标语言')}
								value={d.language}
								onChange={(language) => update({ language })}
								options={locales.map((code) => ({
									value: code,
									label: localeNames[code],
								}))}
							/>
						</div>
						<div
							className={s.field}
							data-many={presets.length > 3 || undefined}
						>
							<strong>{t('流程预设')}</strong>
							{presets.length > 5 ? (
								<Select
									aria-label={t('流程预设')}
									disabled={fieldDisabled}
									value={d.preset}
									options={presets}
									onChange={(preset) => update({ preset })}
								/>
							) : (
								<SegmentedTabs
									ariaLabel={t('流程预设')}
									fullWidth
									value={d.preset}
									items={presets.map((p) => ({
										...p,
										label: (
											<span className={s.presetName} title={p.label}>
												{p.label}
											</span>
										),
										disabled: fieldDisabled,
									}))}
									onChange={(preset) => update({ preset })}
								/>
							)}
						</div>
						<div className={s.styleSection}>
							<strong>{t('画风')}</strong>
							<ScrollArea className={s.styleScroll}>
								<TileGrid cell="style" gap="sm" className={s.stylesGrid}>
									<Tile
										variant="style"
										className={s.sample}
										frameClassName={s.free}
										ariaLabel={t('自由创作')}
										caption={
											<span className={s.sampleName}>{t('自由创作')}</span>
										}
										selected={!d.style}
										fallback={<WandSparkles size={24} strokeWidth={1.8} />}
										onClick={
											fieldDisabled
												? undefined
												: () => update({ style: undefined })
										}
									/>
									{config?.styles.map((style) => (
										<Tile
											key={style.id}
											variant="style"
											className={s.sample}
											src={style.url}
											ariaLabel={style.name}
											caption={
												<span className={s.sampleName} title={style.name}>
													{style.name}
												</span>
											}
											selected={d.style === style.id}
											onClick={
												fieldDisabled
													? undefined
													: () => update({ style: style.id })
											}
										/>
									))}
								</TileGrid>
							</ScrollArea>
						</div>
					</Card>
					{issue && <p role="alert">{issue}</p>}
					{(parsed || progress) && (
						<p>
							{t(
								'建议先看样片：作品会存入书库，你可以选一段试写，再决定是否配图。试写、配图和正式制作分别使用模型额度。',
							)}
						</p>
					)}
					<div className={s.submit}>
						{(parsed || progress) && (
							<Button
								icon={Clapperboard}
								variant="primary"
								disabled={cannotImport || busy}
								onClick={() => submit(true)}
							>
								{t('先看样片')}
							</Button>
						)}
						<Button
							icon={Play}
							variant={parsed || progress ? 'secondary' : 'primary'}
							loading={busy}
							disabled={d.paths.length ? cannotImport : !config}
							onClick={d.paths.length ? () => submit(false) : add}
						>
							{created && !progress?.sample ? t('重试') : t('开始制作')}
						</Button>
					</div>
				</section>
			</div>
			{picking && (
				<SeriesPicker
					initial={d.target}
					close={() => pick(false)}
					select={select}
				/>
			)}
		</StandardPage>
	)
}
