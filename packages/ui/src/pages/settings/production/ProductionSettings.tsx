import type {
	ConfigUpdate,
	MaskedConfig,
	WriterPreset,
	WriterSettings,
} from '@novelive/creator/contract'
import { Check, ChevronDown, Copy, PenLine, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Button } from '../../../components/Button'
import { Collapse } from '../../../components/Collapse'
import { ConfirmDialog } from '../../../components/Extended'
import { ErrorNotice } from '../../../components/Feedback'
import { Field, TextInput } from '../../../components/Form'
import { useToast } from '../../../components/Toast'
import { scoped } from '../../../i18n'
import { type ReadableError, readableError } from '../readable-error'
import styles from '../SettingsPage.module.css'
import { WriterPresetEditor } from './WriterPresetEditor'

const t = scoped('settings')

export function ProductionSettings({
	config,
	update,
}: {
	config: MaskedConfig['production']
	update(patch: ConfigUpdate): Promise<MaskedConfig>
}) {
	const toast = useToast()
	const [open, setOpen] = useState(false)
	const [busy, setBusy] = useState(false)
	const [notice, setNotice] = useState<'saved' | 'failed'>()
	const [failureError, setFailureError] = useState<ReadableError>()
	const [editing, setEditing] = useState<WriterPreset>()
	const [deleting, setDeleting] = useState<WriterPreset>()
	const [textConcurrency, setTextConcurrency] = useState(
		String(config.textConcurrency ?? 6),
	)
	const { writer } = config
	async function save(production: NonNullable<ConfigUpdate['production']>) {
		setBusy(true)
		setNotice(undefined)
		try {
			await update({ production })
			setNotice('saved')
			return true
		} catch (failure) {
			setNotice('failed')
			setFailureError(readableError(failure))
			return false
		} finally {
			setBusy(false)
		}
	}

	function saveWriter(patch: Partial<WriterSettings>) {
		return save({ writer: { ...writer, ...patch } })
	}

	return (
		<section aria-labelledby="production-settings">
			<h2 id="production-settings" className={styles.advanced}>
				<button
					className={styles.expand}
					type="button"
					aria-label={t('高级设置')}
					aria-expanded={open}
					aria-controls="production-settings-panel"
					onClick={() => setOpen((value) => !value)}
				>
					<span className="label-caps label-caps-zh">{t('高级')}</span>{' '}
					<span className="nl-chevron" data-open={open}>
						<ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
					</span>
				</button>
			</h2>
			<Collapse open={open}>
				<div className={styles.cards} id="production-settings-panel">
					<section
						className={`glass-panel ${styles.card}`}
						aria-label={t('文本并发')}
					>
						<Field
							label={t('文本并发')}
							hint={t(
								'同时进行文本模型请求的数量上限，调高可加快制作，受供应商限速影响。',
							)}
						>
							<TextInput
								type="number"
								min={1}
								max={64}
								step={1}
								value={textConcurrency}
								disabled={busy}
								onChange={setTextConcurrency}
								onBlur={() => {
									const parsed = Number(textConcurrency)
									if (
										Number.isSafeInteger(parsed) &&
										parsed >= 1 &&
										parsed <= 64 &&
										parsed !== (config.textConcurrency ?? 6)
									) {
										void save({ textConcurrency: parsed })
									} else {
										setTextConcurrency(String(config.textConcurrency ?? 6))
									}
								}}
							/>
						</Field>
					</section>
					<section
						className={`glass-panel ${styles.card} ${styles.presets}`}
						aria-label={t('写手预设')}
					>
						<div className={styles.presetsHead}>
							<strong>{t('写手预设')}</strong>
							<Button
								size="sm"
								icon={Plus}
								disabled={busy || Boolean(editing)}
								onClick={() =>
									setEditing({
										id: crypto.randomUUID(),
										name: '',
										style: '',
										constraints: '',
										replacements: [],
									})
								}
							>
								{t('新建预设')}
							</Button>
						</div>
						<div className={styles.presetList}>
							{writer.presets.map((preset) => {
								const isDefault = writer.defaultPresetId === preset.id
								return (
									<div
										className={`hover-row ${styles.presetRow}`}
										key={preset.id}
									>
										<strong className={styles.presetName}>{preset.name}</strong>
										{isDefault ? (
											<span className={styles.presetDefault}>
												{t('全局默认')}
											</span>
										) : null}
										<span className="row-actions">
											{!isDefault ? (
												<Button
													size="sm"
													variant="ghost"
													icon={Check}
													disabled={busy || Boolean(editing)}
													onClick={() => {
														void saveWriter({
															defaultPresetId: preset.id,
														}).then((saved) => {
															if (saved)
																toast(
																	t('已将「{{name}}」设为全局默认', {
																		name: preset.name,
																	}),
																	Check,
																)
														})
													}}
												>
													{t('设为默认')}
												</Button>
											) : null}
											<Button
												size="sm"
												variant="ghost"
												icon={PenLine}
												disabled={busy || Boolean(editing)}
												onClick={() => setEditing(preset)}
											>
												{t('编辑')}
											</Button>
											<Button
												size="sm"
												variant="ghost"
												icon={Copy}
												disabled={busy || Boolean(editing)}
												onClick={() => {
													void saveWriter({
														presets: [
															...writer.presets,
															{
																...preset,
																id: crypto.randomUUID(),
																name: t('{{name}} 副本', {
																	name: preset.name,
																}),
															},
														],
													}).then((saved) => {
														if (saved)
															toast(
																t('已复制预设「{{name}}」', {
																	name: preset.name,
																}),
																Copy,
															)
													})
												}}
											>
												{t('复制')}
											</Button>
											{!isDefault ? (
												<Button
													size="sm"
													variant="ghost"
													icon={Trash2}
													disabled={busy || Boolean(editing)}
													onClick={() => setDeleting(preset)}
												>
													{t('删除')}
												</Button>
											) : null}
										</span>
									</div>
								)
							})}
						</div>
					</section>
					{notice === 'saved' && (
						<p role="status" className={styles.success}>
							{t('高级设置已保存')}
						</p>
					)}
					{notice === 'failed' && (
						<ErrorNotice
							message={
								failureError?.message ??
								t('无法保存高级设置，请检查输入后重试。')
							}
							detail={failureError?.detail}
						/>
					)}
				</div>
			</Collapse>
			{editing && (
				<WriterPresetEditor
					preset={editing}
					busy={busy}
					cancel={() => setEditing(undefined)}
					save={async (preset) => {
						const presets = writer.presets.some(({ id }) => id === preset.id)
							? writer.presets.map((entry) =>
									entry.id === preset.id ? preset : entry,
								)
							: [...writer.presets, preset]
						if (await saveWriter({ presets })) {
							setEditing(undefined)
							toast(t('写手预设已保存'), Check)
						}
					}}
				/>
			)}
			<ConfirmDialog
				open={deleting !== undefined}
				danger
				busy={busy}
				title={t('删除写手预设')}
				message={
					deleting
						? t('确定删除写手预设「{{name}}」吗？删除后无法恢复。', {
								name: deleting.name,
							})
						: ''
				}
				confirmLabel={t('删除')}
				onCancel={() => setDeleting(undefined)}
				onConfirm={() => {
					if (!deleting) return
					void saveWriter({
						presets: writer.presets.filter(({ id }) => id !== deleting.id),
					}).then((saved) => {
						if (saved)
							toast(t('已删除「{{name}}」', { name: deleting.name }), Trash2)
					})
					setDeleting(undefined)
				}}
			/>
		</section>
	)
}
