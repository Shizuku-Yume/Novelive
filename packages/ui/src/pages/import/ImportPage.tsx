import {
	type CommandInput,
	type CommandOutput,
	commandError,
	type VisualIdea,
} from '@novelive/creator/contract'
import {
	ArrowLeft,
	ArrowRight,
	FileText,
	FolderOpen,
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
import { Checkbox, RadioGroup } from '../../components/Extended'
import { ErrorNotice } from '../../components/Feedback'
import { Field, TextInput } from '../../components/Form'
import { InfoTooltip } from '../../components/InfoTooltip'
import { ModelPreflightNotice } from '../../components/ModelPreflightNotice'
import { Page } from '../../components/Page'
import { useToast } from '../../components/Toast'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { i18n, msg, scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import type { ShellOutletContext } from '../../shell/AppShell'
import styles from './ImportPage.module.css'
import { chapterRanges, type ImportLayout } from './layout'
import { Review } from './Review'
import { SortableSourceList } from './SortableSourceList'
import {
	DropZone,
	encodingNames,
	extensionOf,
	extIcon,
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

/** 布局是否与后端建议完全一致（IMP-6）：包含章节范围与删章对比，防止改动被误判为未修改。 */
function sameLayout(a: ImportLayout, b: ImportLayout, paragraphs: number) {
	if (
		a.title.trim() !== b.title.trim() ||
		a.language !== b.language ||
		a.autoFinalize !== b.autoFinalize ||
		a.confirmFirstChapter !== b.confirmFirstChapter ||
		a.chapters.length !== b.chapters.length ||
		a.volumes.length !== b.volumes.length
	)
		return false
	for (let i = 0; i < a.volumes.length; i++) {
		if (
			a.volumes[i].title !== b.volumes[i].title ||
			a.volumes[i].start !== b.volumes[i].start
		)
			return false
	}
	for (let i = 0; i < a.chapters.length; i++) {
		if (a.chapters[i].title !== b.chapters[i].title) return false
		const ra = chapterRanges(a, i, paragraphs)
		const rb = chapterRanges(b, i, paragraphs)
		if (ra.length !== rb.length) return false
		for (let j = 0; j < ra.length; j++) {
			if (ra[j].start !== rb[j].start || ra[j].end !== rb[j].end) return false
		}
	}
	return true
}

function formatTagFor(path: string) {
	const ext = extensionOf(path)
	if (ext === 'markdown' || ext === 'md') return 'MD'
	return ext ? ext.toUpperCase() : t('原文')
}
export function ImportPage() {
	const { config, library } = useOutletContext<ShellOutletContext>()
	const navigate = useNavigate()
	const [searchParams] = useSearchParams()
	const toast = useToast()
	const [sources, setSources] = useState<string[]>([])
	const [title, setTitleState] = useState('')
	// 创作者一旦亲手碰过作品名（哪怕清空），自动填名就永久让位——
	// 对话框应答是异步的，晚到的文件名绝不能盖掉创作者的手笔。
	const titleTouched = useRef(false)
	const setTitle = (value: string) => {
		titleTouched.current = true
		setTitleState(value)
	}
	const [folder, setFolder] = useState<string>()
	const [visualIdea, setVisualIdea] = useState<VisualIdea>({ references: [] })
	const [selectedIllustrations, setSelectedIllustrations] = useState<string[]>(
		[],
	)
	const [candidates, setCandidates] = useState<Candidates>()
	const [encoding, setEncoding] = useState<Encoding>()
	const [wizard, setWizard] = useState<Wizard>()
	// 记住当前草稿工程对应的第一步输入签名，回退第一步未改文件时可直接切回核对/插图步，
	// 修改后再点「下一步」会自动清理未核对草稿并重新导入。
	const [importedSignature, setImportedSignature] = useState<string>()
	const [activeStep, setActiveStep] = useState<0 | 1 | 2>(0)
	const [maxStep, setMaxStep] = useState<0 | 1 | 2>(0)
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
	const defaultLanguage =
		(config && 'language' in config && config.language) ||
		i18n.language ||
		'zh-CN'
	const currentSignature = JSON.stringify({
		sources,
		location,
		title: title.trim(),
		encoding: encoding ?? '',
		joining,
		joinTarget: joinTarget?.projectDir ?? '',
	})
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
					setVisualIdea(result.visualIdea)
					setLayout(result.layout)
					setActiveStep(1)
					setMaxStep(2)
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

	const addSources = useCallback((paths: string[]) => {
		const valid = paths.filter((item) =>
			sourceExtensions.includes(extensionOf(item)),
		)
		if (!valid.length) return false
		setSources((prev) => {
			const next = [...prev]
			for (const path of valid) {
				if (!next.includes(path)) next.push(path)
			}
			if (!titleTouched.current && next.length > 0) {
				setTitleState(
					fileName(next[0]).replace(/\.(txt|epub|md|markdown|docx|pdf)$/i, ''),
				)
			}
			return next
		})
		setCandidates(undefined)
		setEncoding(undefined)
		setJoinPreview(undefined)
		setJoinConfirmed(false)
		return true
	}, [])

	const pickSource = () =>
		run(async () => {
			const picked = await window.novelive.pickFiles('source')
			if (!picked.length) return
			addSources(picked)
		})
	const dropSource = (paths: string[]) => {
		const added = addSources(paths)
		if (!added) {
			setError({
				message: t('这份文件不是支持的原文格式。'),
				hint: t('支持 TXT、EPUB、Markdown、DOCX、PDF'),
			})
			return
		}
		setError(undefined)
	}
	const removeSource = (path: string) => {
		setSources((prev) => prev.filter((item) => item !== path))
		setCandidates(undefined)
		setEncoding(undefined)
		setJoinPreview(undefined)
		setJoinConfirmed(false)
	}
	const reorderSources = (fromIndex: number, toIndex: number) => {
		if (fromIndex === toIndex) return
		setSources((prev) => {
			if (
				fromIndex < 0 ||
				fromIndex >= prev.length ||
				toIndex < 0 ||
				toIndex >= prev.length
			)
				return prev
			const next = [...prev]
			const [item] = next.splice(fromIndex, 1)
			next.splice(toIndex, 0, item)
			if (!titleTouched.current && next.length > 0) {
				setTitleState(
					fileName(next[0]).replace(/\.(txt|epub|md|markdown|docx|pdf)$/i, ''),
				)
			}
			return next
		})
		setJoinPreview(undefined)
		setJoinConfirmed(false)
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
			if (!sources.length) return
			setJoinTargetError(undefined)
			const result = await window.novelive.call('import.previewJoin', {
				sourcePath: sources[0],
				sourcePaths: sources,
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
			if (!sources.length) return
			// 回退第一步但未修改任何文件或位置：直接回到既有核对状态，不重复创建工程。
			if (
				!joining &&
				wizard &&
				layout &&
				importedSignature === currentSignature
			) {
				setActiveStep(1)
				return
			}
			// 回退第一步并修改了文件/名称/目录：先清理上次未核对的草稿工程，避免同名目录报错。
			if (!joining && wizard && !resumeDir) {
				await window.novelive.call('import.discard', {
					projectDir: wizard.projectDir,
				}).promise
				setWizard(undefined)
				setLayout(undefined)
				setImportedSignature(undefined)
				setMaxStep(0)
			}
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
				sourcePath: sources[0],
				sourcePaths: sources,
				folder: joining ? (joinTarget?.projectDir ?? '') : location,
				title: joining ? (joinTarget?.title ?? '') : title.trim(),
				language: defaultLanguage,
				encoding,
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
			setVisualIdea(result.visualIdea)
			setLayout(result.layout)
			setImportedSignature(currentSignature)
			setActiveStep(1)
			setMaxStep(2)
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
			// 还是旧值。视觉想法同理：只改了画风/补充要求/参考图也触发一次 revise。
			// 补充要求按落盘形状比较——后端只持久化非空白(trim 后)的文本，用户
			// 敲入又清空、或只敲了空白都不该白白付一次整卷重写。
			const layoutUnchanged = sameLayout(
				layout,
				wizard.layout,
				wizard.paragraphs,
			)
			const visualIdeaChanged =
				visualIdea.styleId !== wizard.visualIdea.styleId ||
				(visualIdea.extraStyleText?.trim() || undefined) !==
					wizard.visualIdea.extraStyleText ||
				visualIdea.references.length !== wizard.visualIdea.references.length ||
				visualIdea.references.some(
					(path) => !wizard.visualIdea.references.includes(path),
				)
			const needsRevise =
				!layoutUnchanged || editedIllustrations || visualIdeaChanged
			if (needsRevise) {
				const call = window.novelive.call('import.revise', {
					projectDir: wizard.projectDir,
					layout: { ...layout, title: layout.title.trim() },
					selectedIllustrations,
					visualIdea,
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

	const backToLibrary = (
		<Link to="/" className={styles.backLink}>
			<ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
			{t('返回书库')}
		</Link>
	)

	if (resuming === 'loading')
		return (
			<Page eyebrow={backToLibrary} title={t('新建工程')} width="form">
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
			<Page eyebrow={backToLibrary} title={t('新建工程')} width="form">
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
				eyebrow={backToLibrary}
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

	if (wizard && layout && activeStep > 0)
		return (
			<Review
				wizard={wizard}
				step={activeStep === 2 ? 2 : 1}
				canReturnToFiles={!resumeDir}
				onStepChange={(nextStep) => {
					if (nextStep === 0 && !resumeDir) {
						setActiveStep(0)
						return
					}
					if (nextStep === 1 || nextStep === 2) {
						setActiveStep(nextStep)
						setMaxStep((prev) => Math.max(nextStep, prev) as 0 | 1 | 2)
					}
				}}
				selectedIllustrations={selectedIllustrations}
				onSelectIllustrations={setSelectedIllustrations}
				visualIdea={visualIdea}
				onChangeVisualIdea={setVisualIdea}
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
	const hasSources = sources.length > 0
	const ready =
		hasSources &&
		(joining || title.trim()) &&
		!missingLocation &&
		!missingJoinTarget &&
		(!candidates || encoding) &&
		(!joining || (joinPreview !== undefined && joinConfirmed)) &&
		!busy
	const blocker = !hasSources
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
	const step0Reachable =
		!joining && wizard && layout && importedSignature === currentSignature
			? maxStep
			: 0
	const next = (
		<Button
			variant="primary"
			disabled={!ready}
			loading={busy}
			onClick={() => void start()}
		>
			{t('下一步')}
			<ArrowRight aria-hidden="true" size={16} strokeWidth={1.8} />
		</Button>
	)
	return (
		<Page eyebrow={backToLibrary} title={t('新建工程')} width="form">
			<div className={styles.flow}>
				<WizardStepper
					current={0}
					maxReachable={step0Reachable}
					disabled={busy}
					onSelectStep={(target) => {
						if (
							(target === 1 || target === 2) &&
							!joining &&
							wizard &&
							layout &&
							importedSignature === currentSignature
						) {
							setActiveStep(target)
						}
					}}
				/>
				<ModelPreflightNotice />
				{error && <ErrorNotice error={error} />}
				<Card className={styles.cardBody}>
					<div className={`${styles.drops} ${styles.dropsSingle}`}>
						<DropZone
							icon={Upload}
							title={
								hasSources
									? t('继续添加原文文件（已选 {{count}} 份）', {
											count: sources.length,
										})
									: t('选择原文文件（支持多选）')
							}
							caption={t(
								'支持同时选择或拖入多个 TXT、EPUB、Markdown、DOCX、PDF 文件，将按顺序合并为一个作品工程',
							)}
							aria-label={t('选择原文')}
							disabled={busy}
							onPick={() => void pickSource()}
							onDropFiles={dropSource}
						/>
					</div>
					{hasSources && (
						<SortableSourceList
							items={sources.map((path) => ({
								path,
								icon: extIcon[extensionOf(path)] ?? FileText,
								tag: formatTagFor(path),
							}))}
							disabled={busy}
							onReorder={reorderSources}
							onRemove={removeSource}
						/>
					)}
					<div className={styles.grid}>
						<div className={`${styles.field} ${styles.fieldFull}`}>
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
								<TextInput
									value={title}
									placeholder={t('默认使用文件名')}
									onChange={setTitle}
								/>
							</Field>
						)}
					</div>
					{joining && joinTarget && hasSources && (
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
										disabled={busy || !hasSources}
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
					{blocker && !busy && <span className={styles.hint}>{blocker}</span>}
					{next}
				</footer>
			</div>
		</Page>
	)
}
