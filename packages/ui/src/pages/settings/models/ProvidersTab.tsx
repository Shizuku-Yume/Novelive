import type { ConfigUpdate, MaskedConfig } from '@novelive/creator/contract'
import { KeyRound, Link2, Plus, Server, Sparkles } from 'lucide-react'
import { Button } from '../../../components/Button'
import { Banner, ConfirmDialog } from '../../../components/Extended'
import { Modal } from '../../../components/Modal'
import { scoped } from '../../../i18n'
import { formatLabel } from '../ModelFields'
import { ModelListCard } from './ModelListCard'
import styles from './ModelSettings.module.css'
import { ProviderConnectionCard } from './ProviderConnectionCard'
import {
	AddProviderModal,
	EditModelModal,
	FetchModelsModal,
} from './ProviderDialogs'
import {
	assignedSlotsForModel,
	coreSlotLabels,
	modelDisplayName,
} from './presets'
import { useProviders } from './useProviders'

const t = scoped('settings')

/** 接口地址必须是可解析的 http(s) URL；空串与非法地址在 rail 上给警告（CFG-7）。 */
function validHttpUrl(baseUrl: string): boolean {
	const trimmed = baseUrl.trim()
	if (!trimmed) return false
	try {
		const url = new URL(trimmed)
		return url.protocol === 'http:' || url.protocol === 'https:'
	} catch {
		return false
	}
}

export function ProvidersTab({
	config,
	addSignal,
	update,
	migrateLegacy,
	onDirtyChange,
}: {
	config: MaskedConfig
	addSignal: number
	update(patch: ConfigUpdate): Promise<MaskedConfig>
	migrateLegacy(): Promise<MaskedConfig>
	onDirtyChange?(dirty: boolean): void
}) {
	const {
		addOpen,
		setAddOpen,
		modelModal,
		setModelModal,
		fetchOpen,
		setFetchOpen,
		deletingProvider,
		setDeletingProvider,
		deletingModel,
		setDeletingModel,
		saving,
		enriching,
		migrating,
		tests,
		activeProvider,
		draft,
		setDraft,
		dirty,
		legacy,
		saveConnection,
		pendingProvider,
		pendingSelectId,
		requestSelectProvider,
		discardPendingSwitch,
		confirmPendingSwitch,
		handleAddProvider,
		handleDeleteProvider,
		handleSaveModel,
		handleAddFetchedModels,
		handleDeleteModel,
		handleTestModel,
		openFetchModal,
		handleEnrichModels,
		handleMigrateLegacy,
	} = useProviders({ config, addSignal, update, migrateLegacy, onDirtyChange })

	const deletingModelSlots =
		activeProvider && deletingModel
			? assignedSlotsForModel(config, activeProvider.id, deletingModel.id)
			: []

	return (
		<div className={styles.panel}>
			{legacy && (
				<Banner
					kind="info"
					icon={Sparkles}
					action={
						<Button
							size="sm"
							variant="primary"
							loading={migrating}
							onClick={() => void handleMigrateLegacy()}
						>
							{t('导入为供应商')}
						</Button>
					}
				>
					{t('检测到已有模型配置，可一键导入为供应商并保留全部角色分配。')}
				</Banner>
			)}

			{config.providers.length === 0 ? (
				<section className={`glass-panel ${styles.emptyWrap}`}>
					<span className={`glass-panel ${styles.emptyIcon}`}>
						<Server size={24} strokeWidth={1.8} aria-hidden="true" />
					</span>
					<h2 className={styles.emptyTitle}>{t('还没有添加供应商')}</h2>
					<Button
						variant="primary"
						icon={Plus}
						onClick={() => setAddOpen(true)}
					>
						{t('添加供应商')}
					</Button>
				</section>
			) : (
				<div className={styles.split}>
					<nav className={styles.rail} aria-label={t('供应商列表')}>
						{config.providers.map((provider) => {
							const active = provider.id === activeProvider?.id
							return (
								<button
									key={provider.id}
									type="button"
									className={styles.railItem}
									data-active={active || undefined}
									aria-current={active ? 'true' : undefined}
									onClick={() => requestSelectProvider(provider)}
								>
									<Server
										size={16}
										strokeWidth={1.8}
										className={styles.railIcon}
										aria-hidden="true"
									/>
									<span className={styles.railText}>
										<span className={styles.railName}>{provider.name}</span>
										<span className={styles.railSub}>
											{formatLabel(provider.format)}
										</span>
									</span>
									{!provider.apiKeyMasked && (
										<KeyRound
											size={13}
											strokeWidth={1.8}
											className={styles.railWarnIcon}
											aria-label={t('未填 Key')}
										/>
									)}
									{!validHttpUrl(provider.baseUrl) && (
										<Link2
											size={13}
											strokeWidth={1.8}
											className={styles.railWarnIcon}
											aria-label={t('接口地址无效')}
										/>
									)}
									<span className={styles.railCount}>
										{provider.models.length}
									</span>
								</button>
							)
						})}
					</nav>

					{activeProvider && draft && (
						<div className={styles.detail}>
							<ProviderConnectionCard
								provider={activeProvider}
								draft={draft}
								setDraft={setDraft}
								dirty={dirty}
								saving={saving}
								onSave={() => void saveConnection()}
								onDelete={setDeletingProvider}
							/>
							<ModelListCard
								config={config}
								provider={activeProvider}
								draft={draft}
								tests={tests}
								saving={saving}
								enriching={enriching}
								onEnrich={() => void handleEnrichModels()}
								onFetch={() => void openFetchModal()}
								onAddModel={() => setModelModal({ open: true })}
								onEditModel={(model) =>
									setModelModal({ open: true, editing: model })
								}
								onDeleteModel={setDeletingModel}
								onTestModel={(model) => void handleTestModel(model)}
							/>
						</div>
					)}
				</div>
			)}

			<AddProviderModal
				open={addOpen}
				busy={saving}
				onClose={() => setAddOpen(false)}
				onSubmit={handleAddProvider}
			/>

			{activeProvider && (
				<>
					<EditModelModal
						open={modelModal.open}
						provider={activeProvider}
						editing={modelModal.editing}
						defaultQuality={config.models.image.quality}
						defaultNativeMaxEdge={config.models.image.nativeMaxEdge}
						busy={saving}
						onClose={() => setModelModal({ open: false })}
						onSubmit={handleSaveModel}
					/>
					<FetchModelsModal
						open={fetchOpen}
						provider={activeProvider}
						busy={saving}
						onClose={() => setFetchOpen(false)}
						onAdd={handleAddFetchedModels}
					/>
				</>
			)}

			<ConfirmDialog
				open={Boolean(deletingProvider)}
				title={t('删除供应商')}
				message={
					deletingProvider
						? t('删除「{{name}}」后，使用该供应商的模型角色将变为未分配。', {
								name: deletingProvider.name,
							})
						: ''
				}
				confirmLabel={t('删除')}
				danger
				onCancel={() => setDeletingProvider(undefined)}
				onConfirm={() => {
					if (deletingProvider) void handleDeleteProvider(deletingProvider)
				}}
			/>

			<ConfirmDialog
				open={Boolean(deletingModel)}
				title={t('移除模型')}
				message={
					deletingModel
						? deletingModelSlots.length > 0
							? t(
									'「{{name}}」当前已分配给 {{roles}}，移除后对应角色将变为未分配。',
									{
										name: modelDisplayName(deletingModel),
										roles: deletingModelSlots
											.map((slot) => t(coreSlotLabels[slot]))
											.join(t('、')),
									},
								)
							: t('确定移除模型「{{name}}」吗？', {
									name: modelDisplayName(deletingModel),
								})
						: ''
				}
				confirmLabel={t('移除')}
				danger
				onCancel={() => setDeletingModel(undefined)}
				onConfirm={() => {
					if (deletingModel) void handleDeleteModel(deletingModel)
				}}
			/>

			<Modal
				open={Boolean(pendingProvider) || Boolean(pendingSelectId)}
				title={t('切换供应商')}
				width={420}
				closeDisabled={saving}
				onClose={discardPendingSwitch}
				footer={
					<>
						<Button
							variant="ghost"
							disabled={saving}
							onClick={discardPendingSwitch}
						>
							{t('取消')}
						</Button>
						<Button
							variant="danger"
							disabled={saving}
							onClick={() => void confirmPendingSwitch('discard')}
						>
							{t('放弃修改')}
						</Button>
						<Button
							variant="primary"
							loading={saving}
							onClick={() => void confirmPendingSwitch('save')}
						>
							{t('保存并切换')}
						</Button>
					</>
				}
			>
				<p>
					{t('「{{name}}」的连接设置有未保存的修改。', {
						name: activeProvider?.name ?? '',
					})}
				</p>
			</Modal>
		</div>
	)
}
