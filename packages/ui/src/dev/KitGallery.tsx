import {
	ArrowLeft,
	CircleCheck,
	Copy,
	Eye,
	EyeOff,
	FileUp,
	Inbox,
	Pencil,
	Plus,
	Search,
	Trash2,
	X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { i18n, type Locale, locales } from '../i18n'
import {
	Button,
	Card,
	Checkbox,
	Chip,
	Collapse,
	ColorInput,
	CompactSelect,
	EmptyState,
	ExpandableSearch,
	Field,
	FileDrop,
	FlowRail,
	FollowGlobalField,
	IconButton,
	KvRow,
	ListRow,
	MetaLine,
	NumberInput,
	Popover,
	ProgressMeter,
	ScrollArea,
	SectionLabel,
	SegmentedTabs,
	Select,
	Slider,
	Spinner,
	StatusTag,
	StatusWord,
	Stepper,
	Textarea,
	TextInput,
	Toggle,
} from '../kit'
import markDark from './gallery-mark-dark.svg'
import markLight from './gallery-mark-light.svg'
import {
	ChatDemoView,
	CompareView,
	DataWorkspaceView,
	UsageFeedbackView,
} from './KitCompositeViews'
import { COPY, type Lang } from './KitGallery.copy'
import styles from './KitGallery.module.css'
import { StandardMediaView, WorkbenchLayoutView } from './KitLayoutMediaViews'

/**
 * 控件画廊（/__dev/kit）：kit/controls 与 kit/content 全量原语的实物页，
 * 供 e2e-v8 行为断言与三档×亮暗截图矩阵使用。样例内容取自「雾港来信」式
 * 小说改编语境——不暴露内部字段名、错误码或原始 JSON。
 */

const LANG_ITEMS: readonly { value: Lang; label: string; testId: string }[] = [
	{ value: 'zh-CN', label: '简体中文', testId: 'kit-lang-zh-CN' },
	{ value: 'zh-TW', label: '繁體中文', testId: 'kit-lang-zh-TW' },
	{ value: 'en', label: 'English', testId: 'kit-lang-en' },
	{ value: 'ja', label: '日本語', testId: 'kit-lang-ja' },
]

const FLOW_STAGE_IDS = [
	'import',
	'outline',
	'illustrations',
	'style',
	'characters',
	'first-chapter',
	'serial',
] as const

type GalleryView =
	| 'controls'
	| 'standard'
	| 'workbench'
	| 'data'
	| 'usage'
	| 'compare'
	| 'chat'

const GALLERY_VIEWS: readonly GalleryView[] = [
	'controls',
	'standard',
	'workbench',
	'data',
	'usage',
	'compare',
	'chat',
]

export function KitGallery() {
	const [lang, setLang] = useLanguage()
	const copy = COPY[lang]
	const [theme, setTheme] = useTheme()

	const [searchParams, setSearchParams] = useSearchParams()
	const rawView = searchParams.get('view')
	const view: GalleryView = GALLERY_VIEWS.includes(rawView as GalleryView)
		? (rawView as GalleryView)
		: 'controls'
	const setView = (next: GalleryView) => {
		setSearchParams(next === 'controls' ? {} : { view: next }, {
			replace: true,
		})
	}

	const [search, setSearch] = useState('')
	const [tab, setTab] = useState<'all' | 'active' | 'done'>('all')
	const [flowStage, setFlowStage] = useState('')
	const [step, setStep] = useState(1)
	const [title, setTitle] = useState(copy.initialTitle)
	const [preset, setPreset] = useState('faithful')
	const [resolution, setResolution] = useState('2k')
	const [synopsis, setSynopsis] = useState(copy.initialSynopsis)
	const [concurrency, setConcurrency] = useState<number | '' | undefined>(2)
	const [density, setDensity] = useState(65)
	const [accent, setAccent] = useState('#3f6ea8')
	const [autoplay, setAutoplay] = useState(true)
	const [fidelity, setFidelity] = useState(true)
	const [review, setReview] = useState(false)
	const [proofread, setProofread] = useState<'verbatim' | 'para' | 'digest'>(
		'para',
	)
	const [secret, setSecret] = useState('')
	const [secretVisible, setSecretVisible] = useState(false)
	const [files, setFiles] = useState<string[]>([])
	const [customPace, setCustomPace] = useState(false)
	const [pace, setPace] = useState('steady')
	const [selectedRow, setSelectedRow] = useState(0)
	const [chip, setChip] = useState('role')
	const [collapseOpen, setCollapseOpen] = useState(false)
	const actions = useRef<HTMLButtonElement>(null)
	const [actionsOpen, setActionsOpen] = useState(false)
	const [lastAction, setLastAction] = useState('')

	return (
		<div className={styles.gallery} data-testid="kit-gallery">
			<header className={styles.header}>
				<img
					className={styles.brandMark}
					src={theme === 'dark' ? markDark : markLight}
					alt=""
					data-testid="kit-brand-img"
				/>
				<h1 className={styles.title} data-testid="kit-title">
					{copy.title}
				</h1>
				<SegmentedTabs
					items={[
						{
							value: 'controls' as const,
							label: copy.viewControls,
							testId: 'kit-view-controls',
						},
						{
							value: 'standard' as const,
							label: copy.viewStandard,
							testId: 'kit-view-standard',
						},
						{
							value: 'workbench' as const,
							label: copy.viewWorkbench,
							testId: 'kit-view-workbench',
						},
						{
							value: 'data' as const,
							label: copy.viewData,
							testId: 'kit-view-data',
						},
						{
							value: 'usage' as const,
							label: copy.viewUsage,
							testId: 'kit-view-usage',
						},
						{
							value: 'compare' as const,
							label: copy.viewCompare,
							testId: 'kit-view-compare',
						},
						{
							value: 'chat' as const,
							label: copy.viewChat,
							testId: 'kit-view-chat',
						},
					]}
					value={view}
					onChange={setView}
					ariaLabel={copy.title}
					size="sm"
				/>
				<SegmentedTabs
					items={LANG_ITEMS}
					value={lang}
					onChange={setLang}
					ariaLabel={copy.language}
					size="sm"
				/>
				<SegmentedTabs
					items={[
						{
							value: 'light' as const,
							label: copy.light,
							testId: 'kit-theme-light',
						},
						{
							value: 'dark' as const,
							label: copy.dark,
							testId: 'kit-theme-dark',
						},
					]}
					value={theme}
					onChange={setTheme}
					ariaLabel={copy.theme}
					size="sm"
				/>
				<ExpandableSearch
					value={search}
					onChange={setSearch}
					placeholder={copy.search}
					shortcut
					size="header"
					testId="kit-search"
				/>
			</header>
			{view === 'controls' ? (
				<ScrollArea className={styles.scroll}>
					<div className={styles.body}>
						<div className={styles.columns}>
							<div className={styles.colStack}>
								{/* Section 1 — 按钮与图标按钮 */}
								<section
									className={styles.section}
									data-testid="kit-sec-buttons"
								>
									<h2 className={styles.sectionTitle}>{copy.secButtons}</h2>
									<div className={styles.group}>
										<Button variant="primary" data-testid="kit-btn-primary">
											{copy.start}
										</Button>
										<Button variant="secondary" data-testid="kit-btn-secondary">
											{copy.save}
										</Button>
										<Button variant="ghost" data-testid="kit-btn-ghost">
											{copy.back}
										</Button>
										<Button variant="danger" data-testid="kit-btn-danger">
											{copy.abandon}
										</Button>
									</div>
									<div className={styles.group}>
										<Button
											variant="secondary"
											size="sm"
											data-testid="kit-btn-sm"
										>
											{copy.save}
										</Button>
										<Button disabled data-testid="kit-btn-disabled">
											{copy.disabled}
										</Button>
										<Button
											variant="primary"
											loading
											data-testid="kit-btn-loading"
										>
											{copy.submitting}
										</Button>
										<span data-testid="kit-spinner">
											<Spinner size={20} />
										</span>
									</div>
									<div className={styles.group}>
										<IconButton
											icon={Search}
											label={copy.search}
											variant="ghost"
											data-testid="kit-ib-md"
										/>
										<IconButton
											icon={Pencil}
											label={copy.save}
											variant="secondary"
											data-testid="kit-ib-secondary"
										/>
										<IconButton
											icon={Plus}
											label={copy.newWork}
											variant="primary"
											data-testid="kit-ib-primary"
										/>
										<IconButton
											icon={ArrowLeft}
											label={copy.back}
											variant="secondary"
											size="header"
											data-testid="kit-ib-header"
										/>
										<IconButton
											icon={X}
											label={copy.close}
											variant="ghost"
											size="sm"
											data-testid="kit-ib-sm"
										/>
									</div>
								</section>

								{/* Section 2 — 分段、流程轨与步骤 */}
								<section className={styles.section} data-testid="kit-sec-flow">
									<h2 className={styles.sectionTitle}>{copy.secFlow}</h2>
									<div className={styles.group} data-testid="kit-tabs-demo">
										<SegmentedTabs
											items={[
												{
													value: 'all' as const,
													label: copy.all,
													badge: 12,
													testId: 'kit-tab-all',
												},
												{
													value: 'active' as const,
													label: copy.active,
													badge: 3,
													testId: 'kit-tab-active',
												},
												{
													value: 'done' as const,
													label: copy.doneTab,
													badge: 9,
													testId: 'kit-tab-done',
												},
											]}
											value={tab}
											onChange={setTab}
											ariaLabel={copy.chapterList}
										/>
									</div>
									<div data-testid="kit-flowrail">
										<FlowRail
											items={FLOW_STAGE_IDS.map((id, index) => ({
												id,
												label: copy.flowStages[index] ?? id,
												status:
													index < 3
														? ('done' as const)
														: index === 3
															? ('current' as const)
															: ('upcoming' as const),
												onClick:
													index < 3
														? () => setFlowStage(copy.flowStages[index] ?? id)
														: undefined,
											}))}
											ariaLabel={copy.flowAria}
										/>
									</div>
									<p className={styles.note} data-testid="kit-flow-state">
										{flowStage ? copy.flowView(flowStage) : copy.flowView('—')}
									</p>
									<div data-testid="kit-stepper">
										<Stepper
											steps={copy.stepperSteps}
											current={step}
											onStepClick={setStep}
										/>
									</div>
								</section>

								{/* Section 4 — 内容与状态原语 */}
								<section
									className={styles.section}
									data-testid="kit-sec-content"
								>
									<h2 className={styles.sectionTitle}>{copy.secContent}</h2>
									<SectionLabel>{copy.chapterList}</SectionLabel>
									<Card padding="default" data-testid="kit-card">
										<div className={styles.rows}>
											{copy.rows.map((row, index) => (
												<ListRow
													key={row.title}
													leading={
														<span className={styles.rowNum}>{index + 1}</span>
													}
													title={row.title}
													subtitle={row.subtitle}
													trailing={
														index === 0 ? (
															<StatusWord tone="success">
																{copy.stPublished}
															</StatusWord>
														) : index === 1 ? (
															<StatusWord tone="accent">
																{copy.stProducing}
															</StatusWord>
														) : (
															<StatusTag tone="warning">
																{copy.stPending}
															</StatusTag>
														)
													}
													actions={
														<IconButton
															icon={Pencil}
															label={copy.save}
															size="sm"
															data-testid={`kit-row-action-${index + 1}`}
														/>
													}
													interactive
													selected={selectedRow === index}
													onClick={() => setSelectedRow(index)}
													testId={`kit-row-${index + 1}`}
												/>
											))}
										</div>
									</Card>
									<KvRow label={copy.statusRow} labelWidth="wide">
										<div
											className={styles.group}
											data-testid="kit-status-words"
										>
											<StatusWord tone="neutral">{copy.swDraft}</StatusWord>
											<StatusWord tone="accent">{copy.swQueued}</StatusWord>
											<StatusWord tone="success">{copy.swDone}</StatusWord>
											<StatusWord tone="warning">{copy.swPending}</StatusWord>
											<StatusWord tone="danger">{copy.swFailed}</StatusWord>
										</div>
									</KvRow>
									<div className={styles.group} data-testid="kit-status-tags">
										<StatusTag tone="neutral">{copy.stIdle}</StatusTag>
										<StatusTag tone="active">{copy.stPainting}</StatusTag>
										<StatusTag tone="success" icon={CircleCheck}>
											{copy.stPublished}
										</StatusTag>
										<StatusTag tone="warning">{copy.stPending}</StatusTag>
										<StatusTag tone="error">{copy.stFailed}</StatusTag>
										<StatusTag tone="active" busy>
											{copy.stAnalyzing}
										</StatusTag>
									</div>
									<div className={styles.group} data-testid="kit-chips">
										{(['role', 'scene', 'prop', 'world'] as const).map(
											(value, index) => (
												<Chip
													key={value}
													active={chip === value}
													aria-pressed={chip === value}
													onClick={() => setChip(value)}
												>
													{copy.chips[index]}
												</Chip>
											),
										)}
									</div>
									<div className={styles.stack} data-testid="kit-progress">
										<ProgressMeter
											value={0.62}
											ariaLabel={copy.pmIllustration}
											active
										/>
										<ProgressMeter
											value={0.4}
											size="sm"
											tone="success"
											ariaLabel={copy.pmChapter}
										/>
										<ProgressMeter indeterminate ariaLabel={copy.pmStyle} />
									</div>
									<MetaLine items={copy.meta} />
									<div className={styles.group}>
										<Button
											variant="secondary"
											size="sm"
											onClick={() => setCollapseOpen((open) => !open)}
											data-testid="kit-collapse-toggle"
										>
											{collapseOpen ? copy.collapseHide : copy.collapseShow}
										</Button>
										<Button
											ref={actions}
											aria-label={copy.chapterActions}
											aria-haspopup="dialog"
											aria-expanded={actionsOpen}
											size="sm"
											data-testid="kit-actions"
											onClick={() => setActionsOpen(!actionsOpen)}
										>
											{copy.moreActions}
										</Button>
										<Popover
											anchorRef={actions}
											open={actionsOpen}
											onClose={() => setActionsOpen(false)}
											size="auto"
											ariaLabel={copy.chapterActions}
											testId="kit-actions-popover"
										>
											<div className={styles.stack}>
												{[
													{ label: copy.ddRename, icon: Pencil },
													{ label: copy.ddCopy, icon: Copy },
													{ label: copy.ddDelete, icon: Trash2 },
												].map(({ label, icon }) => (
													<Button
														key={label}
														variant={icon === Trash2 ? 'danger' : 'ghost'}
														icon={icon}
														onClick={() => {
															setLastAction(label)
															setActionsOpen(false)
														}}
													>
														{label}
													</Button>
												))}
											</div>
										</Popover>
									</div>
									<p className={styles.note} data-testid="kit-action-state">
										{lastAction
											? copy.lastAction(lastAction)
											: copy.lastAction('—')}
									</p>
									<Collapse open={collapseOpen}>
										<p className={styles.note} data-testid="kit-collapse-body">
											{copy.collapseBody}
										</p>
									</Collapse>
									<div data-testid="kit-empty">
										<EmptyState
											icon={Inbox}
											title={copy.emptyTitle}
											text={copy.emptyText}
										/>
									</div>
								</section>
							</div>
							<div className={styles.colStack}>
								{/* Section 3 — 表单与输入控件 */}
								<section className={styles.section} data-testid="kit-sec-forms">
									<h2 className={styles.sectionTitle}>{copy.secForms}</h2>
									<Card>
										<div className={styles.formGrid}>
											<div data-testid="kit-kvrow-specimen">
												<KvRow label={copy.workTitle}>
													<div data-testid="kit-field-title">
														<TextInput value={title} onChange={setTitle} />
													</div>
												</KvRow>
											</div>
											<KvRow label={copy.preset}>
												<div data-testid="kit-field-preset">
													<Select
														value={preset}
														onChange={setPreset}
														options={[
															{ value: 'faithful', label: copy.presetFaithful },
															{
																value: 'condensed',
																label: copy.presetCondensed,
															},
															{ value: 'polished', label: copy.presetPolished },
														]}
													/>
												</div>
											</KvRow>
											<KvRow label={copy.resolution}>
												<div data-testid="kit-field-resolution">
													<CompactSelect
														value={resolution}
														onChange={setResolution}
														options={[
															{ value: '2k', label: '2K' },
															{ value: '4k', label: '4K' },
														]}
													/>
												</div>
											</KvRow>
											<KvRow
												label={copy.synopsis}
												align="start"
												className={styles.fieldWide}
											>
												<div data-testid="kit-field-synopsis">
													<Textarea
														value={synopsis}
														onChange={setSynopsis}
														rows={3}
													/>
												</div>
											</KvRow>
											<KvRow label={copy.concurrency}>
												<div data-testid="kit-field-concurrency">
													<NumberInput
														value={concurrency}
														onChange={setConcurrency}
														min={1}
														max={8}
														step={1}
														ariaLabel={copy.concurrency}
														suffix={copy.concurrencyUnit}
													/>
												</div>
											</KvRow>
											<KvRow label={copy.density}>
												<div data-testid="kit-field-density">
													<Slider
														value={density}
														onChange={setDensity}
														min={0}
														max={100}
														suffix="%"
														aria-label={copy.density}
													/>
												</div>
											</KvRow>
											<KvRow label={copy.accent}>
												<div data-testid="kit-field-accent">
													<ColorInput
														value={accent}
														onChange={setAccent}
														aria-label={copy.accent}
													/>
												</div>
											</KvRow>
											<KvRow label={copy.autoplay}>
												<div data-testid="kit-field-autoplay">
													<Toggle
														on={autoplay}
														onChange={setAutoplay}
														aria-label={copy.autoplay}
														data-testid="kit-toggle-autoplay"
													/>
												</div>
											</KvRow>
											<KvRow label={copy.checks}>
												<div
													className={styles.group}
													data-testid="kit-field-checks"
												>
													<Checkbox
														checked={fidelity}
														onChange={setFidelity}
														label={copy.fidelity}
													/>
													<Checkbox
														checked={review}
														onChange={setReview}
														label={copy.review}
													/>
												</div>
											</KvRow>
											<KvRow
												label={copy.proofread}
												className={styles.fieldWide}
											>
												<div data-testid="kit-field-proofread">
													<SegmentedTabs
														ariaLabel={copy.proofread}
														size="sm"
														value={proofread}
														onChange={setProofread}
														items={[
															{ value: 'verbatim', label: copy.proofVerbatim },
															{ value: 'para', label: copy.proofPara },
															{ value: 'digest', label: copy.proofDigest },
														]}
													/>
												</div>
											</KvRow>
											<KvRow label={copy.modelKey}>
												<div data-testid="kit-field-secret">
													<Field label={copy.modelKey} hint={copy.keyHint}>
														<div className={styles.secret}>
															<TextInput
																type={secretVisible ? 'text' : 'password'}
																value={secret}
																onChange={setSecret}
																aria-label={copy.modelKey}
															/>
															<IconButton
																icon={secretVisible ? EyeOff : Eye}
																label={
																	secretVisible
																		? copy.hideSecret
																		: copy.showSecret
																}
																size="sm"
																aria-pressed={secretVisible}
																onClick={() => setSecretVisible(!secretVisible)}
															/>
														</div>
													</Field>
												</div>
											</KvRow>
											<KvRow
												label={copy.sourceFiles}
												align="start"
												className={styles.fieldWide}
											>
												<div data-testid="kit-field-files">
													<FileDrop
														onFiles={(picked: File[]) =>
															setFiles(picked.map((file: File) => file.name))
														}
														accept=".epub,.txt,.pdf"
														multiple
														title={copy.fileTitle}
														description={copy.fileDesc}
														actionLabel={copy.fileAction}
														icon={<FileUp size={28} strokeWidth={1.5} />}
														testId="kit-filedrop"
													/>
													<p
														className={styles.note}
														data-testid="kit-files-state"
													>
														{copy.filesPicked(files)}
													</p>
												</div>
											</KvRow>
											<KvRow label={copy.pace} className={styles.fieldWide}>
												<div data-testid="kit-field-pace">
													<FollowGlobalField
														label={copy.pace}
														globalValue={copy.paceGlobalValue}
														isCustom={customPace}
														onModeChange={setCustomPace}
														testId="kit-follow-global"
													>
														<Select
															value={pace}
															onChange={setPace}
															options={[
																{ value: 'steady', label: copy.paceSteady },
																{ value: 'rush', label: copy.paceRush },
																{ value: 'polish', label: copy.pacePolish },
															]}
														/>
													</FollowGlobalField>
												</div>
											</KvRow>
										</div>
									</Card>
								</section>

								{/* Section 5 — 下沉表面与系列色 */}
								<section
									className={styles.section}
									data-testid="kit-sec-surfaces"
								>
									<h2 className={styles.sectionTitle}>{copy.secSurfaces}</h2>
									<div className={styles.sunkenPanel}>
										<p
											className={styles.sunkenNote}
											data-testid="kit-sunken-note"
										>
											{copy.sunkenNote}
										</p>
										<div className={styles.swatches}>
											<span className={styles.swatchLabel}>
												{copy.seriesLabel}
											</span>
											{(
												[
													styles.swatchC1,
													styles.swatchC2,
													styles.swatchC3,
													styles.swatchC4,
													styles.swatchC5,
													styles.swatchC6,
												] as const
											).map((swatch, index) => (
												<span
													key={swatch}
													className={`${styles.swatch} ${swatch}`}
													data-testid={`kit-series-c${index + 1}`}
												/>
											))}
										</div>
									</div>
								</section>
							</div>
						</div>
					</div>
				</ScrollArea>
			) : (
				<div className={styles.viewStage}>
					{view === 'standard' ? (
						<StandardMediaView lang={lang} />
					) : view === 'usage' ? (
						<UsageFeedbackView lang={lang} />
					) : (
						<div className={styles.frameBody} data-testid="kit-t2-frame">
							<aside
								className={styles.frameSidebar}
								aria-hidden="true"
								data-testid="kit-t2-sidebar"
							>
								<div className={styles.frameBrand}>
									<img
										className={styles.brandMark}
										src={theme === 'dark' ? markDark : markLight}
										alt=""
									/>
									<span>NOVELIVE</span>
								</div>
								<div className={styles.frameNavGroup}>
									{copy.shellNav.map((label) => (
										<span key={label} className={styles.frameNavItem}>
											{label}
										</span>
									))}
								</div>
								<span className={styles.frameSectionLabel}>
									{copy.shellWorkLabel}
								</span>
								<div className={styles.frameWorkItem}>{copy.initialTitle}</div>
								<div className={styles.frameNavGroup}>
									{copy.shellWorkNav.map((label, idx) => (
										<span
											key={label}
											className={styles.frameNavItem}
											data-active={idx === 0 || undefined}
										>
											{label}
										</span>
									))}
								</div>
								<div className={styles.frameQueue}>{copy.shellQueue}</div>
							</aside>
							<div className={styles.frameMain}>
								{view === 'workbench' ? (
									<WorkbenchLayoutView lang={lang} />
								) : view === 'data' ? (
									<DataWorkspaceView lang={lang} />
								) : view === 'compare' ? (
									<CompareView lang={lang} />
								) : (
									<ChatDemoView lang={lang} />
								)}
							</div>
						</div>
					)}
				</div>
			)}
		</div>
	)
}

/**
 * 画廊页四语切换：同时驱动全局 i18n（kit 原语内 scoped('kit') 的真实翻译）
 * 与 <html lang>；languageChanged 订阅保证 i18n.t() 取值的原语随语言重渲染。
 */
function useLanguage(): [Lang, (lang: Lang) => void] {
	const [lang, setLangState] = useState<Lang>(() =>
		locales.includes(i18n.language as Locale)
			? (i18n.language as Lang)
			: 'zh-CN',
	)
	const [, bump] = useState(0)
	useEffect(() => {
		const rerender = () => bump((n) => n + 1)
		i18n.on('languageChanged', rerender)
		return () => {
			i18n.off('languageChanged', rerender)
		}
	}, [])
	useEffect(() => {
		document.documentElement.lang = lang
		if (i18n.language !== lang) void i18n.changeLanguage(lang)
	}, [lang])
	const setLang = (next: Lang) => {
		void i18n.changeLanguage(next)
		setLangState(next)
	}
	return [lang, setLang]
}

/**
 * 画廊页主题：写入并跟随 <html data-theme>——MutationObserver 让 e2e 侧
 * 直接改属性（shoot.setTheme）时，分段选择器仍能保持高亮同步。
 */
function useTheme(): ['light' | 'dark', (theme: 'light' | 'dark') => void] {
	const [theme, setThemeState] = useState<'light' | 'dark'>('light')
	useEffect(() => {
		const root = document.documentElement
		if (root.dataset.theme !== 'light' && root.dataset.theme !== 'dark') {
			root.dataset.theme = 'light'
		}
		setThemeState(root.dataset.theme === 'dark' ? 'dark' : 'light')
		const observer = new MutationObserver(() => {
			const next = root.dataset.theme
			if (next === 'light' || next === 'dark') setThemeState(next)
		})
		observer.observe(root, {
			attributes: true,
			attributeFilter: ['data-theme'],
		})
		return () => observer.disconnect()
	}, [])
	useEffect(() => {
		document.documentElement.dataset.theme = theme
	}, [theme])
	return [theme, setThemeState]
}
