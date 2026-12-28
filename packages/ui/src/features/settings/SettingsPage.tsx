import type {
	CommandOutput,
	MaskedConfig,
	ProductionRole,
} from '@novelive/creator/contract'
import {
	ArrowRight,
	Feather,
	Folder,
	Gamepad2,
	Gauge,
	Info,
	ListChecks,
	NotebookText,
	Palette,
	Plus,
	Server,
	Settings,
	Settings2,
	SlidersHorizontal,
} from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useSearchParams } from 'react-router-dom'
import {
	Banner,
	Button,
	CREW_ROLE_IDS,
	CREW_ROLE_META,
	type CrewRoleId,
	ExpandableSearch,
	ListRow,
	LoadingState,
	Pane,
	ReadingColumn,
	RoleAvatar,
	SectionLabel,
	SegmentedTabs,
	WorkbenchPage,
} from '../../kit'
import type { LibrarySelection } from '../library'
import { Writer } from '../writer'
import { updateConfig } from './api'
import {
	Creation,
	WorkAppearance,
	WorkPreferences,
	WorkRules,
} from './Creation'
import { useSettingsDraft } from './drafts'
import { About, Advanced, General, PlayPreferences, Restore } from './General'
import { configErrorLabel, toolName } from './labels'
import { Models } from './Models'
import {
	HeaderSaveActions,
	HeaderSaveProvider,
	type HeaderSaveSpec,
	type PreferencesProps,
	useHeaderSave,
} from './Preferences'
import s from './Preferences.module.css'
import { Role } from './Role'
import { Workflow } from './Workflow'

function NavLabel() {
	const { t } = useTranslation('settings')
	return <>{t('设置')}</>
}
export const settingsRoute = {
	path: '/settings',
	nav: { path: '/settings', icon: Settings, label: <NavLabel /> },
	Component: SettingsPage,
} as const
type Props = {
	go: (path: string) => void
	back: () => void
	selectedWork?: LibrarySelection
	onSelectWork: (work: LibrarySelection) => void
	config?: CommandOutput<'config.get'>
	onConfig: (value: MaskedConfig) => void
}
export function SettingsPage(props: Props) {
	const { t } = useTranslation('settings')
	const { config, onConfig } = props
	if (!config) return <LoadingState />
	if ('configError' in config) {
		return (
			<WorkbenchPage title={t('设置')}>
				<Pane>
					<ReadingColumn width="form">
						<Banner kind="error" action={<Restore onReset={onConfig} />}>
							{configErrorLabel(config.configError.reason)}
						</Banner>
					</ReadingColumn>
				</Pane>
			</WorkbenchPage>
		)
	}
	return <Editor {...props} config={config} />
}
type Entry = {
	id: string
	label: string
	icon: ReactNode
	keywords?: string
	role?: CrewRoleId
}
function Editor(props: Props & { config: MaskedConfig }) {
	return (
		<HeaderSaveProvider>
			<EditorBody {...props} />
		</HeaderSaveProvider>
	)
}
function WriterSave(spec: HeaderSaveSpec) {
	useHeaderSave(spec)
	return null
}
function EditorBody({
	config,
	onConfig,
	selectedWork,
	onSelectWork,
	back,
}: Props & { config: MaskedConfig }) {
	const { t } = useTranslation('settings')
	const { pathname } = useLocation()
	const [params] = useSearchParams()
	const creating = params.get('returnTo') === '/create'
	const sample = creating && params.get('resume') === 'sample'
	const local = pathname === '/work-settings'
	const work = selectedWork && !selectedWork.imported ? selectedWork : undefined
	const [section, select] = useState(
		pathname === '/settings/models'
			? 'models'
			: pathname === '/settings/writer'
				? 'writer'
				: local
					? 'work'
					: 'general',
	)
	const [modelsTab, setModelsTab] = useState<'providers' | 'slots'>(
		params.get('tab') === 'roles' ? 'slots' : 'providers',
	)
	const firstSampleProvider = sample && !config.providers.length
	const [addingProvider, setAddingProvider] = useState(
		firstSampleProvider && section === 'models' && modelsTab === 'providers',
	)
	const [roleProvider, setRoleProvider] = useState<string>()
	const returnBinding = useRef<ProductionRole | null>(null)
	const showingModels = section === 'models' || !!roleProvider
	useEffect(() => {
		if (!roleProvider) return
		function returnToRole(event: KeyboardEvent) {
			if (
				event.key !== 'Escape' ||
				event.defaultPrevented ||
				document.querySelector(
					'[role="dialog"]:not([data-state="exit"]), [data-testid="shell-session"]',
				)
			)
				return
			event.preventDefault()
			setRoleProvider(undefined)
		}
		document.addEventListener('keydown', returnToRole)
		return () => document.removeEventListener('keydown', returnToRole)
	}, [roleProvider])
	const [query, search] = useState('')
	const [writerDraft, setWriterDraft] = useSettingsDraft('writer')
	const props: PreferencesProps = {
		config,
		save: async (patch) => {
			const saved = await updateConfig(patch)
			onConfig(saved)
			if (
				firstSampleProvider &&
				addingProvider &&
				patch.assignments?.writing &&
				saved.assignments.writing &&
				saved.providers[0]?.apiKeyLength
			)
				back()
		},
	}
	const crew: Entry[] = CREW_ROLE_IDS.map((role) => ({
		id: 'role-' + role,
		role,
		label: CREW_ROLE_META[role].label,
		icon: <RoleAvatar role={role} size="sm" decorative />,
		keywords: t('模型 工具 提示词 流程职责'),
	}))
	const workflow = {
		id: 'workflow',
		label: t('制作流程'),
		icon: <ListChecks size={16} />,
		keywords: t('门禁 预设 返修 失败处理 自定义检查'),
	}
	const groups: { title: string; items: Entry[] }[] = [
		{
			title: local ? t('本作') : '',
			items: local
				? [
						{
							id: 'work',
							label: t('作品设置'),
							icon: <Folder size={16} />,
							keywords: [
								t('名称 改编要求 输出分辨率'),
								t('配乐'),
								t('情绪'),
							].join(' '),
						},
						{
							id: 'appearance',
							label: t('外观与画风'),
							icon: <Palette size={16} />,
							keywords: t('主色 自定义标记 画风参考'),
						},
						{
							id: 'rules',
							label: t('作品规则'),
							icon: <NotebookText size={17} />,
							keywords: t('章节 职务 全组'),
						},
					]
				: [
						{
							id: 'general',
							label: t('通用'),
							icon: <Settings2 size={17} />,
							keywords: [
								t('界面语言 主题 关闭窗口时 桌面通知 提示音 重置配置'),
								t('作品文件夹'),
								t('每次询问'),
								t('最小化到托盘'),
								t('退出应用'),
								t('等待确认'),
								t('需要处理'),
								t('新章就绪'),
								t('制作完成'),
							].join(' '),
						},
						{
							id: 'models',
							label: t('模型与供应商'),
							icon: <Server size={16} />,
							keywords: [
								t('密钥 接口地址 角色模型 视觉模型'),
								t('供应商名称'),
								t('从接口获取'),
								t('接入点格式'),
								t('主模型'),
								t('快速模型'),
								t('写作模型'),
								t('图片模型'),
							].join(' '),
						},
					],
		},
		{ title: t('制作组'), items: crew },
		{
			title: t('制作'),
			items: local
				? [
						workflow,
						{
							id: 'writer',
							label: t('编剧预设'),
							icon: <Feather size={16} />,
							keywords: t('正则 备料 文风 试写'),
						},
					]
				: [
						workflow,
						{
							id: 'creation',
							label: t('创作默认'),
							icon: <SlidersHorizontal size={16} />,
							keywords: t(
								'改编方向 目标语言 演出密度 忠实度检查 文风审稿 输出分辨率',
							),
						},
						{
							id: 'writer',
							label: t('编剧预设'),
							icon: <Feather size={16} />,
							keywords: t('正则 备料 文风 试写'),
						},
						{
							id: 'advanced',
							label: t('制作高级'),
							icon: <Gauge size={16} />,
							keywords: t('文本并发 同时出图数 重试 后处理 放大档位'),
						},
					],
		},
		...(local
			? []
			: [
					{
						title: t('其他'),
						items: [
							{
								id: 'playback',
								label: t('游玩'),
								icon: <Gamepad2 size={17} />,
								keywords: [
									t('自动播放倍率 字号 全屏'),
									t('静音'),
									t('环境声'),
									t('配乐'),
								].join(' '),
							},
							{
								id: 'about',
								label: t('关于'),
								icon: <Info size={16} />,
								keywords: t('检查更新 开源许可 第三方许可 源代码'),
							},
						],
					},
				]),
	]
	const entries = groups.flatMap((g) => g.items)
	const current = entries.find((i) => i.id === section)
	const matches = (item: Entry) =>
		[item.label, item.keywords]
			.join(' ')
			.toLocaleLowerCase()
			.includes(query.trim().toLocaleLowerCase())
	const creatingBanner = creating ? (
		<Banner
			action={
				<Button icon={ArrowRight} onClick={back}>
					{sample ? t('返回样片') : t('返回新建作品')}
				</Button>
			}
		>
			{sample ? t('配置好模型后可继续看样片') : t('配好模型后回到新建作品')}
		</Banner>
	) : undefined
	return (
		<WorkbenchPage
			testId="settings"
			title={
				creating || roleProvider
					? t('模型与供应商')
					: local
						? t('作品设置')
						: t('设置')
			}
			context={
				roleProvider
					? current?.label
					: section === 'models' && !creating
						? t('模型与供应商')
						: local
							? work?.title
							: undefined
			}
			rail={creatingBanner}
			onBack={
				roleProvider
					? () => setRoleProvider(undefined)
					: pathname === '/settings/models' || local
						? back
						: undefined
			}
			backLabel={
				roleProvider
					? current?.label
					: sample
						? t('先看样片')
						: creating
							? t('新建作品')
							: undefined
			}
			tabs={
				showingModels ? (
					<SegmentedTabs
						ariaLabel={t('模型与供应商')}
						value={modelsTab}
						onChange={setModelsTab}
						items={[
							{
								value: 'providers',
								label: (
									<>
										<Server size={15} aria-hidden="true" />
										{t('供应商')}
									</>
								),
							},
							{
								value: 'slots',
								label: (
									<>
										<SlidersHorizontal size={15} aria-hidden="true" />
										{t('角色模型')}
									</>
								),
							},
						]}
					/>
				) : undefined
			}
			actions={
				<>
					<ExpandableSearch
						size="header"
						ariaLabel={t('搜索设置')}
						value={query}
						onChange={search}
					/>
					{showingModels &&
					modelsTab === 'providers' &&
					config.providers.length > 0 ? (
						<Button
							variant="primary"
							icon={Plus}
							onClick={() => setAddingProvider(true)}
						>
							{t('添加供应商')}
						</Button>
					) : (
						<HeaderSaveActions key={showingModels ? modelsTab : section} />
					)}
				</>
			}
		>
			<Pane
				width={240}
				padding="none"
				ariaLabel={t('设置导航')}
				contentClassName={creating ? s.returnNav : s.settingsNav}
			>
				{groups.map((group) => {
					const shown = group.items.filter(matches)
					return (
						shown.length > 0 && (
							<div key={group.title}>
								{group.title && (
									<SectionLabel className={s.navGroup}>
										{group.title}
									</SectionLabel>
								)}
								{shown.map((item) => (
									<ListRow
										key={item.id}
										testId={'nav-' + item.id}
										className={s.navItem}
										leading={
											<span className={item.role ? undefined : s.navGlyph}>
												{item.icon}
											</span>
										}
										title={
											<span
												className={
													section === item.id ? s.navCurrent : s.navText
												}
											>
												{item.label}
											</span>
										}
										selected={section === item.id}
										onClick={() => {
											search('')
											returnBinding.current = null
											setRoleProvider(undefined)
											select(item.id)
										}}
									/>
								))}
							</div>
						)
					)
				})}
				{!entries.some(matches) && (
					<Banner>{t('没有匹配的设置，请换个关键词。')}</Banner>
				)}
			</Pane>
			{showingModels ? (
				<Models
					{...props}
					tab={modelsTab}
					initialProvider={roleProvider ?? params.get('provider') ?? undefined}
					adding={addingProvider}
					firstSampleProvider={firstSampleProvider}
					onAddingChange={setAddingProvider}
					onTabChange={setModelsTab}
				/>
			) : (
				<Pane
					key={local ? work?.workId + section : section}
					padding="default"
					testId="settings-content"
				>
					<ReadingColumn width="form" className={s.formContent}>
						<h2 className={s.title}>
							{current?.role && (
								<RoleAvatar role={current.role} size="sm" decorative />
							)}
							{current?.label}
						</h2>
						{section === 'general' && <General {...props} onReset={onConfig} />}
						{section === 'advanced' && <Advanced {...props} />}
						{section === 'about' && <About />}
						{section === 'playback' && <PlayPreferences {...props} />}
						{section === 'creation' && <Creation {...props} />}
						{local && !work ? (
							<Banner>{t('请从制作台选择要设置的作品。')}</Banner>
						) : (
							<>
								{current?.role && (
									<Role
										{...props}
										key={current.role}
										role={current.role}
										workId={local ? work?.workId : undefined}
										local={local}
										onManagePresets={() => select('writer')}
										returnBinding={returnBinding}
										onProvider={(id, key) => {
											returnBinding.current = key
											setModelsTab('providers')
											setRoleProvider(id)
										}}
									/>
								)}
								{section === 'writer' && (
									<Writer
										toolName={toolName}
										workId={local ? work?.workId : undefined}
										pending={writerDraft}
										setPending={setWriterDraft}
										SaveActions={WriterSave}
									/>
								)}
								{section === 'workflow' && (
									<Workflow
										{...props}
										onEditDefaults={() => select(local ? 'work' : 'creation')}
										workId={local ? work?.workId : undefined}
									/>
								)}
								{work && section === 'work' && (
									<WorkPreferences
										{...props}
										work={work}
										onSelectWork={onSelectWork}
									/>
								)}
								{work && section === 'appearance' && (
									<WorkAppearance {...props} workId={work.workId} />
								)}
								{work && section === 'rules' && (
									<WorkRules workId={work.workId} />
								)}
							</>
						)}
					</ReadingColumn>
				</Pane>
			)}
		</WorkbenchPage>
	)
}
