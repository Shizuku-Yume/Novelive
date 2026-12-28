import type { DirectionOp } from '@novelive/creator/contract'
import { type StageState, slotX } from '@novelive/format/playback'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
	Button,
	Details,
	NumberInput,
	SectionLabel,
	SegmentedTabs,
	Select,
} from '../../kit'
import s from './Direction.module.css'
import { assetUrl, type Editor, type Line, plain } from './document'

type Labels = {
	asset: (id: string, short?: boolean) => string
	cue: (raw: string) => string
	slot: Record<string, string>
	transitions: Record<string, string>
}
export function StageEdit({
	editor,
	lines,
	selected,
	stage,
	initialTarget,
	labels,
	onPreview,
	footer,
	disabled,
}: {
	editor: Editor
	lines: Line[]
	selected: Line[]
	stage?: StageState
	initialTarget?: string
	labels: Labels
	onPreview: (op: DirectionOp) => void
	footer: HTMLDivElement | null
	disabled: boolean
}) {
	const { t } = useTranslation('script')
	const first = selected[0]
	const sprites = Object.values(stage?.sprites ?? {})
	const cast = Array.from(
		new Set([
			...sprites.map((a) => a.assetId.split('/')[0]),
			...lines.map((l) => l.speaker),
			...lines.flatMap((l) =>
				l.actions.flatMap((a) =>
					/^\s*@show\s/.test(a)
						? [a.trim().split(/\s+/)[1]?.split('/')[0]]
						: [],
				),
			),
			...Object.keys(editor.speakerNames),
		]),
	).filter((id) => editor.speakerNames[id])
	const [target, pick] = useState(
		initialTarget ?? (first.speaker || cast[0] || ''),
	)
	const actor = sprites.find((a) => a.assetId.split('/')[0] === target)
	const current = target ? actor?.assetId : stage?.background?.assetId
	const [editing, edit] = useState<{ raw: string; index: number }>()
	const [type, setType] = useState<DirectionOp['op']>()
	const op = type ?? (!target ? 'background' : actor ? 'expression' : 'enter')
	const [image, choose] = useState('')
	const [position, setPosition] = useState<string>()
	const [transition, setTransition] = useState<string>()
	const [duration, setDuration] = useState<number>()
	const [amount, setAmount] = useState<number>()
	const [start, setStart] = useState(first.id)
	const [end, setEnd] = useState('')
	const trigger = selected.find((l) => l.id === start) ?? first
	const options = selected.map((l) => ({
		value: l.id,
		label:
			t('第 {{n}} 行', { n: lines.indexOf(l) + 1 }) +
			' · ' +
			(l.kind === 'wait' ? t('停顿') : plain(l.body).slice(0, 20)),
	}))
	const next = lines[lines.indexOf(selected[selected.length - 1]) + 1]
	const until = [
		...options.slice(selected.indexOf(trigger) + 1),
		...(next
			? [
					{
						value: next.id,
						label: t('第 {{n}} 行', { n: lines.indexOf(next) + 1 }),
					},
				]
			: []),
	]
	const actions = first.actions
		.filter((a) => a.trim().startsWith('@'))
		.map((raw, index) => ({ raw, index }))
	if (first.kind === 'wait')
		actions.push({ raw: '@wait ' + first.body, index: -1 })
	const assets = editor.registry.entries.filter(
		(a) =>
			a.status === 'drawn' &&
			(target
				? (a.type === 'character' || a.type === 'expression') &&
					a.id.startsWith(target + '/')
				: a.type === 'location' || a.type === 'variant'),
	)
	const asset =
		assets.find((a) => a.id === image) ??
		assets.find((a) => a.id === current) ??
		assets[0]
	const hasAsset = ['enter', 'expression', 'background'].includes(op)
	const supportsEnd = [
		'enter',
		'background',
		'exit',
		'expression',
		'focus',
		'reset',
	].includes(op)
	const showTransition =
		['enter', 'exit', 'background'].includes(op) ||
		(op === 'adjust' && /^\s*@(show|hide|bg)\s/.test(editing?.raw ?? ''))
	const timed =
		op !== 'adjust' ||
		/^\s*@(show|hide|bg|zoom|camera|move|face|costume|shake|wait)\b/.test(
			editing?.raw ?? '',
		)
	const replace = editing && { lineId: first.id, index: editing.index }
	const slot = position ?? actor?.position ?? 'center'
	const cut =
		transition ??
		(op === 'background' || editing?.raw.trim().startsWith('@bg ')
			? 'fade'
			: 'none')
	const place =
		actor && Object.entries(slotX).find(([, x]) => x === actor.transform.x)?.[0]
	const inherited = target
		? !actions.some(
				({ raw }) =>
					raw.includes(' ' + target + '/') ||
					(!!actor && raw.trim().startsWith('@move ' + actor.position + ' ')),
			)
		: !actions.some(({ raw }) => raw.trim().startsWith('@bg '))
	function selectType(value: DirectionOp['op'] | undefined) {
		setType(value)
		setDuration(undefined)
		setTransition(undefined)
		setAmount(undefined)
		setEnd('')
	}
	function preview() {
		const action: DirectionOp = { op, atLineId: trigger.id, replace }
		if (hasAsset) action.asset = asset?.id
		if (['enter', 'expression', 'exit', 'focus'].includes(op))
			action.target = target
		if (showTransition && (op !== 'adjust' || transition))
			action.transition = cut
		if (op === 'enter') action.slot = slot
		if (timed && duration !== undefined) action.duration = duration
		if (op === 'impact') action.strength = amount ?? 0.35
		if (op === 'focus') action.scale = amount ?? 1.15
		if (supportsEnd && end) action.untilLineId = end
		onPreview(action)
	}
	return (
		<>
			<div className={s.group}>
				<SectionLabel>{t('本句改动')}</SectionLabel>
				{!actions.length && <span className={s.meta}>{t('沿用上一句')}</span>}
				{actions.map((item) => (
					<div key={item.index} className={s.cue}>
						<span>{labels.cue(item.raw)}</span>
						<div className={s.cueActions}>
							<Button
								size="sm"
								variant="ghost"
								onClick={() => {
									edit(item)
									selectType('adjust')
									const raw = item.raw.trim()
									setTransition(/\btransition\s+(\S+)/.exec(raw)?.[1])
									const seconds = /\b(?:duration|@?wait)\s+([.\d]+)/.exec(
										raw,
									)?.[1]
									setDuration(seconds ? Number(seconds) : undefined)
									setStart(first.id)
								}}
							>
								{t('调整')}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() =>
									onPreview({
										op: 'remove',
										atLineId: first.id,
										replace: { lineId: first.id, index: item.index },
									})
								}
							>
								{t('移除')}
							</Button>
						</div>
					</div>
				))}
			</div>
			<div className={s.group}>
				<Select
					aria-label={t('舞台对象')}
					value={target}
					onChange={(value) => {
						pick(value)
						choose('')
						setPosition(undefined)
						selectType(undefined)
						edit(undefined)
					}}
					options={[
						{ value: '', label: t('背景') },
						...cast.map((value) => ({
							value,
							label: editor.speakerNames[value],
						})),
					]}
				/>
				<span className={s.meta}>
					{current
						? [
								inherited ? t('沿用') : t('本句改动'),
								(!hasAsset || asset?.id !== current) &&
									labels.asset(current, !!target),
								actor
									? labels.slot[place ?? actor.position]
									: labels.transitions[
											stage?.background?.transition?.name ?? 'none'
										],
								stage?.cg && t('剧情插图遮挡'),
							]
								.filter(Boolean)
								.join(' · ')
						: target
							? t('未登场')
							: t('无背景')}
				</span>
				{editing && (
					<div className={s.cueActions}>
						<span>{labels.cue(editing.raw)}</span>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => {
								edit(undefined)
								selectType(undefined)
							}}
						>
							{t('改为新增')}
						</Button>
					</div>
				)}
				<Select
					aria-label={t('演出动作')}
					value={op}
					onChange={selectType}
					options={[
						...(editing
							? [{ value: 'adjust' as const, label: t('调整原指令') }]
							: []),
						...(target
							? [
									{ value: 'enter' as const, label: t('登场') },
									{ value: 'exit' as const, label: t('退场') },
									{ value: 'expression' as const, label: t('表情') },
									{ value: 'focus' as const, label: t('镜头焦点') },
								]
							: [{ value: 'background' as const, label: t('背景') }]),
						{ value: 'impact', label: t('短促冲击') },
						{ value: 'pause', label: t('停顿') },
						{ value: 'reset', label: t('恢复全景') },
					]}
				/>
				{hasAsset &&
					(asset ? (
						<div className={s.asset}>
							<img alt="" src={assetUrl(asset.path)} />
							<Select
								aria-label={target ? t('造型与表情') : t('地点与时段')}
								value={asset.id}
								options={assets.map((a) => ({
									value: a.id,
									label: labels.asset(a.id, !!target),
								}))}
								onChange={choose}
							/>
						</div>
					) : (
						<span>{t('本句暂无可用画面。')}</span>
					))}
				{op === 'enter' && (
					<SegmentedTabs
						ariaLabel={t('演员图层')}
						size="sm"
						value={slot}
						onChange={setPosition}
						items={['left', 'center', 'right'].map((value) => ({
							value,
							label: labels.slot[value],
						}))}
					/>
				)}
				{showTransition && (
					<label htmlFor="direction-transition" className={s.field}>
						{t('切换方式')}
						<Select
							id="direction-transition"
							aria-label={t('切换方式')}
							value={cut}
							options={Object.entries(labels.transitions).map(
								([value, label]) => ({ value, label }),
							)}
							onChange={setTransition}
						/>
					</label>
				)}
				{(selected.length > 1 ||
					(supportsEnd && until.length > 0) ||
					timed) && (
					<Details summary={t('更多设置')} size="compact">
						<div className={s.stack}>
							{selected.length > 1 && (
								<label htmlFor="direction-start" className={s.field}>
									{t('触发行')}
									<Select
										id="direction-start"
										value={trigger.id}
										onChange={(id) => {
											setStart(id)
											setEnd('')
										}}
										options={options}
									/>
								</label>
							)}
							{supportsEnd && until.length > 0 && (
								<label htmlFor="direction-end" className={s.field}>
									{t('恢复行')}
									<Select
										id="direction-end"
										value={end}
										onChange={setEnd}
										options={[{ value: '', label: t('不自动恢复') }, ...until]}
									/>
								</label>
							)}
							{timed && (
								<label htmlFor="direction-duration" className={s.field}>
									{t('时长（秒）')}
									<NumberInput
										id="direction-duration"
										max={10}
										ariaLabel={t('时长（秒）')}
										min={0}
										step={0.1}
										value={duration}
										placeholder={t('默认')}
										onChange={setDuration}
									/>
								</label>
							)}
							{op === 'focus' && (
								<label htmlFor="direction-scale" className={s.field}>
									{t('放大倍数')}
									<NumberInput
										id="direction-scale"
										max={3}
										value={amount ?? 1.15}
										min={1}
										step={0.05}
										onChange={setAmount}
									/>
								</label>
							)}
							{op === 'impact' && (
								<label htmlFor="direction-strength" className={s.field}>
									{t('强度')}
									<NumberInput
										id="direction-strength"
										value={amount ?? 0.35}
										min={0}
										max={1}
										step={0.05}
										onChange={setAmount}
									/>
								</label>
							)}
						</div>
					</Details>
				)}
				{footer &&
					createPortal(
						<Button
							variant="primary"
							disabled={disabled || (hasAsset && !asset)}
							onClick={preview}
						>
							{t('预览改动')}
						</Button>,
						footer,
					)}
			</div>
		</>
	)
}
