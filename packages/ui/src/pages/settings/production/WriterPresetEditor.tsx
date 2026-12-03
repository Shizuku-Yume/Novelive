import {
	parseImportedRegexRules,
	validateReplacementRegex,
	type WriterPreset,
	type WriterReplacement,
} from '@novelive/creator/contract'
import { ArrowRight, Plus, Upload, X } from 'lucide-react'
import { type ChangeEvent, useRef, useState } from 'react'
import { Button, IconButton } from '../../../components/Button'
import { Field, TextInput, Toggle } from '../../../components/Form'
import { Modal } from '../../../components/Modal'
import { OverlayScrollbar } from '../../../components/ScrollArea'
import { scoped } from '../../../i18n'
import styles from '../SettingsPage.module.css'

const t = scoped('settings')

function PresetTextArea({
	label,
	rows = 3,
	...props
}: {
	label: string
	value: string
	onChange(value: string): void
	rows?: number
}) {
	const ref = useRef<HTMLTextAreaElement>(null)
	return (
		<label className={styles.presetAreaLabel}>
			<span className="label-caps label-caps-zh">{label}</span>
			<span className={styles.presetArea}>
				<textarea
					ref={ref}
					className="nl-input nl-scroll-hidden"
					rows={rows}
					value={props.value}
					onChange={(event) => props.onChange(event.target.value)}
				/>
				<OverlayScrollbar targetRef={ref} />
			</span>
		</label>
	)
}

interface ReplacementRow {
	id: number
	name: string
	find: string
	flags: string
	replace: string
	enabled: boolean
}

type ImportFeedback =
	| { kind: 'info'; text: string }
	| { kind: 'error'; text: string }

export function WriterPresetEditor({
	preset,
	busy,
	cancel,
	save,
}: {
	preset: WriterPreset
	busy: boolean
	cancel(): void
	save(preset: WriterPreset): Promise<void>
}) {
	const isNew = !preset.name
	const [name, setName] = useState(preset.name)
	const [style, setStyle] = useState(preset.style)
	const [constraints, setConstraints] = useState(preset.constraints)
	const [rows, setRows] = useState<ReplacementRow[]>(() =>
		preset.replacements.map((rule, id) => ({
			id,
			name: rule.name ?? '',
			find: rule.find,
			flags: rule.flags ?? 'g',
			replace: rule.replace,
			enabled: rule.enabled !== false,
		})),
	)
	const [importFeedback, setImportFeedback] = useState<ImportFeedback>()
	const nextRow = useRef(preset.replacements.length)
	const fileInputRef = useRef<HTMLInputElement>(null)

	const rowErrors = rows.map((row) =>
		row.find.length > 0 ? validateReplacementRegex(row.find, row.flags) : null,
	)
	const hasInvalidRow = rows.some(
		(row, index) => !row.find || rowErrors[index] !== null,
	)

	async function handleImportFiles(event: ChangeEvent<HTMLInputElement>) {
		const files = Array.from(event.target.files ?? [])
		event.target.value = ''
		if (files.length === 0) return

		const imported: WriterReplacement[] = []
		let skippedContext = 0
		let skippedInvalid = 0
		let failedFiles = 0

		for (const file of files) {
			try {
				const result = parseImportedRegexRules(await file.text())
				if (!result.ok) {
					failedFiles++
					continue
				}
				imported.push(...result.rules)
				skippedContext += result.skippedContext
				skippedInvalid += result.skippedInvalid
			} catch {
				failedFiles++
			}
		}

		if (imported.length > 0) {
			setRows((current) => [
				...current,
				...imported.map((rule) => ({
					id: nextRow.current++,
					name: rule.name ?? '',
					find: rule.find,
					flags: rule.flags ?? 'g',
					replace: rule.replace,
					enabled: rule.enabled !== false,
				})),
			])
			const skipped = skippedContext + skippedInvalid
			setImportFeedback({
				kind: 'info',
				text:
					skipped > 0
						? t(
								'已导入 {{count}} 条正则规则，跳过 {{skipped}} 条不适用规则。',
								{
									count: imported.length,
									skipped,
								},
							)
						: t('已导入 {{count}} 条正则规则。', { count: imported.length }),
			})
		} else if (failedFiles > 0) {
			setImportFeedback({
				kind: 'error',
				text: t('无法解析所选正则 JSON 文件，请确认格式正确。'),
			})
		} else {
			setImportFeedback({
				kind: 'error',
				text: t('所选文件中没有可导入的正则规则。'),
			})
		}
	}

	function submit() {
		if (!name.trim() || hasInvalidRow) return
		void save({
			id: preset.id,
			name: name.trim(),
			style,
			constraints,
			replacements: rows.map(
				({ name: ruleName, find, flags, replace, enabled }) => ({
					...(ruleName.trim() ? { name: ruleName.trim() } : {}),
					find,
					flags: flags.trim(),
					replace,
					...(enabled ? {} : { enabled: false }),
				}),
			),
		})
	}

	return (
		<Modal
			open
			title={
				isNew
					? t('新建写手预设')
					: t('写手预设 · {{name}}', { name: preset.name })
			}
			onClose={cancel}
			width={600}
		>
			<form
				aria-label={t('编辑写手预设')}
				className={styles.presetForm}
				onSubmit={(event) => {
					event.preventDefault()
					submit()
				}}
			>
				<Field label={t('预设名称')}>
					<TextInput value={name} onChange={setName} required />
				</Field>
				<PresetTextArea
					label={t('文风说明')}
					value={style}
					onChange={setStyle}
				/>
				<PresetTextArea
					label={t('输出约束')}
					value={constraints}
					onChange={setConstraints}
				/>
				<section aria-label={t('输出替换规则')} className={styles.replacements}>
					<div className={styles.replacementsHead}>
						<span className="label-caps label-caps-zh">
							{t('输出替换规则')}
						</span>
						<div className={styles.replacementsActions}>
							<input
								ref={fileInputRef}
								type="file"
								accept=".json,application/json"
								multiple
								className={styles.fileInput}
								aria-label={t('选择正则 JSON 文件')}
								onChange={(event) => void handleImportFiles(event)}
							/>
							<Button
								size="sm"
								icon={Upload}
								disabled={busy}
								onClick={() => fileInputRef.current?.click()}
							>
								{t('导入正则')}
							</Button>
							<Button
								size="sm"
								variant="ghost"
								icon={Plus}
								disabled={busy}
								onClick={() =>
									setRows([
										...rows,
										{
											id: nextRow.current++,
											name: '',
											find: '',
											flags: 'g',
											replace: '',
											enabled: true,
										},
									])
								}
							>
								{t('添加替换规则')}
							</Button>
						</div>
					</div>
					{importFeedback && (
						<p
							role={importFeedback.kind === 'error' ? 'alert' : 'status'}
							className={
								importFeedback.kind === 'error'
									? styles.importError
									: styles.importNotice
							}
						>
							{importFeedback.text}
						</p>
					)}
					{rows.map((row, index) => {
						const rowError = rowErrors[index]
						return (
							<div
								className={`${styles.replacementItem} ${row.enabled ? '' : styles.replacementDisabled}`}
								key={row.id}
							>
								<div className={styles.replacementHead}>
									<Toggle
										on={row.enabled}
										disabled={busy}
										aria-label={t('启用替换规则 {{value}}', {
											value: index + 1,
										})}
										onChange={(enabled) =>
											setRows(
												rows.map((entry) =>
													entry.id === row.id ? { ...entry, enabled } : entry,
												),
											)
										}
									/>
									<TextInput
										className={styles.ruleName}
										aria-label={t('规则名称 {{value}}', { value: index + 1 })}
										value={row.name}
										placeholder={t('规则名称（可选）')}
										onChange={(ruleName) =>
											setRows(
												rows.map((entry) =>
													entry.id === row.id
														? { ...entry, name: ruleName }
														: entry,
												),
											)
										}
									/>
									<IconButton
										icon={X}
										label={t('移除替换规则 {{value}}', { value: index + 1 })}
										size={26}
										iconSize={14}
										disabled={busy}
										onClick={() =>
											setRows(rows.filter((entry) => entry.id !== row.id))
										}
									/>
								</div>
								<div className={styles.replacementRow}>
									<div className={styles.regexInputGroup}>
										<span className={styles.regexSlash} aria-hidden="true">
											/
										</span>
										<TextInput
											className={styles.regexPattern}
											aria-label={t('查找 {{value}}', { value: index + 1 })}
											value={row.find}
											placeholder={t('正则表达式')}
											required
											onChange={(find) =>
												setRows(
													rows.map((entry) =>
														entry.id === row.id ? { ...entry, find } : entry,
													),
												)
											}
										/>
										<span className={styles.regexSlash} aria-hidden="true">
											/
										</span>
										<TextInput
											className={styles.regexFlags}
											aria-label={t('正则标志 {{value}}', {
												value: index + 1,
											})}
											value={row.flags}
											placeholder="g"
											onChange={(flags) =>
												setRows(
													rows.map((entry) =>
														entry.id === row.id ? { ...entry, flags } : entry,
													),
												)
											}
										/>
									</div>
									<ArrowRight
										className={styles.replacementArrow}
										size={14}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
									<TextInput
										className={styles.regexReplace}
										aria-label={t('替换为 {{value}}', { value: index + 1 })}
										value={row.replace}
										placeholder={t('替换为')}
										onChange={(replace) =>
											setRows(
												rows.map((entry) =>
													entry.id === row.id ? { ...entry, replace } : entry,
												),
											)
										}
									/>
								</div>
								{rowError && (
									<span role="alert" className={styles.regexError}>
										{t('正则表达式无效：{{reason}}', { reason: rowError })}
									</span>
								)}
							</div>
						)
					})}
				</section>
				<div className={styles.presetFooter}>
					<Button variant="ghost" disabled={busy} onClick={cancel}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						type="submit"
						loading={busy}
						disabled={!name.trim() || hasInvalidRow}
					>
						{t('保存预设')}
					</Button>
				</div>
			</form>
		</Modal>
	)
}
