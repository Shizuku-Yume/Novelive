import type { ProposedMarkDto } from '@novelive/creator/contract'
import {
	ArrowRightLeft,
	Check,
	ChevronDown,
	type LucideIcon,
	MessageCircle,
	Play,
	Plus,
	Quote,
	Settings2,
	Trash2,
	UserRound,
	X,
} from 'lucide-react'
import {
	type MouseEventHandler,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
	Button,
	Checkbox,
	IconButton,
	Popover,
	SegmentedTabs,
	SelectionToolbar,
	SortableDragHandle,
	SortableList,
	Textarea,
	TextInput,
} from '../../kit'
import { useCueLabels } from './cueLabels'
import type { DirectionSelection } from './Direction'
import {
	addMark,
	allocate,
	amend,
	assetDisplayName,
	assetUrl,
	changeSpeaker,
	type Editor,
	formatCue,
	formLabel,
	type InlineMark,
	inserted,
	type Line,
	parseMarks,
	plain,
	removeMark,
	type Scene,
	speakerLabel,
	updatePlainText,
} from './document'
import s from './Script.module.css'

type Range = { id: string; from: number; to: number; x: number; y: number }
type Props = {
	compact: boolean
	editor: Editor
	proposeMark?: (mark: ProposedMarkDto) => void
	scene: Scene
	scenes: Scene[]
	change: (lines: Line[]) => void
	focus: (line?: Line) => void
	/** 预览里正放到的那一句。 */
	playing?: string
	direction?: DirectionSelection & { anchor?: string }
	proposing?: boolean
	direct?: (from?: string, to?: string, anchor?: string) => void
	replay?: (id: string) => void
	moveTo: (picked: Line[], target: Scene) => void
	talk: (rows: Line[], action: 'quote' | 'ask' | 'edit', range?: Range) => void
}
type Action = 'insert' | 'speaker' | 'batch' | 'move' | 'stage'

export function Rows({
	compact,
	editor,
	proposeMark,
	scene,
	scenes,
	change,
	focus,
	playing,
	direction,
	proposing,
	direct,
	replay,
	moveTo,
	talk,
}: Props) {
	const { t } = useTranslation('script')
	const { lines } = scene
	const [selection, select] = useState(new Set<string>())
	const [action, setAction] = useState<Action>()
	const [id, setId] = useState<string>()
	const [expanded, expand] = useState<string>()
	const [range, highlight] = useState<Range>()
	const fields = useRef(new Map<string, HTMLTextAreaElement>())
	const playingRow = useRef<HTMLDivElement>(null)
	const selectedRow = useRef<HTMLDivElement>(null)
	const anchorRef = useRef<HTMLElement | null>(null)
	const last = useRef<string>('')
	const current = lines.find((l) => l.id === id)
	const picked = lines.filter((l) => selection.has(l.id))
	const start = direction
		? lines.findIndex((l) => l.id === direction.fromLineId)
		: -1
	const end = direction
		? lines.findIndex((l) => l.id === direction.toLineId)
		: -1
	function selectLine(row: Line, extend: boolean) {
		if (!direct) return
		if (selection.size) select(new Set())
		const anchor =
			extend && direction ? (direction.anchor ?? direction.fromLineId) : row.id
		const a = lines.findIndex((line) => line.id === anchor)
		const b = lines.indexOf(row)
		if (a < 0 || a === b) direct(row.id)
		else direct(lines[Math.min(a, b)].id, lines[Math.max(a, b)].id, anchor)
	}
	const hasGaps =
		picked.length > 1 &&
		lines.indexOf(picked[picked.length - 1]) - lines.indexOf(picked[0]) + 1 !==
			picked.length
	function menu(next: Action, row?: Line, anchor?: HTMLElement | null) {
		if (anchor) anchorRef.current = anchor
		setId(row?.id)
		setAction(next)
	}
	function patch(row: Line, next: Partial<Line>) {
		change(lines.map((l) => (l === row ? amend(l, next) : l)))
	}
	function insert(index: number, speaker = '', duplicate?: Line) {
		const next = duplicate
			? amend(duplicate, { id: allocate(lines) })
			: inserted(lines, speaker)
		change([...lines.slice(0, index), next, ...lines.slice(index)])
		setAction(undefined)
		requestAnimationFrame(() => fields.current.get(next.id)?.focus())
	}
	function toggle(row: Line, extend: boolean) {
		const selected = new Set(selection)
		const anchor = direct
			? (direction?.anchor ?? direction?.fromLineId ?? last.current)
			: last.current
		const a = lines.findIndex((l) => l.id === anchor)
		const b = lines.indexOf(row)
		if (extend && a >= 0) {
			if (direct) selected.clear()
			for (const line of lines.slice(Math.min(a, b), Math.max(a, b) + 1))
				selected.add(line.id)
		} else if (selected.has(row.id)) selected.delete(row.id)
		else selected.add(row.id)
		select(selected)
		last.current = extend && a >= 0 && direct ? anchor : row.id
		if (direct) {
			const first = lines.findIndex((line) => selected.has(line.id))
			const end = lines.findLastIndex((line) => selected.has(line.id))
			if (first < 0 || end - first + 1 !== selected.size) direct()
			else direct(lines[first].id, lines[end].id, last.current)
		}
	}
	function move(next: Line[], from: number, to: number) {
		if (!selection.has(lines[from].id) || picked.length < 2) {
			change(next)
			return
		}
		if (selection.has(lines[to].id)) return
		const rest = lines.filter((l) => !selection.has(l.id))
		const index = rest.indexOf(lines[to]) + (from < to ? 1 : 0)
		rest.splice(index, 0, ...picked)
		change(rest)
	}
	function speaker(value: string) {
		if (action === 'insert')
			insert(current ? lines.indexOf(current) + 1 : lines.length, value)
		else {
			change(
				lines.map((l) =>
					(action === 'batch' ? selection.has(l.id) : l === current) &&
					l.kind === 'say'
						? changeSpeaker(l, value)
						: l,
				),
			)
			select(new Set())
			setAction(undefined)
			if (current)
				requestAnimationFrame(() => fields.current.get(current.id)?.focus())
		}
	}
	function batchAction(
		label: string,
		icon: LucideIcon,
		onClick: MouseEventHandler<HTMLButtonElement>,
	) {
		return compact ? (
			<IconButton size="sm" label={label} icon={icon} onClick={onClick} />
		) : (
			<Button size="sm" variant="ghost" onClick={onClick}>
				{label}
			</Button>
		)
	}
	function quote(row: Line, ask: boolean) {
		if (!range) return
		talk([row], ask ? 'ask' : 'quote', range)
		highlight(undefined)
	}
	const text = lines.find((l) => l.id === range?.id)
	// 扩选或开始预览时对齐首行，普通点击和后续回放只滚到刚好可见。
	useLayoutEffect(() => {
		if (!direction) return
		selectedRow.current?.scrollIntoView({
			block: proposing || start !== end ? 'start' : 'nearest',
			behavior: 'instant',
		})
	}, [direction, proposing, start, end])
	useEffect(() => {
		if (!playing) return
		if (playing === direction?.fromLineId) {
			selectedRow.current?.scrollIntoView({
				block: 'nearest',
				behavior: 'instant',
			})
		} else if (document.activeElement !== fields.current.get(playing)) {
			playingRow.current?.scrollIntoView({
				block: 'nearest',
				behavior: 'smooth',
			})
		}
	}, [playing, direction?.fromLineId])
	return (
		<>
			<SortableList
				items={lines}
				testId="script-lines"
				getId={(l) => l.id}
				onReorder={move}
				renderItem={(line, { index, handleProps }) => {
					const active = expanded === line.id
					const displayBody =
						line.kind === 'wait' ? line.body : parseMarks(line.body).text
					const name =
						line.kind === 'wait'
							? t('停顿')
							: line.kind === 'caption'
								? t('字幕')
								: line.form
									? formLabel(line.form, t)
									: (editor.speakerNames[line.speaker] ?? t('旁白'))
					return (
						<div
							ref={
								index === start
									? selectedRow
									: playing === line.id
										? playingRow
										: undefined
							}
							className={s.speechRow}
							data-selected={selection.has(line.id)}
							data-direction={
								(start >= 0 && index >= start && index <= end) || undefined
							}
							data-preview={!!direct}
							data-narration={line.kind === 'say' && !line.speaker}
							data-inner={line.inner || undefined}
							data-playing={playing === line.id || undefined}
							data-testid="script-line"
						>
							<div className={s.grip}>
								<SortableDragHandle {...handleProps} label={t('拖动台词')} />
								<Button
									variant="unstyled"
									className={s.index}
									aria-pressed={selection.has(line.id)}
									aria-label={t('选择第 {{n}} 行', { n: index + 1 })}
									onKeyDown={(e) => {
										if (
											direct &&
											e.shiftKey &&
											(e.key === 'Enter' || e.key === ' ')
										) {
											e.preventDefault()
											toggle(line, true)
										}
									}}
									onClick={(e) => toggle(line, e.shiftKey)}
								>
									{selection.has(line.id) ? <Check size={14} /> : index + 1}
								</Button>
							</div>
							<Button
								disabled={line.kind !== 'say'}
								className={s.speaker}
								variant="unstyled"
								title={line.inner ? t('内心独白') : undefined}
								onClick={(e) => menu('speaker', line, e.currentTarget)}
							>
								{speakerLabel(line, name)}
							</Button>
							<div className={s.sentence}>
								<Textarea
									ref={(el) => {
										if (el) fields.current.set(line.id, el)
										else fields.current.delete(line.id)
									}}
									rows={1}
									data-script-body=""
									aria-label={t('第 {{n}} 行', { n: index + 1 })}
									placeholder={
										line.kind === 'wait' ? t('秒数') : t('输入台词，@ 选择人物')
									}
									className={s.text}
									value={displayBody}
									onMouseDown={(e) => {
										if (direct && e.shiftKey) e.preventDefault()
									}}
									onFocus={() => {
										if (!direct) focus(line)
										if (expanded && expanded !== line.id) expand(undefined)
										highlight(undefined)
									}}
									onClick={(e) => {
										if (direct) {
											if (e.shiftKey) highlight(undefined)
											selectLine(line, e.shiftKey)
										} else if (e.shiftKey) toggle(line, true)
										else last.current = line.id
									}}
									onSelect={(e) => {
										const { selectionStart: from, selectionEnd: to } =
											e.currentTarget
										const box = e.currentTarget.getBoundingClientRect()
										highlight(
											from !== to
												? {
														id: line.id,
														from,
														to,
														x: box.x + box.width / 2,
														y: box.y,
													}
												: undefined,
										)
									}}
									onChange={(nextPlain) => {
										if (direct && !direction) focus(line)
										if (nextPlain.endsWith('@')) {
											menu('speaker', line, fields.current.get(line.id))
											return
										}
										const chunks = nextPlain.split(/\r?\n/)
										if (chunks.length === 1) {
											const nextBody =
												line.kind === 'wait'
													? nextPlain
													: updatePlainText(line.body, nextPlain)
											patch(line, { body: nextBody })
										} else {
											const next = [...lines]
											const block = [
												amend(line, {
													body: updatePlainText(line.body, chunks[0]),
												}),
											]
											for (const chunk of chunks.slice(1))
												block.push(
													inserted([...lines, ...block], line.speaker, chunk),
												)
											next.splice(index, 1, ...block)
											change(next)
										}
									}}
									onKeyDown={(e) => {
										if (e.nativeEvent.isComposing) return
										if (e.key === 'Enter') {
											e.preventDefault()
											insert(index + 1, line.speaker)
										} else if (
											(e.ctrlKey || e.metaKey) &&
											e.key.toLowerCase() === 'd'
										) {
											e.preventDefault()
											insert(index + 1, line.speaker, line)
										} else if (e.key === '@' && line.kind === 'say') {
											e.preventDefault()
											menu('speaker', line, e.currentTarget)
										} else if (
											e.altKey &&
											(e.key === 'ArrowUp' || e.key === 'ArrowDown')
										) {
											e.preventDefault()
											const target = index + (e.key === 'ArrowUp' ? -1 : 1)
											if (!lines[target]) return
											const next = [...lines]
											next.splice(index, 1)
											next.splice(target, 0, line)
											move(next, index, target)
										}
									}}
								/>
							</div>
							<div className={s.rowActions} data-expanded={active || undefined}>
								{replay && (
									<IconButton
										size="sm"
										icon={Play}
										label={t('从第 {{n}} 行播放', { n: index + 1 })}
										onClick={() => replay(line.id)}
									/>
								)}
								<IconButton
									icon={Plus}
									size="sm"
									label={t('在下方插入')}
									onClick={(e) => menu('insert', line, e.currentTarget)}
								/>
								<IconButton
									icon={Settings2}
									size="sm"
									aria-expanded={active}
									label={t('编辑第 {{n}} 行细节', { n: index + 1 })}
									onClick={() => {
										focus(line)
										expand(active ? undefined : line.id)
									}}
								/>
							</div>
							{active && (
								<Inspector
									preview={!!direct}
									proposeMark={proposeMark}
									line={line}
									editor={editor}
									range={range?.id === line.id ? range : undefined}
									update={(nextPatch) =>
										change(
											lines.map((l) =>
												l === line
													? amend(l, nextPatch, editor.speakerNames[l.speaker])
													: l,
											),
										)
									}
									remove={() => {
										change(lines.filter((l) => l !== line))
										expand(undefined)
									}}
									close={() => expand(undefined)}
								/>
							)}
						</div>
					)
				}}
			/>
			<SelectionToolbar
				mode="batch"
				open={picked.length > 0}
				count={picked.length}
				testId="batch-lines"
				onClear={() => select(new Set())}
			>
				{direct && (
					<Button
						size="sm"
						variant="ghost"
						disabled={hasGaps}
						title={hasGaps ? t('请连续选择要调整的台词。') : undefined}
						onClick={() => {
							direct(picked[0].id, picked[picked.length - 1].id)
							select(new Set())
						}}
					>
						{t('调整选段演出')}
					</Button>
				)}
				{batchAction(t('改说话人'), UserRound, (e) =>
					menu('batch', undefined, e.currentTarget),
				)}
				{scenes.length > 1 &&
					batchAction(t('移至场次'), ArrowRightLeft, (e) =>
						menu('move', undefined, e.currentTarget),
					)}
				<Button size="sm" variant="ghost" onClick={() => talk(picked, 'edit')}>
					{t('只改选段')}
				</Button>
				{batchAction(t('问制作组'), MessageCircle, () => talk(picked, 'ask'))}
				<IconButton
					size="sm"
					label={t('删除选中行')}
					icon={Trash2}
					onClick={() => {
						change(lines.filter((l) => !selection.has(l.id)))
						select(new Set())
					}}
				/>
			</SelectionToolbar>
			<div className={s.insert}>
				<Button
					variant="ghost"
					icon={Plus}
					size="sm"
					onClick={() => insert(lines.length, lines.at(-1)?.speaker ?? '')}
				>
					{t('插入行')}
				</Button>
			</div>
			<SelectionToolbar
				open={!!text && !!range}
				x={range?.x}
				y={range?.y}
				testId="script-selection"
			>
				<Button
					size="sm"
					icon={MessageCircle}
					variant="ghost"
					onClick={() => text && quote(text, true)}
				>
					{t('问制作组')}
				</Button>
				<Button
					size="sm"
					icon={Quote}
					variant="ghost"
					onClick={() => text && quote(text, false)}
				>
					{t('引用到对话')}
				</Button>
				{text &&
					range?.from === 0 &&
					range.to === plain(text.body).length &&
					text.kind !== 'wait' && (
						<Button
							size="sm"
							variant="ghost"
							onClick={() => {
								talk([text], 'edit')
								highlight(undefined)
							}}
						>
							{t('只改选段')}
						</Button>
					)}
				<Button
					size="sm"
					variant="ghost"
					onClick={() => {
						expand(text?.id)
					}}
				>
					{t('文字标记')}
				</Button>
			</SelectionToolbar>
			<Popover
				open={!!action}
				onClose={() => setAction(undefined)}
				anchorRef={anchorRef}
				placement="bottom-start"
				size="auto"
				title={
					action === 'move'
						? t('移至场次')
						: action === 'insert'
							? t('插入行')
							: action === 'stage'
								? t('演出与表情')
								: t('说话人')
				}
				closeLabel={t('关闭')}
				testId="line-menu"
			>
				<div className={s.popoverMenu}>
					{action === 'move' ? (
						scenes
							.filter((item) => item !== scene)
							.map((target) => (
								<Button
									key={target.sceneId}
									size="sm"
									variant="ghost"
									className={s.menuOption}
									onClick={() => {
										moveTo(picked, target)
										select(new Set())
										setAction(undefined)
									}}
								>
									{target.title}
								</Button>
							))
					) : action === 'stage' && current ? (
						<Materials
							line={current}
							editor={editor}
							add={(cue) => {
								patch(current, { actions: [...current.actions, cue] })
								setAction(undefined)
							}}
						/>
					) : (
						<>
							{Object.entries(editor.speakerNames).map(([key, value]) => (
								<Button
									key={key}
									size="sm"
									variant="ghost"
									className={s.menuOption}
									onClick={() => speaker(key)}
								>
									{value}
								</Button>
							))}
							<Button
								size="sm"
								variant="ghost"
								className={s.menuOption}
								onClick={() => speaker('')}
							>
								{t('旁白')}
							</Button>
							{action === 'insert' && current && (
								<>
									<div className={s.menuDivider} />
									{!direct && (
										<Button
											size="sm"
											variant="ghost"
											className={s.menuOption}
											onClick={() =>
												menu(
													'stage',
													lines[lines.indexOf(current) + 1] ?? current,
												)
											}
										>
											{t('演出与表情')}
										</Button>
									)}
									<Button
										size="sm"
										variant="ghost"
										className={s.menuOption}
										onClick={() => {
											const next = [...lines]
											next.splice(
												next.indexOf(current) + 1,
												0,
												amend(inserted(lines, '', '1'), { kind: 'wait' }),
											)
											change(next)
											setAction(undefined)
										}}
									>
										{t('停顿')}
									</Button>
								</>
							)}
						</>
					)}
				</div>
			</Popover>
		</>
	)
}

function Materials({
	editor,
	line,
	add,
}: {
	editor: Editor
	line: Line
	add: (cue: string) => void
}) {
	const { t } = useTranslation('script')
	const cueLabels = useCueLabels(editor)
	const [slot, setSlot] = useState('center')
	const assets = editor.registry.entries.filter(
		(a) =>
			a.status === 'drawn' &&
			(a.type === 'character' || a.type === 'expression'
				? !line.speaker || a.id.startsWith(line.speaker + '/')
				: a.type === 'location'),
	)
	return (
		<>
			<SegmentedTabs
				size="sm"
				ariaLabel={t('演员图层')}
				items={[
					{ value: 'left', label: t('左侧') },
					{ value: 'center', label: t('中央') },
					{ value: 'right', label: t('右侧') },
				]}
				value={slot}
				onChange={setSlot}
			/>
			<div className={s.materials}>
				{assets.map((asset) => {
					const bg = asset.type === 'location'
					const label = assetDisplayName(editor, asset.id, cueLabels)
					return (
						<Button
							className={s.assetChoice}
							key={asset.id}
							variant="unstyled"
							onClick={() =>
								add(bg ? '@bg ' + asset.id : '@show ' + asset.id + ' ' + slot)
							}
						>
							<span className={s.assetThumb}>
								<img alt="" src={assetUrl(asset.path)} />
							</span>
							<span>{label}</span>
						</Button>
					)
				})}
			</div>
			{!assets.length && <p>{t('本句暂无可用画面。')}</p>}
		</>
	)
}

function MarkProposal({
	submit,
}: {
	submit: NonNullable<Props['proposeMark']>
}) {
	const { t } = useTranslation('script')
	const [open, setOpen] = useState(false)
	const [name, setName] = useState('')
	const [css, setCss] = useState('')
	const [perChar, setPerChar] = useState(false)
	const nameId = useId()
	const cssId = useId()
	return (
		<>
			<Button
				size="sm"
				variant="ghost"
				icon={Plus}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				{t('新建标记提案')}
			</Button>
			{open && (
				<div className={s.tools} data-testid="propose-mark">
					<div className={s.inlineField}>
						<label htmlFor={nameId}>{t('标记名')}</label>
						<TextInput
							id={nameId}
							className={s.detailField}
							value={name}
							onChange={setName}
						/>
					</div>
					<div className={s.inlineField}>
						<label htmlFor={cssId}>{t('标记样式')}</label>
						<TextInput
							id={cssId}
							className={s.detailField}
							value={css}
							onChange={setCss}
						/>
					</div>
					<Checkbox
						checked={perChar}
						onChange={setPerChar}
						label={t('逐字生效')}
					/>
					<Button
						size="sm"
						disabled={!/^[a-z][a-z0-9_-]*$/.test(name.trim()) || !css.trim()}
						onClick={() =>
							submit({ name: name.trim(), css: css.trim(), perChar })
						}
					>
						{t('提交标记提案')}
					</Button>
				</div>
			)}
		</>
	)
}

function Inspector({
	preview,
	proposeMark,
	line,
	editor,
	range,
	update,
	remove,
	close,
}: {
	preview: boolean
	line: Line
	proposeMark: Props['proposeMark']
	editor: Editor
	range?: Range
	update: (patch: Partial<Line>) => void
	remove: () => void
	close: () => void
}) {
	const { t } = useTranslation('script')
	const cueLabels = useCueLabels(editor)
	const [ruby, setRuby] = useState('')
	const [amount, setAmount] = useState('1')
	const aliasId = useId()
	const sourceId = useId()
	const rubyId = useId()
	const amountId = useId()
	const [rememberedSpeaker, setRememberedSpeaker] = useState(
		line.speaker || Object.keys(editor.speakerNames)[0] || '',
	)
	const { text: plainText, marks } = parseMarks(line.body)
	const from = range?.from ?? 0
	const to = range?.to ?? plainText.length
	const defaultSpeaker =
		rememberedSpeaker || Object.keys(editor.speakerNames)[0] || ''
	const speechKind = !line.speaker
		? 'narration'
		: line.inner
			? 'inner'
			: 'dialogue'

	function applyMark(name: string, arg = '', point = false) {
		const nextMark: InlineMark = point
			? { name, arg, start: to, end: to, point: true }
			: { name, arg, start: from, end: to }
		update({ body: addMark(line.body, nextMark) })
	}

	function markLabel(mark: InlineMark) {
		const partial =
			!mark.point && (mark.start > 0 || mark.end < plainText.length)
				? plainText.slice(mark.start, mark.end)
				: ''
		const base =
			mark.name === 'em'
				? t('强调')
				: mark.name === 'whisper'
					? t('耳语')
					: mark.name === 'ruby'
						? `${t('注音')} · ${mark.arg}`
						: mark.name === 'speed'
							? `${t('变速')} · ${mark.arg}×`
							: mark.name === 'wait'
								? t('停顿 {{sec}} 秒', { sec: mark.arg })
								: mark.name
		return partial ? `${base} · ${partial}` : base
	}

	return (
		<div className={s.inspector} data-testid="line-inspector">
			<div className={s.tools}>
				{line.kind === 'say' && (
					<>
						<SegmentedTabs
							size="sm"
							value={speechKind}
							items={[
								{ value: 'dialogue', label: t('台词') },
								{ value: 'inner', label: t('内心独白') },
								{ value: 'narration', label: t('旁白') },
							]}
							onChange={(kind) => {
								if (kind === 'narration') {
									if (line.speaker) setRememberedSpeaker(line.speaker)
									update({ speaker: '', inner: false, alias: '' })
								} else {
									const nextSpeaker = line.speaker || defaultSpeaker
									update({
										speaker: nextSpeaker,
										inner: kind === 'inner',
									})
								}
							}}
						/>
						{!line.speaker && (
							<SegmentedTabs
								size="sm"
								ariaLabel={t('旁白')}
								value={line.form ?? 'default'}
								items={[
									{ value: 'default', label: t('默认') },
									{ value: 'letter', label: t('书信') },
									{ value: 'signature', label: t('署名') },
									{ value: 'announcement', label: t('报幕') },
								]}
								onChange={(form) =>
									update({ form: form === 'default' ? undefined : form })
								}
							/>
						)}
						{line.speaker && (
							<div className={s.inlineField}>
								<label htmlFor={aliasId}>{t('显示名')}</label>
								<TextInput
									id={aliasId}
									className={s.detailField}
									value={line.alias}
									aria-label={t('显示名')}
									placeholder={t('显示名')}
									onChange={(alias) => update({ alias })}
								/>
							</div>
						)}
						{speechKind === 'dialogue' && (
							<div className={s.inlineField}>
								<label htmlFor={sourceId}>{t('声音来自')}</label>
								<TextInput
									id={sourceId}
									className={s.detailField}
									maxLength={24}
									value={line.voiceSource?.source ?? ''}
									onChange={(source) => {
										if (/[:〔〕]/.test(source)) return
										update({
											voiceSource: source.trim() ? { source } : undefined,
										})
									}}
								/>
							</div>
						)}
					</>
				)}
				<div className={s.inspectorClose}>
					<IconButton
						size="sm"
						label={t('删除这一行')}
						icon={Trash2}
						onClick={remove}
					/>
					<IconButton
						size="sm"
						label={t('收起细节')}
						icon={X}
						onClick={close}
					/>
				</div>
			</div>
			{line.kind !== 'wait' && (
				<>
					<div className={s.tools}>
						<span className={s.fieldLabel}>
							{range ? t('选中文字') : t('整句')}
						</span>
						<Button size="sm" onClick={() => applyMark('em')}>
							{t('强调')}
						</Button>
						<Button size="sm" onClick={() => applyMark('whisper')}>
							{t('耳语')}
						</Button>
						{Object.keys(editor.settings.customMarks).map((name) => (
							<Button key={name} size="sm" onClick={() => applyMark(name)}>
								{name}
							</Button>
						))}
						{proposeMark && <MarkProposal submit={proposeMark} />}
						{marks.length > 0 && (
							<Button
								size="sm"
								variant="ghost"
								onClick={() => update({ body: plain(line.body) })}
							>
								{t('清除标记')}
							</Button>
						)}
					</div>
					<div className={s.tools}>
						<div className={s.inlineField}>
							<label htmlFor={rubyId}>{t('读音')}</label>
							<TextInput
								id={rubyId}
								className={s.detailField}
								aria-label={t('读音')}
								value={ruby}
								onChange={setRuby}
								placeholder={t('读音')}
							/>
						</div>
						<Button
							size="sm"
							disabled={!ruby.trim()}
							onClick={() => {
								applyMark('ruby', ruby.trim())
								setRuby('')
							}}
						>
							{t('注音')}
						</Button>
						<div className={s.inlineField}>
							<label htmlFor={amountId}>{t('倍速/秒数')}</label>
							<TextInput
								id={amountId}
								className={s.numberField}
								aria-label={t('倍速或秒数')}
								value={amount}
								onChange={setAmount}
								inputMode="decimal"
							/>
						</div>
						<Button
							size="sm"
							disabled={!(Number(amount) > 0)}
							onClick={() => applyMark('speed', amount)}
						>
							{t('变速')}
						</Button>
						<Button
							size="sm"
							disabled={!(Number(amount) > 0)}
							onClick={() => applyMark('wait', amount, true)}
						>
							{t('停顿')}
						</Button>
					</div>
					{marks.length > 0 && (
						<div className={s.chipRow} data-testid="applied-marks">
							<span className={s.fieldLabel}>{t('已应用标记')}</span>
							{marks.map((mark, i) => (
								<Button
									key={`${mark.name}:${mark.arg}:${mark.start}:${mark.end}:${marks.slice(0, i + 1).filter((m) => m.name === mark.name && m.arg === mark.arg).length}`}
									size="sm"
									variant="secondary"
									icon={X}
									className={s.markChip}
									onClick={() => update({ body: removeMark(line.body, i) })}
								>
									{markLabel(mark)}
								</Button>
							))}
						</div>
					)}
				</>
			)}
			{!preview && (
				<details>
					<summary>
						<ChevronDown className={s.chevron} size={14} />
						{t('演出与表情')}
					</summary>
					<div className={s.chipRow}>
						{line.actions.map((cue, i) =>
							cue.startsWith('@') ? (
								<Button
									size="sm"
									key={line.actions.slice(0, i + 1).join(' ')}
									variant="secondary"
									icon={X}
									className={s.markChip}
									onClick={() =>
										update({ actions: line.actions.filter((_, j) => j !== i) })
									}
								>
									{formatCue(cue, editor, cueLabels)}
								</Button>
							) : null,
						)}
					</div>
					<Materials
						editor={editor}
						line={line}
						add={(cue) =>
							update({
								actions: [
									...line.actions.filter((a) =>
										cue.startsWith('@show')
											? !(
													a.startsWith('@show') &&
													a.split(' ')[2] === cue.split(' ')[2]
												)
											: !a.startsWith('@bg'),
									),
									cue,
								],
							})
						}
					/>
				</details>
			)}
		</div>
	)
}
