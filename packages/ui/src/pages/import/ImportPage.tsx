import type { CommandInput, CommandOutput } from '@novelive/creator/contract'
import {
	ArrowRight,
	FileText,
	FolderOpen,
	Image,
	ImagePlus,
	TriangleAlert,
	Upload,
} from 'lucide-react'
import { useState } from 'react'
import { useNavigate, useOutletContext } from 'react-router-dom'
import { Button } from '../../components/Button'
import { Card } from '../../components/Card'
import { RadioGroup, Tooltip } from '../../components/Extended'
import { ErrorNotice } from '../../components/Feedback'
import { Field, TextInput } from '../../components/Form'
import { InfoTooltip } from '../../components/InfoTooltip'
import { ModelPreflightNotice } from '../../components/ModelPreflightNotice'
import { Page } from '../../components/Page'
import { useToast } from '../../components/Toast'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import type { SettingsHost } from '../../shell/AppShell'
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

export function ImportPage() {
	const { config } = useOutletContext<SettingsHost>()
	const navigate = useNavigate()
	const toast = useToast()
	const [source, setSource] = useState('')
	const [title, setTitle] = useState('')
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
	const [joined, setJoined] = useState<Extract<Result, { status: 'joined' }>>()
	const [layout, setLayout] = useState<ImportLayout>()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<HumanizedError>()
	const location =
		folder ?? (config && 'projectDir' in config ? config.projectDir : '')

	async function run(action: () => Promise<void>) {
		setBusy(true)
		setError(undefined)
		try {
			await action()
		} catch (failure) {
			setError(humanizeError(failure))
		} finally {
			setBusy(false)
		}
	}

	const pickSource = () =>
		run(async () => {
			const [path] = await window.novelive.pickFiles('source')
			if (!path) return
			setSource(path)
			setTitle(
				fileName(path).replace(/\.(txt|epub|md|markdown|docx|pdf)$/i, ''),
			)
			setCandidates(undefined)
			setEncoding(undefined)
		})
	const removeSource = () => {
		setSource('')
		setCandidates(undefined)
		setEncoding(undefined)
	}
	const pickReferences = () =>
		run(async () => {
			const paths = await window.novelive.pickFiles('image')
			setReferences((current) =>
				[...new Set([...current, ...paths])].slice(0, 3),
			)
		})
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
			setJoinTarget(
				await window.novelive.call('import.target', { projectDir }).promise,
			)
		})
	const start = () =>
		run(async () => {
			const result = await window.novelive.call('import.file', {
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
			}).promise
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
				setError(humanizeError(result))
				return
			}
			setWizard(result)
			setSelectedIllustrations(result.selectedIllustrations)
			setLayout(result.layout)
		})
	const finish = (revise: boolean) =>
		run(async () => {
			if (!wizard || !layout) return
			const confirm = layout.confirmWithReferences
			if (
				revise ||
				selectedIllustrations.length ||
				confirm !== wizard.layout.confirmWithReferences
			) {
				const revised = await window.novelive.call('import.revise', {
					projectDir: wizard.projectDir,
					layout: revise
						? { ...layout, title: layout.title.trim() }
						: { ...wizard.layout, confirmWithReferences: confirm },
					selectedIllustrations,
				}).promise
				if (revised.status === 'error') {
					setError(humanizeError(revised))
					return
				}
			}
			// 制作不再随打开页面自动开始（D2）：向导的「开始制作」是显式起点。
			// 失败不挡导航（作品页的制作面板给出同一个开始入口），但绝不静默：
			// toast 告诉创作者开始没成功，需要到制作面板手动开始。
			const started = window.novelive.call('production.start', {
				workId: wizard.workId,
			})
			started.promise.catch((failure: unknown) => {
				toast(
					t('开始制作失败，请到制作面板手动开始。{{detail}}', {
						detail: humanizeError(failure).message,
					}),
					TriangleAlert,
				)
			})
			navigate(workRoute('work', wizard.workId))
		})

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
				onChange={setLayout}
				onFinish={finish}
			/>
		)

	const ready =
		source &&
		(joining || title.trim()) &&
		(joining ? joinTarget : location) &&
		(!candidates || encoding) &&
		!busy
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
							caption={t('支持 TXT、EPUB、Markdown、DOCX、PDF')}
							aria-label={t('选择原文')}
							disabled={busy}
							onPick={() => void pickSource()}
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
						/>
					</div>
					{(source || (!joining && references.length > 0)) && (
						<div className={styles.files}>
							{source && (
								<FileRow
									path={source}
									icon={
										extIcon[
											fileName(source).split('.').pop()?.toLowerCase() ?? ''
										] ?? FileText
									}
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
								onChange={(mode) => setJoining(mode === 'existing')}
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
								onChange={(value) => setEncoding(value as Encoding)}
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
				</Card>
				<footer className={styles.footer}>
					<span />
					{!source && !ready ? (
						<Tooltip text={t('先选至少一份原文文件')}>{next}</Tooltip>
					) : (
						next
					)}
				</footer>
			</div>
		</Page>
	)
}
