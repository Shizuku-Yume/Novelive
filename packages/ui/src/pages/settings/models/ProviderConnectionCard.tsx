import type { MaskedModelProvider } from '@novelive/creator/contract'
import { Trash2 } from 'lucide-react'
import { Button } from '../../../components/Button'
import { Field, Select, TextInput } from '../../../components/Form'
import { scoped } from '../../../i18n'
import { ApiKeyInput, formatLabel, formatOptions } from '../ModelFields'
import styles from './ModelSettings.module.css'
import { type ProviderDraft, providerDraft } from './useProviders'

const t = scoped('settings')

/** 连接设置卡片：名称、接入点格式、接口地址、API Key 与保存/还原操作 */
export function ProviderConnectionCard({
	provider,
	draft,
	setDraft,
	dirty,
	saving,
	onSave,
	onDelete,
}: {
	provider: MaskedModelProvider
	draft: ProviderDraft
	setDraft(
		next: (prev: ProviderDraft | undefined) => ProviderDraft | undefined,
	): void
	dirty: boolean
	saving: boolean
	onSave(): void
	onDelete(provider: MaskedModelProvider): void
}) {
	return (
		<section
			className={`glass-panel ${styles.card}`}
			aria-label={t('连接设置')}
		>
			<div className={styles.cardHead}>
				<div className={styles.cardHeadTitle}>
					<h2>{provider.name}</h2>
					<span className={styles.countBadge}>
						{formatLabel(provider.format)}
					</span>
				</div>
				<div className={styles.cardHeadActions}>
					<Button
						size="sm"
						variant="ghost"
						icon={Trash2}
						disabled={saving}
						onClick={() => onDelete(provider)}
					>
						{t('删除')}
					</Button>
				</div>
			</div>
			<div className={styles.cardBody}>
				<fieldset className={styles.formGrid} disabled={saving}>
					<Field label={t('供应商名称')}>
						<TextInput
							value={draft.name}
							onChange={(name) =>
								setDraft((prev) => (prev ? { ...prev, name } : prev))
							}
						/>
					</Field>
					<Field label={t('接入点格式')}>
						<Select
							aria-label={t('接入点格式')}
							value={draft.format}
							options={formatOptions.map(([value, label]) => ({
								value,
								label: t(label),
							}))}
							onChange={(format) => {
								setDraft((prev) => (prev ? { ...prev, format } : prev))
							}}
						/>
					</Field>
					<div className={styles.fullSpan}>
						<Field label={t('接口地址')}>
							<TextInput
								value={draft.baseUrl}
								placeholder="https://…/v1"
								onChange={(baseUrl) =>
									setDraft((prev) => (prev ? { ...prev, baseUrl } : prev))
								}
							/>
						</Field>
					</div>
					<div className={styles.fullSpan}>
						<ApiKeyInput
							key={provider.id}
							providerId={provider.id}
							savedLength={provider.apiKeyLength}
							value={draft.apiKey}
							disabled={saving}
							onChange={(apiKey) =>
								setDraft((prev) => (prev ? { ...prev, apiKey } : prev))
							}
						/>
					</div>
				</fieldset>
				{dirty && (
					<div className={styles.formActions}>
						<Button
							size="sm"
							variant="ghost"
							disabled={saving}
							onClick={() => setDraft(() => providerDraft(provider))}
						>
							{t('还原')}
						</Button>
						<Button
							size="sm"
							variant="primary"
							loading={saving}
							onClick={onSave}
						>
							{t('保存')}
						</Button>
					</div>
				)}
			</div>
		</section>
	)
}
