import type { CommandError, CommandOutput } from '@novelive/creator/contract'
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
	RefreshCw,
	RotateCcw,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Link, useOutletContext } from 'react-router-dom'
import { Button } from '../../components/Button'
import { Card } from '../../components/Card'
import { Banner } from '../../components/Extended'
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
export type ReadableError = CommandError & { detail?: string }

export function readableError(error: unknown): ReadableError {
	const failure =
		error && typeof error === 'object' && 'code' in error
			? (error as CommandError)
			: undefined
	const code = failure?.code ?? 'internal'
	// 只有后端已本地化（或含 CJK）的 message 才能直接展示；
	// 英文原文等技术细节只能进折叠的「详细信息」。
	const readable =
		failure?.message &&
		('localized' in failure || /[\u3400-\u9fff]/.test(failure.message))
			? failure.message
			: undefined
	const detail =
		failure?.message && failure.message !== readable
			? failure.message
			: undefined
	const copy: Partial<Record<CommandError['code'], string>> = {
		auth: t('鉴权失败，请检查接口地址、API Key 和模型名。'),
		not_found: t('接口或模型不存在，请检查接口地址和模型名。'),
		network: t(
			'连接中断或服务暂不可用，请检查接口地址、API Key 和模型名后重试。',
		),
		moderation: t('请求被内容审核拒绝。'),
		context_limit: t('内容超出模型的上下文限制，请选择上下文更长的模型。'),
		reasoning_limit: t('模型用完了推理额度，未返回答案。请尝试其他模型。'),
		stale_revision: t('内容已改变，请刷新后重试。'),
		invalid_config:
			readable ?? t('配置无效，请检查接口地址、API Key、模型名和上下文长度。'),
		vision_unsupported:
			readable ??
			t(
				'该角色所选模型不支持图片输入，请在模型设置中开启识图或更换支持识图的模型。',
			),
		unsupported: readable ?? t('当前模型不支持此项。'),
		cancelled: t('已取消测试。'),
		creator_down: t('创作端已断开，重新连接后可再测试。'),
		internal: readable ?? t('操作失败，请重试。'),
	}
	// 模型测试只会产出上面的码；导入／工程错误码不可能出现在这里，
	// 真出现时也退回通用句而不是露枚举值。
	const message = copy[code] ?? readable ?? t('操作失败，请重试。')
	return detail ? { code, message, detail } : { code, message }
}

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
				const error = result.ok ? undefined : readableError(result.error)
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
	children,
}: {
	title: string
	icon: LucideIcon
	children: ReactNode
}) {
	return (
		<div className={styles.row}>
			<IconTile icon={icon} />
			<strong>{title}</strong>
			{children}
		</div>
	)
}

export function SettingsPage() {
	const { config, updateConfig, resetConfig } = useOutletContext<SettingsHost>()
	const toast = useToast()
	const [error, setError] = useState<ReadableError>()
	const [resetting, setResetting] = useState(false)
	const [about, setAbout] = useState<{ version: string; packaged: boolean }>()
	const [aboutError, setAboutError] = useState<HumanizedError>()
	const [checkingUpdates, setCheckingUpdates] = useState(false)
	const [licensesOpen, setLicensesOpen] = useState(false)
	const home = useHomeDir()
	const aboutHost = window.novelive.host.about
	useEffect(() => {
		if (!aboutHost) return
		let active = true
		aboutHost.info().then(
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
			setError(readableError(failure))
		}
	}
	return (
		<Page title={t('设置')} width={760}>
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
									onClick={() => {
										setResetting(true)
										void apply(async () => {
											await resetConfig()
											toast(t('配置已重置'), RotateCcw)
										}).finally(() => setResetting(false))
									}}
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
								className={`glass-panel ${styles.card} ${styles.navCard}`}
							>
								<IconTile icon={Cpu} />
								<span className={styles.summary}>
									<strong>{t('模型配置')}</strong>
									<small>
										{config.providers.length > 0
											? t(
													'{{providers}} 个供应商 · 已分配 {{assigned}} / 5 个角色',
													{
														providers: config.providers.length,
														assigned: countConfiguredSlots(config),
													},
												)
											: hasLegacyModels(config)
												? t('已配置 {{assigned}} / 5 个模型 · 点击管理供应商', {
														assigned: countConfiguredSlots(config),
													})
												: t('尚未配置供应商与模型')}
									</small>
								</span>
								{countConfiguredSlots(config) === 5 && (
									<span className={`${styles.navBadge} ${styles.configured}`}>
										{t('已就绪')}
									</span>
								)}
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
							</Card>
						</section>
						<section aria-labelledby="project-settings">
							<h2 id="project-settings" className="label-caps label-caps-zh">
								{t('工程')}
							</h2>
							<Card>
								<SettingRow title={t('默认工程位置')} icon={FolderOpen}>
									<small
										className={styles.path}
										title={config.projectDir || undefined}
									>
										{config.projectDir
											? formatPath(config.projectDir, home)
											: t('未设置')}
									</small>
									<Button
										size="sm"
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
								<button
									type="button"
									disabled={checkingUpdates}
									onClick={() => {
										setCheckingUpdates(true)
										void apply(() => aboutHost.checkUpdates()).finally(() =>
											setCheckingUpdates(false),
										)
									}}
								>
									<RefreshCw size={12} strokeWidth={1.8} aria-hidden="true" />
									{checkingUpdates ? t('正在检查…') : t('检查更新')}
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
