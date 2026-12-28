import { type StageState, slotX, stageView } from '@novelive/format/playback'
import {
	actionSpec,
	formatLine,
	type ScriptLine,
	type StageAction,
	slots,
} from '@novelive/format/script'
import type { DirectionOp } from '../../contract/direction'
import { invalid } from '../rework'
import type { Frame, Selection } from './timeline'

/** 退场和复位按原槽位；取景要见到人，表情还要能看清脸。 */
export function spriteAt(
	stage: StageState,
	target: string,
	scope: 'placed' | 'visible' | 'face' = 'placed',
) {
	const sprites =
		scope === 'placed' ? Object.values(stage.sprites) : stageView(stage).sprites
	const sprite = sprites.find((s) => s.assetId.split('/')[0] === target)
	if (sprite && !(scope === 'face' && sprite.shadow))
		return {
			slot: sprite.position,
			asset: sprite.assetId,
			position: slots.find((key) => slotX[key] === sprite.transform.x),
		}
}
function action(name: StageAction['name'], args: StageAction['args']) {
	return formatLine({ type: 'action', name, args, line: 0, col: 0 })
}
function transitionArgs(op: DirectionOp) {
	const { transition, pace, duration } = op
	return {
		...(transition && { transition }),
		...(duration !== undefined || pace
			? { duration: duration ?? seconds(0.2, pace) }
			: {}),
	}
}
function seconds(normal: number, pace: DirectionOp['pace']) {
	return pace === 'slow' ? normal * 2 : pace === 'fast' ? normal / 2 : normal
}
const options = {
	enter: ['target', 'asset', 'slot', 'transition', 'duration', 'pace'],
	exit: ['target', 'transition', 'duration', 'pace'],
	expression: ['target', 'asset', 'duration', 'pace'],
	focus: ['target', 'scale', 'duration', 'pace'],
	reset: ['duration', 'pace'],
	impact: ['strength', 'duration', 'pace'],
	pause: ['duration', 'pace'],
	background: ['asset', 'transition', 'duration', 'pace'],
	cg: ['asset', 'transition', 'duration', 'pace'],
	adjust: ['transition', 'duration', 'pace'],
	remove: [],
} satisfies Record<DirectionOp['op'], string[]>

/** Render one intention. Bounds refer to the original draft; a restoration precedes the next sentence's own cues. */
export function expand(
	selection: Selection,
	op: DirectionOp,
	old: ScriptLine | undefined,
	stage: StageState,
	waitId: string,
	end: Frame | undefined,
) {
	const { atLineId, untilLineId, asset, target, slot } = op
	const fail = (message: string): never => invalid(`#${atLineId}：${message}`)
	const allowed: string[] = options[op.op]
	for (const key of Object.keys(op))
		if (
			!['op', 'atLineId', 'untilLineId', 'replace'].includes(key) &&
			!allowed.includes(key)
		)
			fail(`动作 ${op.op} 不支持参数 ${key}。`)
	if (
		untilLineId &&
		![
			'focus',
			'enter',
			'exit',
			'expression',
			'reset',
			'background',
			'cg',
		].includes(op.op)
	)
		fail('这个动作不支持指定结束句。')
	if (op.duration !== undefined && op.pace) fail('持续秒数和节奏只选一项。')
	if (
		op.transition &&
		actionSpec('show')
			.optional?.find((p) => p.name === 'transition')
			?.read(op.transition) === undefined
	)
		fail('不支持这种转场。')
	const available = (id: string) => {
		const item = selection.options.assets.find((a) => a.id === id)
		if (item?.status !== 'drawn') return fail(`缺少可用素材 ${id}。`)
		return item
	}
	const duration = op.duration ?? seconds(0.4, op.pace)
	const attrs = transitionArgs(op)
	const start: string[] = []
	const restore: string[] = []
	let focus: string | undefined
	const person = target ?? asset?.split('/')[0]
	const sprite = person ? spriteAt(stage, person) : undefined
	if (asset && target && asset.split('/')[0] !== target)
		fail('素材与目标人物不一致。')
	switch (op.op) {
		case 'remove':
			if (!old) return fail('请选择要移除的指令。')
			break
		case 'adjust': {
			if (!old) return fail('请选择要调整的指令。')
			if (old.type === 'wait') {
				if (op.transition || op.duration === 0)
					return fail('停顿只能调整为正数秒。')
				start.push(
					formatLine({ ...old, seconds: attrs.duration ?? old.seconds }),
				)
			} else if (old.type === 'action') {
				const parameters = actionSpec(old.name).optional
				for (const key of Object.keys(attrs))
					if (!parameters?.some((p) => p.name === key))
						fail(`@${old.name} 不支持 ${key}。`)
				start.push(formatLine({ ...old, args: { ...old.args, ...attrs } }))
			}
			break
		}
		case 'background':
		case 'cg': {
			const cg = op.op === 'cg'
			const kind = asset && available(asset).type
			if (
				!asset ||
				(cg ? kind !== 'cg' : kind !== 'location' && kind !== 'variant')
			)
				return fail(cg ? '请选择可用的剧情插画。' : '请选择已绘制的背景。')
			const name = cg ? 'cg' : 'bg'
			start.push(action(name, { asset, ...attrs }))
			if (end && !(cg && end.actions.some((a) => a.name === 'cg'))) {
				// 结束句自己切插画时不用先闪回上一张。
				const prior = end.inherited
				const back = cg ? (prior.cg ?? 'none') : prior.background?.assetId
				if (!back) return fail('结束句之前没有可恢复的背景。')
				restore.push(action(name, { asset: back, ...attrs }))
			}
			break
		}
		case 'enter':
		case 'expression': {
			if (
				!asset ||
				!person ||
				!['character', 'expression'].includes(available(asset).type)
			)
				return fail('请选择已绘制的完整立绘。')
			if (op.op === 'enter') {
				const place = slots.find((s) => s === slot)
				if (!place) return fail('请选择有效站位。')
				if (sprite || stage.sprites[place])
					return fail('人物已登场或站位已被占用，请先调整原指令。')
				start.push(action('show', { asset, slot: place, ...attrs }))
				// @hide 优先解释为槽位；人物编号也可能恰好是 left、center 或 right。
				if (untilLineId)
					restore.push(action('hide', { target: place, ...attrs }))
			} else {
				if (!sprite) return fail(`人物 ${person} 尚未登场。`)
				if (sprite.asset.split('/')[1] !== asset.split('/')[1])
					return fail('表情与当前造型不一致。')
				start.push(action('face', { asset, ...attrs }))
				if (untilLineId)
					restore.push(
						action('face', { asset: available(sprite.asset).id, ...attrs }),
					)
			}
			break
		}
		case 'exit':
			if (!target || !sprite) return fail('请指定已登场的人物。')
			start.push(action('hide', { target: sprite.slot, ...attrs }))
			if (untilLineId) {
				restore.push(
					action('show', {
						asset: available(sprite.asset).id,
						slot: sprite.slot,
						...attrs,
					}),
				)
				if (stage.sprites[sprite.slot]?.shadow)
					restore.push(action('shadow', { target, mode: 'on' }))
				if (sprite.position && sprite.position !== sprite.slot)
					restore.push(
						action('move', {
							slot: sprite.slot,
							target: sprite.position,
							duration: 0,
						}),
					)
			}
			break
		case 'impact':
			if (op.strength === 0 || op.duration === 0)
				return fail('冲击的力度和时间必须大于零。')
			start.push(
				action('shake', {
					strength: op.strength ?? 0.35,
					duration: op.duration ?? seconds(0.25, op.pace),
				}),
			)
			break
		case 'pause':
			if (op.duration === 0) return fail('停顿时间必须大于零。')
			start.push(
				formatLine({
					type: 'wait',
					line: 0,
					col: 0,
					id: old?.type === 'wait' ? old.id : waitId,
					seconds: duration,
				}),
			)
			break
		case 'focus':
		case 'reset': {
			const { motion, zoom } = stage.camera
			if (op.op === 'focus') {
				if (!target || !sprite?.position)
					return fail(`找不到已登场的焦点人物 ${target ?? ''}。`)
				if (!spriteAt(stage, target, 'visible'))
					return fail('焦点人物已出画或被 CG、前景或其他人物遮挡。')
				available(sprite.asset)
				focus = sprite.position
				start.push(
					action('zoom', { scale: op.scale ?? 1.18, target: focus, duration }),
				)
			} else {
				start.push(action('camera', { motion: 'reset', duration }))
				if (untilLineId && motion !== 'reset')
					restore.push(action('camera', { motion, duration }))
			}
			if (untilLineId) restore.push(action('zoom', { ...zoom, duration }))
			break
		}
	}
	return {
		start,
		restore,
		focus,
		vacated: op.op === 'exit' && untilLineId ? sprite?.slot : undefined,
	}
}

export interface Guard {
	op: DirectionOp
	focus?: string
	vacated?: string
	shot: boolean
	start: string[]
	moved?: StageAction
	original?: StageState
}

function checkRetime(
	action: StageAction,
	original: StageState,
	now: StageState,
) {
	const { name, args } = action
	const character = (s: StageState, slot: string) =>
		Object.entries(s.sprites)
			.find(([key]) => key === slot)?.[1]
			.assetId.split('/')[0]
	if (name === 'zoom') {
		const target = slots.find((slot) => slot === (args.target ?? 'center'))
		if (!target) return
		// 两端都按移走的运镜取景；此前的镜头可能恰好裁掉要推近的人。
		const zoom = { target, scale: Number(args.scale) }
		const occupant = (s: StageState) =>
			stageView({ ...s, camera: { ...s.camera, zoom } })
				.sprites.find((sprite) => sprite.transform.x === slotX[target])
				?.assetId.split('/')[0]
		const who = occupant(original)
		if (who && occupant(now) !== who)
			invalid('移动镜头后焦点人物已离场、移动或被遮挡。')
	} else if (name === 'move' || name === 'hide') {
		const id = String(name === 'move' ? args.slot : args.target)
		if (
			slots.some((s) => s === id)
				? !character(now, id) || character(now, id) !== character(original, id)
				: !spriteAt(now, id)
		)
			invalid('移动指令后原来的人物已不在该位置。')
	} else if (name === 'shadow') {
		if (!spriteAt(now, String(args.target)))
			invalid('移动遮光指令后人物已离场。')
	} else if (name === 'show') {
		const who = String(args.asset).split('/')[0]
		const occupant = character(now, String(args.slot))
		if (occupant && occupant !== who) invalid('移动登场指令后站位已被占用。')
	} else if (name === 'face' || name === 'costume') {
		const who = String(args.asset).split('/')[0]
		const sprite = spriteAt(now, who, name === 'face' ? 'face' : 'visible')
		if (
			!sprite ||
			(name === 'face' &&
				sprite.asset.split('/')[1] !==
					spriteAt(original, who)?.asset.split('/')[1])
		)
			invalid('移动指令后人物已离场、被遮挡或造型已改变。')
	}
}
export function validateRange(
	lines: Frame[],
	{ op, focus, vacated, shot, moved, original }: Guard,
	row: number,
	before: Map<number, StageState>,
) {
	const from = lines.findIndex((l) => l.actions.some((a) => a.line === row))
	const stage = before.get(row)
	if (moved && original && stage) checkRetime(moved, original, stage)
	const end = op.untilLineId
		? lines.findIndex((l) => l.lineId === op.untilLineId)
		: from + 1
	if (from < 0 || end <= from) invalid('其他改动移除了需要的起止句。')
	const target = op.target ?? op.asset?.split('/')[0]
	for (let i = from; i < end; i++) {
		const { stage, lineId, actions } = lines[i]
		const sprite =
			target &&
			spriteAt(
				stage,
				target,
				op.op === 'exit'
					? 'placed'
					: op.op === 'expression'
						? 'face'
						: 'visible',
			)
		if (
			shot &&
			actions.some(
				(a) => a.line !== row && (a.name === 'camera' || a.name === 'zoom'),
			)
		)
			invalid(`#${lineId} 已有运镜，不能跨过它复位。`)
		if (
			focus &&
			(!sprite ||
				sprite.position !== focus ||
				stage.camera.zoom.target !== focus ||
				stage.camera.zoom.scale !== (op.scale ?? 1.18))
		)
			invalid(`#${lineId} 焦点人物已离场、移动或被遮挡，或取景已改变。`)
		if (op.op === 'cg' && stageView(stage).cover !== op.asset)
			invalid(`#${lineId} 剧情插画被遮挡或已换成其他画面。`)
		if (op.op === 'background' && stage.background?.assetId !== op.asset)
			invalid(`#${lineId} 背景已换成其他画面。`)
		if (vacated && Object.hasOwn(stage.sprites, vacated))
			invalid(`#${lineId} 原站位已被占用，不能让人物自动归位。`)
		if (
			op.op === 'reset' &&
			(stage.camera.motion !== 'reset' || stage.camera.zoom.scale !== 1)
		)
			invalid(`#${lineId} 其他运镜妨碍了复位。`)
		if (op.op === 'exit' && sprite) invalid(`#${lineId} 人物已重新登场。`)
		if (
			(op.op === 'expression' || op.op === 'enter') &&
			(!sprite ||
				sprite.asset !== op.asset ||
				(op.slot && sprite.slot !== op.slot))
		)
			invalid(`#${lineId} 人物已离场、被遮挡或造型已改变。`)
	}
}
