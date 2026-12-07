import { ChevronLeft, Plus, RotateCcw, Server, Sliders } from 'lucide-react'
import { useState } from 'react'
import {
	Link,
	useNavigate,
	useOutletContext,
	useSearchParams,
} from 'react-router-dom'
import { Button } from '../../../components/Button'
import { Banner, ConfirmDialog } from '../../../components/Extended'
import {
	Details,
	ErrorNotice,
	LoadingState,
} from '../../../components/Feedback'
import { Page } from '../../../components/Page'
import { Tabs, tabPanel } from '../../../components/Tabs'
import { useToast } from '../../../components/Toast'
import { formatConfigErrorReason } from '../../../format/errors'
import { formatPath, useHomeDir } from '../../../format/path'
import { scoped } from '../../../i18n'
import type { SettingsHost } from '../../../shell/AppShell'
import { type TestError, testError } from '../test-error'
import styles from './ModelSettings.module.css'
import { ProvidersTab } from './ProvidersTab'
import { RolesTab } from './RolesTab'

const t = scoped('settings')

type Tab = 'providers' | 'roles'

export function ModelSettingsPage() {
	const { config, updateConfig, resetConfig, migrateLegacyProviders } =
		useOutletContext<SettingsHost>()
	const [searchParams, setSearchParams] = useSearchParams()
	const tab: Tab = searchParams.get('tab') === 'roles' ? 'roles' : 'providers'
	const toast = useToast()
	const home = useHomeDir()
	const [addSignal, setAddSignal] = useState(0)
	const [resetting, setResetting] = useState(false)
	const [resetConfirm, setResetConfirm] = useState(false)
	const [error, setError] = useState<TestError>()
	// CFG-6：供应商连接草稿未保存时，切换页签 / 返回设置都要先确认。
	const [connectionDirty, setConnectionDirty] = useState(false)
	const [pendingTab, setPendingTab] = useState<Tab>()
	const [pendingLeave, setPendingLeave] = useState(false)
	const navigate = useNavigate()

	function setTab(next: Tab) {
		if (next !== tab && tab === 'providers' && connectionDirty) {
			setPendingTab(next)
			return
		}
		setSearchParams(next === 'providers' ? {} : { tab: next }, {
			replace: true,
		})
	}

	return (
		<Page
			title={t('模型配置')}
			width="list"
			eyebrow={
				<Link
					to="/settings"
					className={styles.backLink}
					onClick={(event) => {
						if (tab === 'providers' && connectionDirty) {
							event.preventDefault()
							setPendingLeave(true)
						}
					}}
				>
					<ChevronLeft size={14} strokeWidth={1.8} aria-hidden="true" />
					{t('设置')}
				</Link>
			}
			actions={
				config &&
				!('configError' in config) &&
				tab === 'providers' &&
				config.providers.length > 0 ? (
					<Button
						variant="primary"
						icon={Plus}
						onClick={() => setAddSignal((count) => count + 1)}
					>
						{t('添加供应商')}
					</Button>
				) : undefined
			}
		>
			<div className={styles.page}>
				{error && <ErrorNotice message={error.message} detail={error.detail} />}
				{!config ? (
					<LoadingState text={t('正在读取设置…')} />
				) : 'configError' in config ? (
					<div role="alert">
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
							<span>{formatPath(config.configError.path, home)}</span>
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
								setError(undefined)
								void resetConfig()
									.then(
										() => toast(t('配置已重置'), RotateCcw),
										(failure) => setError(testError(failure)),
									)
									.finally(() => {
										setResetting(false)
										setResetConfirm(false)
									})
							}}
						/>
					</div>
				) : (
					<>
						{!config.secretStorage.protected && (
							<div data-testid="secret-storage-warning">
								<Banner kind="warning">
									{t(
										'此设备上的系统钥匙串不可用，保存的 API Key 仅作混淆处理。请勿将本设备上的配置文件分享给他人。',
									)}
								</Banner>
							</div>
						)}
						<div className={styles.tabBar}>
							<Tabs
								id="model-settings"
								label={t('模型配置')}
								active={tab}
								onChange={setTab}
								tabs={[
									{ key: 'providers', label: t('供应商'), icon: Server },
									{ key: 'roles', label: t('模型角色'), icon: Sliders },
								]}
							/>
						</div>
						{tab === 'providers' ? (
							<div {...tabPanel('model-settings', 'providers')}>
								<ProvidersTab
									config={config}
									addSignal={addSignal}
									update={updateConfig}
									migrateLegacy={migrateLegacyProviders}
									onDirtyChange={setConnectionDirty}
								/>
							</div>
						) : (
							<div {...tabPanel('model-settings', 'roles')}>
								<RolesTab
									config={config}
									update={updateConfig}
									onGoProviders={() => setTab('providers')}
								/>
							</div>
						)}
					</>
				)}
				<ConfirmDialog
					open={pendingTab !== undefined}
					title={t('切换页签')}
					message={t(
						'当前供应商的连接设置有未保存的修改，切换页签将丢失这些修改。',
					)}
					confirmLabel={t('放弃修改')}
					danger
					onCancel={() => setPendingTab(undefined)}
					onConfirm={() => {
						const next = pendingTab
						setPendingTab(undefined)
						if (next) {
							setSearchParams(next === 'providers' ? {} : { tab: next }, {
								replace: true,
							})
						}
					}}
				/>
				<ConfirmDialog
					open={pendingLeave}
					title={t('离开模型配置')}
					message={t(
						'当前供应商的连接设置有未保存的修改，离开将丢失这些修改。',
					)}
					confirmLabel={t('放弃修改')}
					danger
					onCancel={() => setPendingLeave(false)}
					onConfirm={() => {
						setPendingLeave(false)
						navigate('/settings')
					}}
				/>
			</div>
		</Page>
	)
}
