import {
	type CommandInput,
	type CommandOutput,
	commandError,
} from '@novelive/creator/contract'
import {
	ArrowRight,
	FileText,
	FolderOpen,
	Image,
	ImagePlus,
	TriangleAlert,
	Upload,
	X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
	Link,
	useNavigate,
	useOutletContext,
	useSearchParams,
} from 'react-router-dom'
import { Button } from '../../components/Button'
import { Card, ProgressBar } from '../../components/Card'
import { Checkbox, RadioGroup, Tooltip } from '../../components/Extended'
import { ErrorNotice } from '../../components/Feedback'
import { Field, TextInput } from '../../components/Form'
import { InfoTooltip } from '../../components/InfoTooltip'
import { ModelPreflightNotice } from '../../components/ModelPreflightNotice'
import { Page } from '../../components/Page'
import { useToast } from '../../components/Toast'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { msg, scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import type { ShellOutletContext } from '../../shell/AppShell'
import styles from './ImportPage.module.css'
import type { ImportLayout } from './layout'
import { Review } from './Review'
import {
	DropZone,
	encodingNames,
	extIcon,
	FileRow,
	fileName,
	PickerField,
	WizardStepper,
} from './wizard'

const t = scoped('import')

type Result = CommandOutput<'import.file'>
type Wizard = Extract<Result, { status: 'ready' }>
type Candidates = Extract<Result, { status: 'encoding' }>['candidates']
type Encoding = NonNullable<CommandInput<'import.file'>['encoding']>
type Joined = Extract<Result, { status: 'joined' }>
type JoinPreview = Extract<
	CommandOutput<'import.previewJoin'>,
	{ status: 'preview' }
>

const sourceExtensions = ['txt', 'epub', 'md', 'markdown', 'docx', 'pdf']
const imageExtensions = ['png', 'jpg', 'jpeg', 'webp']

const extensionOf = (path: string) =>
	fileName(path).split('.').pop()?.toLowerCase() ?? ''

/** IMP-3：导入四个阶段在界面上的文案键；进度条的份额按真实阶段顺序推进。 */
const importStages = ['read', 'parse', 'build', 'copy'] as const
type ImportStage = (typeof importStages)[number]
// 键经 msg() 收集进 i18n 目录；渲染时再 t() 本地化。
const stageLabels: Record<ImportStage, string> = {
	read: msg('正在读取原文文件'),
	parse: msg('正在解析原文'),
	build: msg('正在写入工程'),
	copy: msg('正在复制参考素材'),
}

/** 布局是否与后端建议完全一致（IMP-6）：恢复建议划分后与建议相同就不再付一次完整重写。 */
function sameLayout(a: ImportLayout, b: ImportLayout) {
	return (
		a.title.trim() === b.title.trim() &&
		a.language === b.language &&
		a.autoFinalize === b.autoFinalize &&
		a.confirmFirstChapter === b.confirmFirstChapter &&
		a.chapters.length === b.chapters.length &&
		a.chapters.every(
			(chapter, i) =>
				chapter.title === b.chapters[i].title &&
				chapter.start === b.chapters[i].start,
		) &&
		a.volumes.length === b.volumes.length &&
		a.volumes.every(
			(volume, i) =>
				volume.title === b.volumes[i].title &&
				volume.start === b.volumes[i].start,
		)
	)
}

export function ImportPage() {
	const { config, library } = useOutletContext<ShellOutletContext>()
	const navigate = useNavigate()
	const [searchParams] = useSearchParams()
	const toast = useToast()
	const [source, setSource] = useState('')
	const [title, setTitleState] = useState('')
	// 创作者一旦亲手碰过作品名（哪怕清空），自动填名就永久让位——
	// 对话框应答是异步的，晚到的文件名绝不能盖掉创作者的手笔。
	const titleTouched = useRef(false)
	const setTitle = (value: string) => {
		titleTouched.current = true
		setTitleState(value)
	}
	const [folder, setFolder] = useState<string>()
	const [references, setReferences] = useState<string[]>([])
	const [selectedIllustrations, setSelectedIllustrations] = useState<string[]>(
		[],
	)
	const [candidates, setCandidates] = useState<Candidates>()
	const [encoding, setEncoding] = useState<Encoding>()
	const [wizard, setWizard] = useState<Wizard>()
	const [joining, setJoining] = useState(false)
	const [joinTarget, setJoinTarget] = useState<CommandOutput<'import.target'>>()
	const [joinTargetError, setJoinTargetError] = useState<string>()
	const [joinPreview, setJoinPreview] = useState<JoinPreview>()
	const [joinConfirmed, setJoinConfirmed] = useState(false)
	const [joined, setJoined] = useState<Joined>()
	const [layout, setLayout] = useState<ImportLayout>()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<HumanizedError>()
	const [progress, setProgress] = useState<ImportStage>()
	const [resuming, setResuming] = useState<
		'loading' | 'failed' | 'reviewed' | undefined
	>()
	// 进行中的调用句柄：取消按钮（IMP-3）与卸载清理都经它中止后端工作。
	const activeCall = useRef<{ cancel(): void } | undefined>(undefined)
	const location =
		folder ?? (config && 'projectDir' in config ? config.projectDir : '')

	// IMP-1 / IPC-11：从书库或作品页带着 ?resume=<projectDir> 进来时，
	// 后端重建向导视图，直接从核对步骤继续——不重新开始、不重复创建工程。
	const resumeDir = searchParams.get('resume') ?? ''
	useEffect(() => {
		if (!resumeDir) return
		setResuming('loading')
		let active = true
		window.novelive
			.call('import.resume', { projectDir: resumeDir })
			.promise.then(
				(result) => {
					if (!active) return
					if (result.status === 'error') {
						// 核对已完成的工程不再回到向导：这个入口只会来自陈旧的
						// 标签页/书签，界面把原因说清楚并指路到作品页，而不是
						// 让创作者对着一次会重写全部章节的操作点「开始制作」。
						if (result.code === 'import_reviewed') {
							setResuming('reviewed')
							return
						}
						setError(humanizeError(result))
						setResuming('failed')
						return
					}
					setWizard(result)
					setSelectedIllustrations(result.selectedIllustrations)
					setLayout(result.layout)
					setResuming(undefined)
				},
				(failure) => {
					if (!active) return
					if (
						typeof failure === 'object' &&
						failure !== null &&
						'code' in failure &&
						failure.code === 'import_reviewed'
					) {
						setResuming('reviewed')
						return
					}
					setError(humanizeError(failure))
					setResuming('failed')
				},
			)
		return () => {
			active = false
		}
	}, [resumeDir])
	// IMP-3：import.progress 事件按目标目录匹配当前这次导入，推进阶段行。
	const progressKey = joining ? (joinTarget?.projectDir ?? '') : location
	useEffect(() => {
		return window.novelive.on('event', (envelope) => {
			if (envelope.event.type !== 'import.progress') return
			if (envelope.event.payload.projectDir !== progressKey) return
			setProgress(envelope.event.payload.stage)
		})
	}, [progressKey])

	const cancelActive = useCallback(() => {
		activeCall.current?.cancel()
		activeCall.current = undefined
		setBusy(false)
		setProgress(undefined)
	}, [])

	// 离开页面中止在途导入：后端随取消回滚，不留半个工程（IMP-3/IPC-11）。
	useEffect(() => {
		return () => {
			activeCall.current?.cancel()
			activeCall.current = undefined
		}
	}, [])

	async function run(action: () => Promise<void>) {
		setBusy(true)
		setError(undefined)
		try {
			await action()
		} catch (failure) {
			if (
				typeof failure === 'object' &&
				failure !== null &&
				'code' in failure &&
				failure.code === 'cancelled'
			)
				return
			setError(humanizeError(failure))
		} finally {
			setBusy(false)
			setProgress(undefined)
			activeCall.current = undefined
		}
	}

	const acceptSource = useCallback((path: string) => {
		// 自动填名只在创作者还没碰过作品名时生效：对话框应答是异步的，
		// 创作者可能在应答落定前已经开始输入/清空——晚到的自动填名
		// 绝不能覆盖创作者的手笔（把清空改回文件名会让「下一步」在
		// 作品名其实被清空的情况下错误放行）。
		setSource(path)
		setTitleState((current) =>
			titleTouched.current
				? current
				: fileName(path).replace(/\.(txt|epub|md|markdown|docx|pdf)$/i, ''),
		)
		setCandidates(undefined)
		setEncoding(undefined)
		setJoinPreview(undefined)
		setJoinConfirmed(false)
	}, [])

	const pickSource = () =>
		run(async () => {
			const [path] = await window.novelive.pickFiles('source')
			if (!path) return
			acceptSource(path)
		})
	const dropSource = (paths: string[]) => {
		const path = paths.find((item) =>
			sourceExtensions.includes(extensionOf(item)),
		)
		if (!path) {
			setError({
				message: t('这份文件不是支持的原文格式。'),
				hint: t('支持 TXT、EPUB、Markdown、DOCX、PDF'),
			})
			return
		}
		setError(undefined)
		acceptSource(path)
	}
	const removeSource = () => {
		setSource('')
		setCandidates(undefined)
		setEncoding(undefined)
		setJoinPreview(undefined)
		setJoinConfirmed(false)
	}
	const pickReferences = () =>
		run(async () => {
			const paths = await window.novelive.pickFiles('image')
			setReferences((current) =>
				[...new Set([...current, ...paths])].slice(0, 3),
			)
		})
	const dropReferences = (paths: string[]) => {
		const images = paths.filter((item) =>
			imageExtensions.includes(extensionOf(item)),
		)
		if (!images.length) {
			setError({ message: t('参考图只支持 PNG、JPG、WebP。') })
			return
		}
		setError(undefined)
		setReferences((current) =>
			[...new Set([...current, ...images])].slice(0, 3),
		)
	}
	const pickLocation = () =>
		run(async () => {
			const path = await window.novelive.pickFolder()
			if (path) setFolder(path)
		})
	const pickJoinTarget = () =>
		run(async () => {
			const projectDir = await window.novelive.pickFolder()
			if (!projectDir) return
			setJoinTarget(undefined)
			setJoinTargetError(undefined)
			try {
				setJoinTarget(
					await window.novelive.call('import.target', { projectDir }).promise,
				)
			} catch (failure) {
				// IMP-4：选择无效工程的错误贴在「已有工程」字段旁，不沉到页头。
				setJoinTargetError(humanizeError(failure).message)
			}
		})

	// IMP-7：加入系列确认前先取结构预览；预览失败（编码未知等）维持当前步骤，
	// 错误就地显示，创作者可以换文件或先选编码。
	const loadJoinPreview = (chosen?: Encoding) =>
		run(async () => {
			setJoinTargetError(undefined)
			const result = await window.novelive.call('import.previewJoin', {
				sourcePath: source,
				encoding: chosen ?? encoding,
			}).promise
			if (result.status === 'error') {
				setError(humanizeError(result))
				return
			}
			if (result.status === 'encoding') {
				// 编码多候选：先让创作者选编码，选定后重新预览。
				setCandidates(result.candidates)
				setEncoding(undefined)
				return
			}
			if (result.status === 'unsupported') {
				setError(humanizeError('no_extractable_text'))
				return
			}
			setJoinPreview(result)
		})

	const start = () =>
		run(async () => {
			// IMP-4：提交前重新校验 join 目标——选择后目标工程可能被移动或删除。
			if (joining && joinTarget) {
				try {
					await window.novelive.call('import.target', {
						projectDir: joinTarget.projectDir,
					}).promise
				} catch (failure) {
					setJoinTarget(undefined)
					setJoinPreview(undefined)
					setJoinConfirmed(false)
					setJoinTargetError(humanizeError(failure).message)
					return
				}
			}
			const call = window.novelive.call('import.file', {
				sourcePath: source,
				folder: joining ? (joinTarget?.projectDir ?? '') : location,
				title: joining ? (joinTarget?.title ?? '') : title.trim(),
				encoding,
				references: joining ? [] : references,
				join:
					joining && joinTarget
						? {
								projectDir: joinTarget.projectDir,
								seriesId: joinTarget.seriesId,
							}
						: undefined,
			})
			activeCall.current = call
			const result = await call.promise
			if (result.status === 'unsupported') {
				setError({
					...humanizeError('no_extractable_text'),
					hint: t('扫描版 PDF 暂不支持识别文字，请换用带文字的文件。'),
				})
				return
			}
			if (result.status === 'encoding') {
				setCandidates(result.candidates)
				setEncoding(undefined)
				return
			}
			if (result.status === 'joined') {
				setJoined(result)
				return
			}
			if (result.status === 'error') {
				if (
					joining &&
					(result.code === 'invalid_join_target' ||
						result.code === 'join_series_missing' ||
						result.code === 'join_series_invalid')
				) {
					// IMP-4：加入目标在提交时被拒，错误回到字段旁而不是页头。
					setJoinTarget(undefined)
					setJoinPreview(undefined)
					setJoinConfirmed(false)
					setJoinTargetError(humanizeError(result).message)
					return
				}
				setError(humanizeError(result))
				return
			}
			setWizard(result)
			setSelectedIllustrations(result.selectedIllustrations)
			setLayout(result.layout)
		})
	const finish = () =>
		run(async () => {
			if (!wizard || !layout) return
			const editedIllustrations =
				selectedIllustrations.length !== wizard.selectedIllustrations.length ||
				selectedIllustrations.some(
					(id) => !wizard.selectedIllustrations.includes(id),
				)
			// IMP-6：布局与后端建议一致、插图与开关都没动过时不再付一次完整重写。
			// 第 2 步的开关（自动定稿/第一章做完后停下）与分卷编辑只在 revise 里
			// 落盘——只要布局与后端最后一次写入的建议不同（哪怕只是翻了一个开关），
			// 就必须重写一次把设置写进 work.json，否则开关在界面上翻了、作品文件里
			// 还是旧值。
			const layoutUnchanged = sameLayout(layout, wizard.layout)
			const needsRevise = !layoutUnchanged || editedIllustrations
			if (needsRevise) {
				const call = window.novelive.call('import.revise', {
					projectDir: wizard.projectDir,
					layout: { ...layout, title: layout.title.trim() },
					selectedIllustrations,
				})
				activeCall.current = call
				const revised = await call.promise
				if (revised.status === 'error') {
					setError(humanizeError(revised))
					return
				}
			}
			// 制作不再随打开页面自动开始（D2）：向导的「开始制作」是显式起点。
			// 失败不挡导航（作品页的制作面板给出同一个开始入口），但绝不静默：
			// toast 告诉创作者开始没成功。配置无效的失败指到「请到制作面板手动
			// 开始」是死路——手动开始会以同样的错误再失败一次，真正的修复在
			// 设置里：此时 toast 换成持久的「前往模型设置」动作（与预检横幅
			// 同一深链），创作者修复后回到制作面板开始即可。
			const started = window.novelive.call('production.start', {
				workId: wizard.workId,
			})
			started.promise.catch((failure: unknown) => {
				const humanized = humanizeError(failure)
				if (commandError.check(failure) && failure.code === 'invalid_config') {
					toast(
						t('开始制作失败：{{detail}}', { detail: humanized.message }),
						TriangleAlert,
						{
							label: t('前往模型设置'),
							run: () => navigate('/settings/models?tab=roles'),
						},
					)
					return
				}
				toast(
					t('开始制作失败，请到制作面板手动开始。{{detail}}', {
						detail: humanized.message,
					}),
					TriangleAlert,
				)
			})
			navigate(workRoute('work', wizard.workId))
		})

	if (resuming === 'loading')
		return (
			<Page eyebrow={t('从原文开始')} title={t('新建工程')} width="form">
				<Card className={styles.cardBody}>
					<span className={styles.progressLine}>{t('正在恢复导入向导…')}</span>
				</Card>
			</Page>
		)

	if (resuming === 'reviewed') {
		// 核对已完成的作品直接指路到作品页：书库按工程目录反查 workId，
		// 找不到（绑定被移除等）才退回书库列表。
		const work = library.works.find(
			(entry) => entry.project?.directory === resumeDir,
		)
		return (
			<Page eyebrow={t('从原文开始')} title={t('新建工程')} width="form">
				<Card className={styles.cardBody}>
					<ErrorNotice error={humanizeError('import_reviewed')} />
					<div className={styles.footerActions}>
						<Button
							variant="primary"
							onClick={() =>
								navigate(work ? workRoute('work', work.workId) : '/')
							}
						>
							{work ? t('打开作品') : t('回到书库打开作品')}
						</Button>
					</div>
				</Card>
			</Page>
		)
	}

	if (joined)
		return (
			<Page
				eyebrow={t('从原文开始')}
				title={t('已加入系列')}
				width="form"
				actions={
					<Button
						variant="primary"
						onClick={() => navigate(workRoute('work', joined.workId))}
					>
						{t('进入作品')}
					</Button>
				}
			>
				<div className={styles.flow}>
					<Card
						className={styles.cardBody}
						aria-label={t('新增卷')}
						role="region"
					>
						{joined.volumes.map((volume) => (
							<div className={styles.fileRow} key={volume.volumeId}>
								<FileText
									aria-hidden="true"
									size={18}
									strokeWidth={1.8}
									className={styles.fileIcon}
								/>
								<span className={styles.fileName}>{volume.title}</span>
								<span className={styles.meta}>
									{t('{{chapters}} 章', { chapters: volume.chapters })}
								</span>
								{/* IMP-7：多卷加入时每一卷的作品都能直接到达，不再只有第一卷有入口 */}
								<Link
									className={styles.joinedWorkLink}
									to={workRoute('work', volume.workId)}
								>
									{t('打开')}
								</Link>
							</div>
						))}
					</Card>
				</div>
			</Page>
		)

	if (wizard && layout)
		return (
			<Review
				wizard={wizard}
				selectedIllustrations={selectedIllustrations}
				onSelectIllustrations={setSelectedIllustrations}
				layout={layout}
				busy={busy}
				error={error}
				progress={progress ? stageLabels[progress] : undefined}
				onCancel={busy ? cancelActive : undefined}
				onChange={setLayout}
				onFinish={finish}
			/>
		)

	// IMP-2：缺工程文件夹时把真正的阻碍说出来——不是「先选文件」，
	// 而是「先选工程文件夹」，并贴在字段旁。
	const missingLocation = !joining && !location
	const missingJoinTarget = joining && !joinTarget
	const ready =
		source &&
		(joining || title.trim()) &&
		!missingLocation &&
		!missingJoinTarget &&
		(!candidates || encoding) &&
		(!joining || (joinPreview !== undefined && joinConfirmed)) &&
		!busy
	const blocker = !source
		? t('先选至少一份原文文件')
		: missingLocation
			? t('先选择工程文件夹')
			: missingJoinTarget
				? t('先选择要加入的已有工程')
				: joining && !joinPreview
					? t('先预览新卷的划分')
					: joining && !joinConfirmed
						? t('先确认按预览的划分加入')
						: joining || title.trim()
							? undefined
							: t('先填写作品名')
	const next = (
		<Button
			variant="primary"
			icon={ArrowRight}
			disabled={!ready}
			loading={busy}
			onClick={() => void start()}
		>
			{t('下一步')}
		</Button>
	)
	return (
		<Page eyebrow={t('从原文开始')} title={t('新建工程')} width="form">
			<div className={styles.flow}>
				<WizardStepper current={0} />
				<ModelPreflightNotice />
				{error && <ErrorNotice error={error} />}
				<Card className={styles.cardBody}>
					<div className={styles.drops}>
						<DropZone
							icon={Upload}
							title={t('选择原文文件')}
							caption={t(
								'支持 TXT、EPUB、Markdown、DOCX、PDF，也可以直接拖进来',
							)}
							aria-label={t('选择原文')}
							disabled={busy}
							onPick={() => void pickSource()}
							onDropFiles={dropSource}
						/>
						<DropZone
							icon={ImagePlus}
							title={t('参考图（可选）')}
							caption={
								joining
									? t('参考图沿用已有工程')
									: t('最多 3 张，已选 {{length}} 张', {
											length: references.length,
										})
							}
							aria-label={t('添加图片')}
							disabled={busy || joining || references.length >= 3}
							onPick={() => void pickReferences()}
							onDropFiles={dropReferences}
						/>
					</div>
					{(source || (!joining && references.length > 0)) && (
						<div className={styles.files}>
							{source && (
								<FileRow
									path={source}
									icon={extIcon[extensionOf(source)] ?? FileText}
									tag={t('原文')}
									onRemove={removeSource}
								/>
							)}
							{!joining &&
								references.map((path) => (
									<FileRow
										key={path}
										path={path}
										icon={Image}
										tag={t('参考图')}
										onRemove={() =>
											setReferences((current) =>
												current.filter((item) => item !== path),
											)
										}
									/>
								))}
						</div>
					)}
					<div className={styles.grid}>
						<div className={styles.field}>
							<span className={styles.placementLabel}>
								<span
									className={`label-caps label-caps-zh ${styles.fieldLabel}`}
								>
									{t('放进哪里')}
								</span>
								<InfoTooltip
									label={t('放进哪里')}
									text={t(
										'加入已有系列时，新原文会成为下一卷并沿用原有角色、设定与素材。',
									)}
								/>
							</span>
							<RadioGroup
								value={joining ? 'existing' : 'new'}
								disabled={busy}
								onChange={(mode) => {
									setJoining(mode === 'existing')
									setJoinPreview(undefined)
									setJoinConfirmed(false)
								}}
								options={[
									{ value: 'new', label: t('新建系列') },
									{ value: 'existing', label: t('加入已有系列') },
								]}
							/>
						</div>
						{joining ? (
							<PickerField
								label={t('已有工程')}
								value={joinTarget?.projectDir ?? ''}
								placeholder={t('未选择')}
								error={joinTargetError}
								action={
									<Button
										size="sm"
										icon={FolderOpen}
										disabled={busy}
										onClick={() => void pickJoinTarget()}
									>
										{t('选择已有工程')}
									</Button>
								}
							/>
						) : (
							<PickerField
								label={t('工程文件夹')}
								value={location}
								placeholder={t('未设置')}
								error={
									missingLocation
										? t('还没有工程文件夹，请选择存放新工程的位置。')
										: undefined
								}
								action={
									<Button
										size="sm"
										icon={FolderOpen}
										disabled={busy}
										onClick={() => void pickLocation()}
									>
										{t('选择文件夹')}
									</Button>
								}
							/>
						)}
						{joining ? (
							joinTarget && (
								<div className={styles.field}>
									<span
										className={`label-caps label-caps-zh ${styles.fieldLabel}`}
									>
										{t('系列')}
									</span>
									<span className={styles.seriesValue}>
										{joinTarget.title.trim() || t('未命名系列')}
									</span>
								</div>
							)
						) : (
							<Field label={t('作品名')}>
								<TextInput value={title} onChange={setTitle} />
							</Field>
						)}
					</div>
					{joining && joinTarget && source && (
						<div className={styles.field}>
							<span className={`label-caps label-caps-zh ${styles.fieldLabel}`}>
								{t('新卷划分')}
							</span>
							{joinPreview ? (
								<div className={styles.joinPreview}>
									{joinPreview.volumes.map((volume) => (
										<div
											className={styles.joinPreviewVolume}
											key={volume.title}
										>
											<span className={styles.joinPreviewTitle}>
												{volume.title}
											</span>
											<span className={styles.joinPreviewChapters}>
												{volume.chapters.join(' · ')}
											</span>
										</div>
									))}
									<Checkbox
										checked={joinConfirmed}
										disabled={busy}
										onChange={setJoinConfirmed}
										label={t('按这个划分加入系列')}
									/>
								</div>
							) : (
								<div>
									<Button
										size="sm"
										variant="secondary"
										disabled={busy || !source}
										onClick={() => void loadJoinPreview()}
									>
										{t('预览新卷的划分')}
									</Button>
								</div>
							)}
						</div>
					)}
					{candidates && (
						<fieldset className={styles.encodings} aria-label={t('原文编码')}>
							<legend
								className={`label-caps label-caps-zh ${styles.fieldLabel}`}
							>
								{t('原文编码')}
							</legend>
							<p className={styles.encodingLead}>
								{t('自动识别失败，请选一个能正常显示原文的编码')}
							</p>
							<RadioGroup
								className={styles.encodingOptions}
								value={encoding ?? ''}
								onChange={(value) => {
									const next = value as Encoding
									setEncoding(next)
									if (joining && joinTarget && !joinPreview)
										void loadJoinPreview(next)
								}}
								options={candidates.map((candidate) => ({
									value: candidate.encoding,
									label: (
										<span className={styles.encodingOption}>
											<strong>{t(encodingNames[candidate.encoding])}</strong>
											<span className={styles.encodingPreview}>
												{candidate.preview}
											</span>
										</span>
									),
								}))}
							/>
						</fieldset>
					)}
					{busy && progress && (
						<div className={styles.progressCard}>
							<span className={styles.progressLine}>
								{t(stageLabels[progress])}
							</span>
							<span className={styles.progressTrack}>
								<ProgressBar
									active
									value={
										(importStages.indexOf(progress) + 1) / importStages.length
									}
									label={t(stageLabels[progress])}
								/>
							</span>
							<Button size="sm" variant="ghost" icon={X} onClick={cancelActive}>
								{t('取消')}
							</Button>
						</div>
					)}
				</Card>
				<footer className={styles.footer}>
					<span />
					{blocker && !busy ? <Tooltip text={blocker}>{next}</Tooltip> : next}
				</footer>
			</div>
		</Page>
	)
}
