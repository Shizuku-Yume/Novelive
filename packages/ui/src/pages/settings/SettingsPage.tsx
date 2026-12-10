import type { CloseAction, CommandOutput } from '@novelive/creator/contract'
import {
	AlertTriangle,
	BookOpen,
	ChevronRight,
	CircleCheck,
	Contrast,
	Cpu,
	ExternalLink,
	FolderOpen,
	Globe,
	type LucideIcon,
	Power,
	RefreshCw,
	RotateCcw,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Link, useOutletContext } from 'react-router-dom'
import { Button } from '../../components/Button'
import { Card } from '../../components/Card'
import { Banner, ConfirmDialog } from '../../components/Extended'
import { Details, ErrorNotice, LoadingState } from '../../components/Feedback'
import { CompactSelect } from '../../components/Form'
import { Modal } from '../../components/Modal'
import { Page } from '../../components/Page'
import { useToast } from '../../components/Toast'
import {
	formatConfigErrorReason,
	type HumanizedError,
	humanizeError,
} from '../../format/errors'
import { formatPath, useHomeDir } from '../../format/path'
import { localeNames, locales, msg, scoped } from '../../i18n'
import type { SettingsHost } from '../../shell/AppShell'
import { themes } from './ModelFields'
import { countConfiguredSlots, hasLegacyModels } from './models/presets'
import { ProductionSettings } from './production/ProductionSettings'
import styles from './SettingsPage.module.css'
import { type TestError, testError } from './test-error'

const t = scoped('settings')

const capabilities = [
	['generate', msg('文生图')],
	['transparent', msg('透明底')],
	['edit', msg('图片编辑')],
] as const

/**
 * 主要第三方组件许可一览；完整许可文本随应用分发
 * （打包版见 licenses/THIRD_PARTY_NOTICES.txt，可用右侧按钮打开原文）。
 */
const thirdPartyLicenses: ReadonlyArray<readonly [string, string]> = [
	['React & React DOM', 'MIT License'],
	['React Router', 'MIT License'],
	['lucide-react', 'ISC License'],
	['CodeMirror 6', 'MIT License'],
	['Electron', 'MIT License'],
	['sharp / libvips', 'LGPL-3.0-or-later'],
	['Real-ESRGAN', 'BSD-3-Clause License'],
	['upscayl-ncnn', 'AGPL-3.0 License'],
	['Noto Sans SC / Noto Serif SC', 'SIL Open Font License 1.1'],
]

type ImageTests = CommandOutput<'model.testImage'>
function IconTile({ icon: Icon }: { icon: LucideIcon }) {
	return (
		<span className={styles.icon}>
			<Icon aria-hidden="true" size={19} strokeWidth={1.8} />
		</span>
	)
}

export function ImageResults({ results }: { results: ImageTests }) {
	return (
		<section className={styles.results} aria-label={t('图片测试结果')}>
			{capabilities.map(([capability, title]) => {
				const result = results[capability]
				const error = result.ok ? undefined : testError(result.error)
				return (
					<div key={capability} className={styles.result}>
						<span
							className={`${styles.resultHead} ${result.ok ? styles.success : styles.error}`}
						>
							{result.ok ? (
								<CircleCheck size={14} strokeWidth={1.8} aria-hidden="true" />
							) : (
								<AlertTriangle size={14} strokeWidth={1.8} aria-hidden="true" />
							)}
							{t(title)} · {result.ok ? t('测试成功') : t('未通过')}
						</span>
						{result.ok ? (
							<img
								src={window.novelive.resourceUrl(result.thumbnail)}
								alt={t('{{title}}测试缩略图', { title: t(title) })}
							/>
						) : (
							<small
								className={styles.errorBadge}
								data-error-code={error?.code}
							>
								{error?.message}
								{error?.detail ? (
									<Details>
										<pre className={styles.errorDetail}>{error.detail}</pre>
									</Details>
								) : null}
							</small>
						)}
					</div>
				)
			})}
		</section>
	)
}

function SettingRow({
	title,
	icon,
	description,
	children,
}: {
	title: string
	icon: LucideIcon
	/** 行标题下的次级说明（与「模型配置」卡的 summary 小字同款）。 */
	description?: ReactNode
	children: ReactNode
}) {
	return (
		<div className={styles.row}>
			<IconTile icon={icon} />
			<span className={styles.rowMeta}>
				<strong>{title}</strong>
				{description}
			</span>
			{children}
		</div>
	)
}

export function SettingsPage() {
	const { config, updateConfig, resetConfig } = useOutletContext<SettingsHost>()
	const toast = useToast()
	const [error, setError] = useState<TestError>()
	const [resetting, setResetting] = useState(false)
	const [resetConfirm, setResetConfirm] = useState(false)
	const [about, setAbout] = useState<{ version: string; packaged: boolean }>()
	const [aboutError, setAboutError] = useState<HumanizedError>()
	const [checkingUpdates, setCheckingUpdates] = useState(false)
	const [licensesOpen, setLicensesOpen] = useState(false)
	const home = useHomeDir()
	const aboutHost = window.novelive.host.about
	const closeActionHost = window.novelive.host.closeAction
	const [closeAction, setCloseAction] = useState<CloseAction>('ask')
	useEffect(() => {
		if (!closeActionHost) return
		let active = true
		void closeActionHost.get().then((saved) => {
			if (active) setCloseAction(saved)
		})
		const off = window.novelive.on('window.closeActionChanged', (next) => {
			setCloseAction(next)
		})
		return () => {
			active = false
			off()
		}
	}, [closeActionHost])
	useEffect(() => {
		if (!aboutHost) return
		let active = true
		void aboutHost.info().then(
			(info) => {
				if (active) setAbout(info)
			},
			(failure) => {
				if (active) setAboutError(humanizeError(failure))
			},
		)
		return () => {
			active = false
		}
	}, [aboutHost])
	async function apply(action: () => Promise<unknown>) {
		setError(undefined)
		try {
			await action()
		} catch (failure) {
			setError(testError(failure))
		}
	}
	return (
		<Page title={t('设置')} width="form">
			<div className={styles.page}>
				{error && <ErrorNotice message={error.message} detail={error.detail} />}
				{!config ? (
					<LoadingState text={t('正在读取设置…')} />
				) : 'configError' in config ? (
					<div role="alert" className={styles.configError}>
						<Banner
							kind="error"
							action={
								<Button
									size="sm"
									variant="ghost"
									icon={RotateCcw}
									disabled={resetting}
									onClick={() => setResetConfirm(true)}
								>
									{t('重置配置')}
								</Button>
							}
						>
							<strong>{t('配置文件无法读取')}</strong>
							{formatConfigErrorReason(config.configError.reason)}
						</Banner>
						<Details>
							<span className={styles.path}>
								{formatPath(config.configError.path, home)}
							</span>
						</Details>
						<ConfirmDialog
							open={resetConfirm}
							title={t('重置配置')}
							message={t(
								'重置将清空全部供应商、角色分配、写手预设与高级设置，界面语言和默认工程位置也会恢复默认。无法读取的旧配置文件会保留 .bak 备份，之后可以手动找回。',
							)}
							confirmLabel={t('重置配置')}
							danger
							busy={resetting}
							onCancel={() => setResetConfirm(false)}
							onConfirm={() => {
								setResetting(true)
								void apply(async () => {
									await resetConfig()
									toast(t('配置已重置'), RotateCcw)
								}).finally(() => {
									setResetting(false)
									setResetConfirm(false)
								})
							}}
						/>
					</div>
				) : (
					<>
						<section aria-labelledby="model-settings">
							<h2 id="model-settings" className="label-caps label-caps-zh">
								{t('模型')}
							</h2>
							<Link
								to="/settings/models"
								aria-label={t('模型配置')}
								className={`glass-panel ${styles.card} ${styles.navCard} ${
									config.providers.length === 0 && !hasLegacyModels(config)
										? styles.navCardAttention
										: ''
								}`}
							>
								<IconTile icon={Cpu} />
								<span className={styles.summary}>
									<strong>{t('模型配置')}</strong>
									<small>
										{config.providers.length > 0
											? t(
													'{{providers}} 个供应商 · 已分配 {{assigned}} / 5 个模型角色',
													{
														providers: config.providers.length,
														assigned: countConfiguredSlots(config),
													},
												)
											: hasLegacyModels(config)
												? t(
														'已配置 {{assigned}} / 5 个模型角色 · 点击管理供应商',
														{ assigned: countConfiguredSlots(config) },
													)
												: t('尚未配置供应商与模型')}
									</small>
								</span>
								{countConfiguredSlots(config) === 5 ? (
									<span className={`${styles.navBadge} ${styles.configured}`}>
										{t('已就绪')}
									</span>
								) : config.providers.length === 0 &&
									!hasLegacyModels(config) ? (
									<span className={`${styles.navBadge} ${styles.navTag}`}>
										{t('需要配置')}
									</span>
								) : null}
								<ChevronRight
									className={styles.navChevron}
									size={17}
									strokeWidth={1.8}
									aria-hidden="true"
								/>
							</Link>
						</section>
						<section aria-labelledby="appearance-settings">
							<h2 id="appearance-settings" className="label-caps label-caps-zh">
								{t('界面')}
							</h2>
							<Card className={styles.appearance}>
								<SettingRow title={t('界面语言')} icon={Globe}>
									<CompactSelect
										aria-label={t('界面语言')}
										className={styles.rowSelect}
										options={locales.map((locale) => ({
											value: locale,
											label: localeNames[locale],
										}))}
										value={config.language}
										onChange={(language) =>
											void apply(() => updateConfig({ language }))
										}
									/>
								</SettingRow>
								<SettingRow title={t('主题')} icon={Contrast}>
									<CompactSelect
										aria-label={t('主题')}
										className={styles.rowSelect}
										options={themes.map(([value, name]) => ({
											value,
											label: t(name),
										}))}
										value={config.theme}
										onChange={(theme) =>
											void apply(() => updateConfig({ theme }))
										}
									/>
								</SettingRow>
								{closeActionHost && (
									<SettingRow title={t('关闭窗口时')} icon={Power}>
										<CompactSelect
											aria-label={t('关闭窗口时')}
											className={styles.rowSelect}
											options={[
												{ value: 'ask', label: t('每次询问') },
												{ value: 'tray', label: t('最小化到托盘') },
												{ value: 'quit', label: t('直接退出程序') },
											]}
											value={closeAction}
											onChange={(next) => {
												const value = next as CloseAction
												setCloseAction(value)
												void apply(() => closeActionHost.set(value))
											}}
										/>
									</SettingRow>
								)}
							</Card>
						</section>
						<section aria-labelledby="project-settings">
							<h2 id="project-settings" className="label-caps label-caps-zh">
								{t('工程')}
							</h2>
							<Card>
								<SettingRow
									title={t('工程文件夹')}
									icon={FolderOpen}
									description={
										<small
											className={styles.path}
											title={config.projectDir || undefined}
										>
											{config.projectDir
												? formatPath(config.projectDir, home)
												: t('未设置')}
										</small>
									}
								>
									<Button
										icon={FolderOpen}
										onClick={() =>
											void apply(async () => {
												const projectDir = await window.novelive.pickFolder()
												if (projectDir !== null)
													await updateConfig({ projectDir })
											})
										}
									>
										{t('更改')}
									</Button>
								</SettingRow>
							</Card>
						</section>
						<ProductionSettings
							config={config.production}
							image={config.models.image}
							update={updateConfig}
						/>
					</>
				)}
				<section aria-labelledby="about-settings">
					<h2 id="about-settings" className="label-caps label-caps-zh">
						{t('关于')}
					</h2>
					<Card className={styles.about}>
						<div className={styles.aboutBrand}>
							<IconTile icon={BookOpen} />
							<div className={styles.aboutNames}>
								<span className={styles.aboutTitleRow}>
									<strong>Novelive</strong>
									<small className={styles.aboutVersion}>
										{about ? `v${about.version} · ` : ''}AGPL-3.0
									</small>
								</span>
								<small className={styles.aboutTagline}>
									{t('把小说改编为视觉小说并直接游玩。')}
								</small>
							</div>
							{aboutHost && (
								<Button
									size="sm"
									variant="secondary"
									icon={RefreshCw}
									loading={checkingUpdates}
									className={styles.aboutUpdate}
									onClick={() => {
										setCheckingUpdates(true)
										void apply(() => aboutHost.checkUpdates()).finally(() =>
											setCheckingUpdates(false),
										)
									}}
								>
									{checkingUpdates ? t('正在检查…') : t('检查更新')}
								</Button>
							)}
						</div>
						{aboutError && <ErrorNotice error={aboutError} />}
						{aboutHost && (
							<div className={styles.aboutLinks}>
								<button
									type="button"
									onClick={() => void apply(() => aboutHost.open('license'))}
								>
									<ExternalLink
										size={12}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
									{t('开源许可')}
								</button>
								<button type="button" onClick={() => setLicensesOpen(true)}>
									<ExternalLink
										size={12}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
									{t('第三方许可')}
								</button>
								<button
									type="button"
									onClick={() => void apply(() => aboutHost.open('source'))}
								>
									<ExternalLink
										size={12}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
									{t('源代码')}
								</button>
							</div>
						)}
					</Card>
				</section>
			</div>
			<Modal
				open={licensesOpen}
				title={t('第三方许可')}
				onClose={() => setLicensesOpen(false)}
				width={520}
				footer={
					<>
						{about?.packaged && aboutHost ? (
							<Button
								variant="ghost"
								icon={ExternalLink}
								onClick={() =>
									void apply(async () => {
										await aboutHost.open('notices')
										setLicensesOpen(false)
									})
								}
							>
								{t('打开完整文本')}
							</Button>
						) : null}
						<Button variant="primary" onClick={() => setLicensesOpen(false)}>
							{t('关闭')}
						</Button>
					</>
				}
			>
				<div className={styles.licenses}>
					{thirdPartyLicenses.map(([name, license], index) => (
						<div
							key={name}
							className={styles.licenseRow}
							data-first={index === 0 || undefined}
						>
							<strong>{name}</strong>
							<span>{license}</span>
						</div>
					))}
				</div>
			</Modal>
		</Page>
	)
}
