import type {
	MaskedConfig,
	MaskedModelProvider,
	ProviderModel,
} from '@novelive/creator/contract'
import {
	AlertTriangle,
	Cable,
	CircleCheck,
	Database,
	Download,
	Eye,
	Image,
	PenLine,
	Plus,
	Trash2,
	X,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button, IconButton, Spinner } from '../../../components/Button'
import { Chip, Tooltip } from '../../../components/Extended'
import { Details } from '../../../components/Feedback'
import { scoped } from '../../../i18n'
import { ImageResults } from '../SettingsPage'
import styles from './ModelSettings.module.css'
import {
	assignedSlotsForModel,
	coreSlotLabels,
	formatTokenCount,
	modelDisplayName,
} from './presets'
import type { ModelTestState, ProviderDraft } from './useProviders'

const t = scoped('settings')

/** 模型列表卡片：模型行、行内测试反馈与补全/获取/添加操作 */
export function ModelListCard({
	config,
	provider,
	draft,
	tests,
	saving,
	enriching,
	onEnrich,
	onFetch,
	onAddModel,
	onEditModel,
	onDeleteModel,
	onTestModel,
}: {
	config: MaskedConfig
	provider: MaskedModelProvider
	draft: ProviderDraft
	tests: Record<string, ModelTestState>
	saving: boolean
	enriching: boolean
	onEnrich(): void
	onFetch(): void
	onAddModel(): void
	onEditModel(model: ProviderModel): void
	onDeleteModel(model: ProviderModel): void
	onTestModel(model: ProviderModel): void
}) {
	const { i18n } = useTranslation()
	return (
		<section
			className={`glass-panel ${styles.card}`}
			aria-label={t('模型列表')}
		>
			<div className={styles.cardHead}>
				<div className={styles.cardHeadTitle}>
					<h2>{t('模型列表')}</h2>
					<span className={styles.countBadge}>{provider.models.length}</span>
				</div>
				<div className={styles.cardHeadActions}>
					{provider.models.some((item) => item.kind === 'text') && (
						<Button
							size="sm"
							variant="ghost"
							icon={Database}
							loading={enriching}
							disabled={saving || enriching}
							onClick={onEnrich}
						>
							{t('补全信息')}
						</Button>
					)}
					<Button
						size="sm"
						icon={Download}
						disabled={saving || enriching || !draft.baseUrl.trim()}
						onClick={onFetch}
					>
						{t('获取模型')}
					</Button>
					<Button
						size="sm"
						variant="primary"
						icon={Plus}
						disabled={saving || enriching}
						onClick={onAddModel}
					>
						{t('添加模型')}
					</Button>
				</div>
			</div>

			{provider.models.length === 0 ? (
				<div className={styles.modelEmpty}>
					<span>{t('该供应商下还没有添加模型')}</span>
					<div className={styles.modelEmptyActions}>
						<Button size="sm" icon={Plus} onClick={onAddModel}>
							{t('手动添加模型')}
						</Button>
						{draft.baseUrl.trim() && (
							<Button
								size="sm"
								variant="ghost"
								icon={Download}
								onClick={onFetch}
							>
								{t('从接口获取')}
							</Button>
						)}
					</div>
				</div>
			) : (
				<div className={styles.modelList}>
					{provider.models.map((model) => {
						const key = `${provider.id}:${model.id}`
						const test = tests[key]
						const testing = test?.phase === 'testing'
						const images =
							test?.result && 'generate' in test.result
								? test.result
								: undefined
						const testOk =
							test?.phase === 'done' &&
							!test.error &&
							test.result &&
							(!images || Object.values(images).every((item) => item.ok))
						const slots = assignedSlotsForModel(config, provider.id, model.id)
						const display = modelDisplayName(model)
						const wanUnit =
							i18n.language.startsWith('zh') || i18n.language.startsWith('ja')
								? t('万')
								: undefined
						const ctxText = model.contextWindow
							? formatTokenCount(model.contextWindow, wanUnit)
							: undefined
						const outText = model.maxOutputTokens
							? formatTokenCount(model.maxOutputTokens, wanUnit)
							: ''
						const qualityLabels = {
							high: t('高'),
							medium: t('中'),
							low: t('低'),
						}
						const imageQuality = model.quality ?? config.models.image.quality
						const imageEdge =
							model.nativeMaxEdge ?? config.models.image.nativeMaxEdge
						const specText =
							model.kind === 'image'
								? t('质量 {{quality}} · 上限 {{edge}}', {
										quality: qualityLabels[imageQuality],
										edge: imageEdge,
									})
								: ctxText
									? outText
										? t('{{ctx}} 上下文 · {{out}} 输出', {
												ctx: ctxText,
												out: outText,
											})
										: t('{{ctx}} 上下文 · 默认输出', {
												ctx: ctxText,
											})
									: t('上下文未知 · 请在编辑中填写')

						return (
							<div key={model.id} className={styles.modelItem}>
								<div className={`hover-row ${styles.modelRow}`}>
									<div className={styles.modelInfo}>
										<div className={styles.modelTitleLine}>
											<span className={styles.modelName}>{display}</span>
											{display !== model.name && (
												<span className={styles.modelIdMono}>{model.name}</span>
											)}
											{slots.map((slot) => (
												<Chip key={slot}>{t(coreSlotLabels[slot])}</Chip>
											))}
										</div>
									</div>
									<div className={styles.modelSpecs}>
										<span className={styles.specText}>{specText}</span>
										{model.kind === 'image' ? (
											<Tooltip text={t('图片模型')}>
												<span
													role="img"
													className={styles.capIcon}
													aria-label={t('图片模型')}
												>
													<Image
														size={15}
														strokeWidth={1.8}
														aria-hidden="true"
													/>
												</span>
											</Tooltip>
										) : model.vision ? (
											<Tooltip text={t('支持识图')}>
												<span
													role="img"
													className={styles.capIcon}
													aria-label={t('支持识图')}
												>
													<Eye size={15} strokeWidth={1.8} aria-hidden="true" />
												</span>
											</Tooltip>
										) : null}
									</div>
									<div className={styles.modelActions}>
										<Button
											size="sm"
											variant="ghost"
											icon={testing ? X : Cable}
											onClick={() => onTestModel(model)}
										>
											{testing ? (
												<>
													<Spinner size={13} />
													{t('取消')}
												</>
											) : (
												t('测试')
											)}
										</Button>
										<IconButton
											icon={PenLine}
											label={t('编辑模型')}
											disabled={saving || enriching}
											onClick={() => onEditModel(model)}
										/>
										<IconButton
											icon={Trash2}
											label={t('删除模型')}
											disabled={saving || enriching}
											onClick={() => onDeleteModel(model)}
										/>
									</div>
								</div>
								{test?.phase === 'done' && (
									<div className={styles.inlineFeedback}>
										{test.error ? (
											<span
												role="status"
												className={`${styles.inlineStatus} ${styles.statusError}`}
												data-error-code={test.error.code}
											>
												<AlertTriangle
													size={14}
													strokeWidth={1.8}
													aria-hidden="true"
												/>
												{test.error.message}
												{test.error.detail && (
													<Details>
														<pre className={styles.errorDetail}>
															{test.error.detail}
														</pre>
													</Details>
												)}
											</span>
										) : testOk ? (
											<span
												role="status"
												className={`${styles.inlineStatus} ${styles.statusSuccess}`}
											>
												<CircleCheck
													size={14}
													strokeWidth={1.8}
													aria-hidden="true"
												/>
												{t('连接成功')}
											</span>
										) : null}
										{images && <ImageResults results={images} />}
									</div>
								)}
							</div>
						)
					})}
				</div>
			)}
		</section>
	)
}
