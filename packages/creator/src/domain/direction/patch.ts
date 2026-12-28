import { isDeepStrictEqual } from 'node:util'
import type { ScriptLine, StageAction } from '@novelive/format/script'
import type { DirectionGroup, DirectionOp } from '../../contract/direction'
import { invalid } from '../rework'
import { expand, type Guard, validateRange } from './operations'
import { type Frame, type Selection, snapshot, timeline } from './timeline'

interface Patch {
	inserts: Map<number, string[][]>
	replacements: Map<number, string[]>
	touched: Set<Frame>
	guards: Guard[]
}
function patch(): Patch {
	return {
		inserts: new Map(),
		replacements: new Map(),
		touched: new Set(),
		guards: [],
	}
}

function anchor(selection: Selection, id: string, exclusive = false) {
	const { from, to, lines } = selection
	const index = lines.findIndex((f) => f.lineId === id)
	if (index < from || index > to + Number(exclusive))
		invalid(`句子 #${id} 不在选段内。`)
	return lines[index]
}
function original(frame: Frame, index: number): ScriptLine {
	if (index === -1) {
		if (frame.line.type !== 'wait' || frame.line.seconds === undefined)
			invalid('只能调整或删除定时停顿。')
		return frame.line
	}
	return (
		frame.actions[index] ?? invalid(`#${frame.lineId} 找不到所选演出指令。`)
	)
}
function insert(p: Patch, line: number, rows: string[]) {
	const prior = p.inserts.get(line)
	if (prior) prior.push(rows)
	else p.inserts.set(line, [rows])
}
function replace(p: Patch, line: number, rows: string[]) {
	if (p.replacements.has(line)) invalid('同一条演出指令不能重复修改。')
	p.replacements.set(line, rows)
}
function isShot(action: StageAction) {
	return action.name === 'zoom' || action.name === 'camera'
}
function plan(selection: Selection, ops: DirectionOp[]) {
	const p = patch()
	let waitIds: Set<string> | undefined
	for (const op of ops) {
		const at = anchor(selection, op.atLineId)
		const end = op.untilLineId
			? anchor(selection, op.untilLineId, true)
			: undefined
		if (end && end.line.line <= at.line.line) invalid('恢复句必须晚于触发句。')
		const source = op.replace && anchor(selection, op.replace.lineId)
		const old = source && op.replace && original(source, op.replace.index)
		if (op.op === 'remove' && at !== source) invalid('移除指令时必须选中原句。')
		const same = at === source
		let stage = at.stage
		if (same && old?.type === 'action') {
			stage = selection.before.get(old.line) ?? at.inherited
		} else if (
			p.touched.size &&
			['enter', 'exit', 'expression', 'focus', 'reset'].includes(op.op)
		) {
			// Within one group, an entrance can make a later focus or expression possible.
			// The source indices for replacements still address the original draft.
			const prior = timeline(
				materialize(selection, p).scenes,
				selection.options,
			)
			stage =
				prior.frames.find(
					(f) => f.sceneId === at.sceneId && f.lineId === at.lineId,
				)?.stage ?? invalid('同组操作已移除触发句。')
		}
		const moved =
			!same && op.op === 'adjust' && old?.type === 'action' ? old : undefined
		const shot =
			op.op === 'focus' || op.op === 'reset' || !!(moved && isShot(moved))
		if (shot && at.actions.some((a) => isShot(a) && !(same && a === old)))
			invalid(`#${at.lineId} 已有运镜，请明确选择要替换的指令。`)
		if (source && moved && isShot(moved)) {
			const first = Math.min(at.line.line, source.line.line)
			const last = Math.max(at.line.line, source.line.line)
			if (
				selection.lines.some(
					(f) =>
						f.line.line > first && f.line.line < last && f.actions.some(isShot),
				)
			)
				invalid('不能跨过已有运镜移动镜头。')
		}
		let waitId = ''
		if (op.op === 'pause' && old?.type !== 'wait') {
			// Give each trigger its own free ID even if adjacent groups are deselected.
			waitIds ??= new Set(selection.lines.map((f) => f.lineId))
			let rank = selection.lines.indexOf(at) - selection.from
			for (let n = 0; n < 65536; n++) {
				const candidate = n.toString(16).padStart(4, '0')
				if (!waitIds.has(candidate) && rank-- === 0) {
					waitId = candidate
					break
				}
			}
			if (!waitId) invalid('本场已没有可用的停顿编号。')
			waitIds.add(waitId)
		}
		const { start, restore, focus, vacated } = expand(
			selection,
			op,
			old,
			stage,
			waitId,
			end,
		)
		if (source && old) {
			p.touched.add(source)
			replace(p, old.line, same ? start : [])
		}
		if (!same) insert(p, at.line.line, start)
		p.touched.add(at)
		if (end) {
			p.touched.add(end)
			insert(p, end.actions[0]?.line ?? end.line.line, restore)
		}
		if (
			shot ||
			moved ||
			['enter', 'expression', 'exit', 'cg', 'background'].includes(op.op)
		)
			p.guards.push({
				op,
				focus,
				vacated,
				shot,
				start,
				moved,
				original: moved && selection.before.get(moved.line),
			})
	}
	return p
}
function materialize(selection: Selection, p: Patch) {
	const { input, index, base, rows, newline } = selection
	// Keep a generated cue's physical position: replacing a wait can remove its
	// anchor and merge its native actions into the following beat.
	const positions = new Map<string[], number>()
	const changed: string[] = []
	function emit(batch: string[]) {
		positions.set(batch, base + changed.length)
		changed.push(...batch)
	}
	for (const [i, row] of rows.entries()) {
		for (const batch of p.inserts.get(i + base) ?? []) emit(batch)
		const replacement = p.replacements.get(i + base)
		if (replacement) emit(replacement)
		else changed.push(row)
	}
	const scenes = [...input.scenes]
	scenes[index] = { ...scenes[index], nvs: changed.join(newline) }
	return { scenes, positions }
}
function render(selection: Selection, p: Patch) {
	const { input, lines, to, options } = selection
	const { scenes, positions } = materialize(selection, p)
	const { frames, before } = timeline(scenes, options)
	const current = frames.filter((f) => f.sceneId === input.sceneId)
	for (const guard of p.guards) {
		const row =
			positions.get(guard.start) ?? invalid('演出指令已被其他改动移除。')
		validateRange(current, guard, row, before)
	}
	const changes: DirectionGroup['changes'] = []
	for (const f of p.touched) {
		const before: string[] = [],
			after: string[] = []
		for (const line of [...f.actions, f.line]) {
			for (const inserted of p.inserts.get(line.line) ?? [])
				after.push(...inserted)
			if (line.type === 'text') continue
			const native = selection.row(line)
			before.push(native)
			after.push(...(p.replacements.get(line.line) ?? [native]))
		}
		if (!isDeepStrictEqual(before, after))
			changes.push({ lineId: f.lineId, before, after })
	}
	if (!changes.length) invalid('所选指令没有变化。')
	const tail = selection.frames.indexOf(lines[to]) + 1
	let influence: DirectionGroup['influence']
	// The first explicit CG in a scene disables automatic dismissal of the
	// previous scene's CG, even before this insertion. Never edit that lead-in.
	function differs(a: Frame, b: Frame) {
		return (
			a.sceneId !== b.sceneId ||
			a.lineId !== b.lineId ||
			(a.stage !== b.stage &&
				!isDeepStrictEqual(snapshot(a.stage), snapshot(b.stage)))
		)
	}
	for (let i = 0; i < selection.from; i++) {
		if (differs(lines[i], current[i]))
			invalid('改动会影响选段前的画面，请从本场开头选起。')
	}
	// Inserted and removed waits shift beat offsets only inside the selection.
	for (
		let i = selection.frames.length - 1, j = frames.length - 1;
		i >= tail;
		i--, j--
	) {
		const original = selection.frames[i]
		if (differs(original, frames[j])) {
			influence = { sceneId: original.sceneId, lineId: original.lineId }
			break
		}
	}
	return { scenes, changes, influence }
}

export function applyDirection(
	selection: Selection,
	plans: Pick<DirectionGroup, 'ops' | 'reason'>[],
	bounded = false,
) {
	const combined = patch()
	let scenes = selection.input.scenes
	const groups: DirectionGroup[] = plans.map(({ reason, ops }) => {
		const p = plan(selection, ops)
		const result = render(selection, p)
		if (plans.length === 1) scenes = result.scenes
		else {
			for (const [line, batches] of p.inserts)
				for (const rows of batches) insert(combined, line, rows)
			for (const [line, rows] of p.replacements) replace(combined, line, rows)
			for (const frame of p.touched) combined.touched.add(frame)
			combined.guards.push(...p.guards)
		}
		return {
			reason,
			ops,
			changes: result.changes,
			...(result.influence && { influence: result.influence }),
		}
	})
	if (plans.length > 1) {
		const result = render(selection, combined)
		if (bounded && result.influence)
			invalid('组合改动会改变选段外的演出，请指定恢复句或扩大选段。')
		scenes = result.scenes
	}
	return { scenes, groups }
}
