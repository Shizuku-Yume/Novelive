import { ChevronLeft, Plus, RotateCcw, Server, Sliders } from 'lucide-react'
import { useState } from 'react'
import { Link, useOutletContext, useSearchParams } from 'react-router-dom'
import { Button } from '../../../components/Button'
import { Banner } from '../../../components/Extended'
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
import { type ReadableError, readableError } from '../readable-error'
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
	const [error, setError] = useState<ReadableError>()

	function setTab(next: Tab) {
		setSearchParams(next === 'providers' ? {} : { tab: next }, {
			replace: true,
		})
	}

	return (
		<Page
			title={t('模型配置')}
			width={960}
			eyebrow={
				<Link to="/settings" className={styles.backLink}>
					<ChevronLeft size={14} strokeWidth={1.8} aria-hidden="true" />
					{t('设置')}
				</Link>
			}
			actions={
				config && !('configError' in config) && tab === 'providers' ? (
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
									onClick={() => {
										setResetting(true)
										setError(undefined)
										void resetConfig()
											.then(
												() => toast(t('配置已重置'), RotateCcw),
												(failure) => setError(readableError(failure)),
											)
											.finally(() => setResetting(false))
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
							<span>{formatPath(config.configError.path, home)}</span>
						</Details>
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
			</div>
		</Page>
	)
}
