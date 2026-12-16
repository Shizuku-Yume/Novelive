import {
	type WriterReplacement,
	type WriterSampling,
	writerPreparationTools,
} from '@novelive/creator/contract'
import {
	Copy,
	Download,
	Feather,
	Notebook,
	Plus,
	Trash2,
	Upload,
} from 'lucide-react'
import {
	type ComponentType,
	useCallback,
	useEffect,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Banner,
	Button,
	ConfirmDialog,
	EmptyState,
	FileDrop,
	IconButton,
	ListRow,
	Modal,
	NumberInput,
	Popover,
	SegmentedTabs,
	Slider,
	SortableDragHandle,
	SortableList,
	Spinner,
	StatusTag,
	TextInput,
	Toggle,
} from '../../kit'
import {
	blank,
	type Catalog,
	call,
	download,
	type Preset,
	parseFile,
	rulesFromFile,
	validate,
} from './api'
import { PromptBlocks } from './PromptBlocks'
import s from './Writer.module.css'
import { WriterOutput } from './WriterOutput'

type Rule = WriterReplacement & { key: string }
const keyed = (r: WriterReplacement): Rule => ({
	...r,
	key: crypto.randomUUID(),
})
function current(catalog: Catalog, id = catalog.selectedId) {
	return catalog.presets.find((p) => p.id === id) ?? catalog.presets[0]
}
export function Writer({
	pending,
	setPending,
	toolName,
	workId,
	SaveActions,
}: {
	pending?: Preset
	setPending: (next: Preset | undefined) => void
	toolName: (name: string) => string
	workId?: string
	SaveActions: ComponentType<{
		dirty: boolean
		disabled: boolean
		save: () => Promise<void>
		reset: () => void
	}>
}) {
	const { t } = useTranslation('writer')
	const anchor = useRef<HTMLButtonElement>(null)
	const [picking, pick] = useState(false)
	const [catalog, set] = useState<Catalog>()
	const [selected, edit] = useState<Preset>()
	const restored = useRef(pending).current
	const draft = pending ?? selected
	const [rules, setRules] = useState<Rule[]>([])
	const [mode, change] = useState<
		'blocks' | 'materials' | 'regex' | 'sampling'
	>('blocks')
	const [file, open] = useState<'preset' | 'rules'>()
	const [deleting, ask] = useState(false)
	const [error, fail] = useState('')
	const [busy, mark] = useState(false)
	const saved = catalog?.presets.find((p) => p.id === draft?.id)
	const dirty = !!pending
	const select = useCallback(
		(p?: Preset, modified = false) => {
			edit(p)
			setRules(p?.writerSettings.replacements.map(keyed) ?? [])
			pick(false)
			fail('')
			setPending(modified ? p : undefined)
		},
		[setPending],
	)
	useEffect(() => {
		let active = true
		void call('writer.presets.list', { workId })
			.then((c) => {
				if (!active) return
				set(c)
				select(restored ?? current(c), !!restored)
			})
			.catch((error) => {
				if (active) fail(humanizeError(error).message)
			})
		return () => {
			active = false
		}
	}, [select, restored, workId])
	async function run(job: () => Promise<void>) {
		mark(true)
		fail('')
		try {
			await job()
		} catch (error) {
			fail(
				error instanceof Error && error.name === 'ImportError'
					? error.message
					: humanizeError(error).message,
			)
		} finally {
			mark(false)
		}
	}
	async function reload(id?: string) {
		const c = await call('writer.presets.list', { workId })
		set(c)
		select(current(c, id))
		open(undefined)
	}
	function update(patch: Partial<Preset>) {
		if (!draft) return
		setPending({ ...draft, ...patch })
		fail('')
	}
	function replace(next: Rule[]) {
		setRules(next)
		if (draft)
			update({
				writerSettings: {
					...draft.writerSettings,
					replacements: next.map(({ key: _, ...rule }) => rule),
				},
			})
	}
	function add() {
		select(blank(t('新预设')), true)
		change('blocks')
	}
	async function importFile(input: File) {
		const json = await input.text()
		try {
			const data = parseFile(json)
			if (file === 'rules') {
				replace([...rules, ...rulesFromFile(data).map(keyed)])
				open(undefined)
				return
			}
			const issue = validate(data as Preset)
			if (issue) throw new Error(issue)
		} catch (error) {
			if (!(error instanceof Error)) throw error
			error.name = 'ImportError'
			throw error
		}
		const imported = await call('writer.presets.import', { json })
		await reload(imported.id)
	}
	if (!catalog)
		return error ? <Banner kind="error">{error}</Banner> : <Spinner />
	const sections = {
		blocks: t('提示编排'),
		materials: t('备料'),
		regex: t('正则'),
		sampling: t('采样'),
	}
	const preset = draft
	const w = preset?.writerSettings
	const issue = preset && validate(preset)
	const changeRule = (item: Rule, patch: Partial<Rule>) =>
		replace(rules.map((r) => (r === item ? { ...r, ...patch } : r)))
	function sampleField(
		key: keyof WriterSampling,
		label: string,
		min: number,
		max: number,
		step: number,
		sliderDefault: number,
		clampMax?: number,
	) {
		const current = w?.sampling?.[key] ?? undefined
		const setVal = (value: number | undefined) => {
			if (w)
				update({
					writerSettings: {
						...w,
						sampling: { ...w.sampling, [key]: value ?? null },
					},
				})
		}
		return (
			<div className={s.sampleRow}>
				<span className={s.sampleLabel}>{label}</span>
				<Slider
					className={s.sampleSlider}
					aria-label={label}
					value={Math.min(max, Math.max(min, current ?? sliderDefault))}
					min={min}
					max={max}
					step={step}
					showReadout={false}
					onChange={(value) => setVal(value)}
				/>
				<NumberInput
					className={s.sampleNumber}
					ariaLabel={label}
					value={current}
					placeholder={t('默认')}
					min={min}
					max={clampMax}
					step={step}
					onChange={setVal}
				/>
			</div>
		)
	}
	const toolNotes = {
		source_read: t('按章节和段落核对原作。'),
		source_search: t('按词句定位原作中的出处。'),
		bible_read: t('查看角色、地点与术语设定。'),
		bible_search: t('按名称或关键词检索设定。'),
		script_read_chapter: t('查看当前章已交付的剧本。'),
		script_read_context: t('读取上一章结尾与下一章开头。'),
		rules_list: t('读取当前适用的创作规则。'),
		writer_config_read: t('查看当前编剧预设与约束。'),
	}
	const selectedTools = preset?.preparationTools ?? writerPreparationTools
	const addButton = (
		<Button disabled={dirty || busy} icon={Plus} onClick={add}>
			{t('新建')}
		</Button>
	)
	const importButton = (
		<Button
			variant="ghost"
			icon={Upload}
			disabled={dirty || busy}
			onClick={() => open('preset')}
		>
			{t('导入')}
		</Button>
	)
	return (
		<div className={preset && w ? s.stack : s.blank} data-testid="writer">
			{error && !file && <Banner kind="error">{error}</Banner>}
			{!preset || !w ? (
				<EmptyState
					placement="page"
					icon={Feather}
					title={t('写下第一份预设')}
					actions={
						<div className={s.inline}>
							{addButton}
							{importButton}
						</div>
					}
				/>
			) : (
				<>
					<SaveActions
						dirty={dirty}
						disabled={busy || !!issue}
						reset={() => select(saved ?? current(catalog))}
						save={() =>
							run(async () => {
								const p = await call('writer.presets.save', { preset })
								await reload(p.id)
							})
						}
					/>
					<div className={s.inline}>
						<IconButton
							icon={Notebook}
							ref={anchor}
							label={t('切换预设')}
							aria-expanded={picking}
							disabled={busy || dirty}
							onClick={() => pick(!picking)}
						/>
						<Popover
							open={picking}
							anchorRef={anchor}
							ariaLabel={t('切换预设')}
							onClose={() => pick(false)}
						>
							{catalog.presets.map((item) => (
								<ListRow
									key={item.id}
									title={item.name}
									selected={item.id === preset.id}
									trailing={
										item.id === catalog.defaultId ? (
											<StatusTag>{t('默认')}</StatusTag>
										) : null
									}
									onClick={() => select(item)}
								/>
							))}
						</Popover>
						<TextInput
							aria-label={t('预设名称')}
							className={s.presetName}
							value={preset.name}
							onChange={(name) => update({ name })}
						/>
						{preset.id === catalog.defaultId ? (
							<StatusTag>{t('默认')}</StatusTag>
						) : (
							<Button
								variant="ghost"
								disabled={busy || dirty || !saved}
								onClick={() =>
									saved &&
									void run(async () => {
										await call('writer.presets.default', { id: saved.id })
										await reload(saved.id)
									})
								}
							>
								{workId ? t('设为全局默认') : t('设为默认')}
							</Button>
						)}
						{addButton}
						<IconButton
							icon={Copy}
							label={t('复制')}
							disabled={busy || dirty || !saved}
							onClick={() =>
								saved &&
								void run(async () => {
									const copy = await call('writer.presets.copy', {
										id: saved.id,
										name: saved.name + ' · ' + t('副本'),
									})
									await reload(copy.id)
								})
							}
						/>
						<IconButton
							icon={Trash2}
							label={t('删除')}
							disabled={busy || dirty || !saved}
							onClick={() => ask(true)}
						/>
						{importButton}
						<IconButton
							icon={Download}
							label={t('导出')}
							disabled={busy || dirty || !saved}
							onClick={() => saved && void run(() => download(saved.id))}
						/>
					</div>
					<div className={s.between}>
						<SegmentedTabs
							value={mode}
							items={(Object.keys(sections) as (keyof typeof sections)[]).map(
								(value) => ({ value, label: sections[value] }),
							)}
							onChange={change}
						/>
						<WriterOutput
							key={preset.id}
							preset={preset}
							workId={workId}
							disabled={busy || !!issue}
						/>
					</div>
					{issue && <Banner kind="warning">{issue}</Banner>}
					{mode === 'blocks' && (
						<PromptBlocks key={preset.id} preset={preset} update={update} />
					)}
					{mode === 'sampling' && (
						<div className={s.fields}>
							{sampleField('temperature', t('温度'), 0, 2, 0.05, 0.75, 2)}
							{sampleField('topP', t('核采样'), 0, 1, 0.05, 0.9, 1)}
							{sampleField('maxOutputTokens', t('最大输出'), 1, 65536, 1, 1)}
						</div>
					)}
					{mode === 'materials' && (
						<section className={s.group}>
							<h2 className={s.title}>{t('备料工具')}</h2>
							<div className={s.fields}>
								{writerPreparationTools.map((name) => (
									<div className={s.material} key={name}>
										<div className={s.materialText}>
											<span>{toolName(name)}</span>
											<span className={s.muted}>{toolNotes[name]}</span>
										</div>
										<Toggle
											aria-label={toolName(name)}
											on={selectedTools.includes(name)}
											onChange={(on) =>
												update({
													preparationTools: writerPreparationTools.filter(
														(tool) =>
															tool === name ? on : selectedTools.includes(tool),
													),
												})
											}
										/>
									</div>
								))}
							</div>
						</section>
					)}
					{mode === 'regex' && (
						<section className={s.group}>
							<div className={s.between}>
								<h2 className={s.title}>{t('正则规则')}</h2>
								<div className={s.inline}>
									<Button
										variant="ghost"
										icon={Upload}
										onClick={() => open('rules')}
									>
										{t('导入正则')}
									</Button>
									<Button
										icon={Plus}
										onClick={() =>
											replace([
												...rules,
												keyed({
													find: '',
													replace: '',
													name: '',
													enabled: true,
													scope: 'body',
													flags: 'g',
												}),
											])
										}
									>
										{t('添加正则')}
									</Button>
								</div>
							</div>
							<SortableList
								items={rules}
								getId={(rule) => rule.key}
								onReorder={(next) => replace(next)}
								testId="regex-list"
								renderItem={(rule, ctx) => (
									<div className={s.fields}>
										<div className={s.regexRow}>
											<SortableDragHandle
												{...ctx.handleProps}
												label={t('排序') + ' ' + rule.name}
											/>
											<Toggle
												aria-label={t('启用正则')}
												on={rule.enabled ?? true}
												onChange={(enabled) => changeRule(rule, { enabled })}
											/>
											<TextInput
												className={s.grow}
												aria-label={t('规则名称')}
												placeholder={t('规则名称')}
												value={rule.name ?? ''}
												onChange={(name) => changeRule(rule, { name })}
											/>
											<span className={s.muted}>{t('标志')}</span>
											<TextInput
												className={s.flagsInput}
												aria-label={t('标志')}
												value={rule.flags ?? 'g'}
												onChange={(flags) => changeRule(rule, { flags })}
											/>
											<IconButton
												icon={Trash2}
												label={t('删除正则')}
												onClick={() => replace(rules.filter((r) => r !== rule))}
											/>
										</div>
										<div className={s.regexRow}>
											<TextInput
												className={s.grow}
												aria-label={t('匹配')}
												placeholder={t('匹配')}
												value={rule.find}
												onChange={(find) => changeRule(rule, { find })}
											/>
											<span className={s.muted} aria-hidden="true">
												→
											</span>
											<TextInput
												className={s.grow}
												aria-label={t('替换为')}
												placeholder={t('替换为')}
												value={rule.replace}
												onChange={(replace) => changeRule(rule, { replace })}
											/>
											<SegmentedTabs
												value={rule.scope ?? 'body'}
												items={[
													{ value: 'body', label: t('正文') },
													{
														value: 'full_script',
														label: t('完整剧本'),
													},
												]}
												onChange={(scope) => changeRule(rule, { scope })}
											/>
										</div>
									</div>
								)}
							/>
						</section>
					)}
				</>
			)}
			<Modal
				open={!!file}
				title={file === 'rules' ? t('导入正则') : t('导入预设')}
				closeDisabled={busy}
				onClose={() => {
					open(undefined)
					fail('')
				}}
			>
				<div className={s.group}>
					{error && <Banner kind="error">{error}</Banner>}
					<FileDrop
						title={t('选择或拖入文件')}
						accept=".json"
						multiple={false}
						disabled={busy}
						onFiles={(files) => void run(() => importFile(files[0]))}
					/>
				</div>
			</Modal>
			<ConfirmDialog
				open={deleting}
				danger
				title={t('删除预设')}
				message={saved?.name}
				busy={busy}
				onCancel={() => ask(false)}
				onConfirm={() =>
					saved &&
					void run(async () => {
						await call('writer.presets.delete', { id: saved.id })
						ask(false)
						await reload()
					})
				}
			/>
		</div>
	)
}
