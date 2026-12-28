import { direct, emptyStage, type StageState } from '@novelive/format/playback'
import {
	type CompileOptions,
	compileEditorScript,
	type ScriptLine,
	type StageAction,
} from '@novelive/format/script'
import type { DirectionRequest } from '../../contract/direction'
import { invalid } from '../rework'

export type Scenes = DirectionRequest['scenes']
export type Options = Pick<
	CompileOptions,
	'assets' | 'paragraphIds' | 'customMarks' | 'speakers'
>
export type Frame = {
	sceneId: string
	lineId: string
	line: Exclude<ScriptLine, StageAction>
	actions: StageAction[]
	inherited: StageState
	stage: StageState
}

// Playback includes synthetic entrances and exits. Only the parser's own rows are editable.
export function timeline(scenes: Scenes, options: Options) {
	const compiled = compileEditorScript(scenes, options)
	const frames: Frame[] = []
	const before = new Map<number, StageState>()
	let stage = emptyStage()
	for (const [i, { scene, beats }] of compiled.entries()) {
		const { sceneId, sourceIds } = scenes[i]
		const start = options.paragraphIds.indexOf(scene.source.from)
		if (
			sourceIds.at(-1) !== scene.source.to ||
			sourceIds.some((id, j) => options.paragraphIds[start + j] !== id)
		)
			invalid(`「${scene.title}」的原段边界与剧本不一致。`)
		let cursor = 0
		for (const beat of beats) {
			const inherited = stage
			for (const action of beat.actions) {
				if (!before.has(action.line)) before.set(action.line, stage)
				stage = direct(stage, action)
			}
			const line = beat.line
			if (!line?.id) continue
			const actions: StageAction[] = []
			for (; cursor < scene.lines.length; ) {
				const native = scene.lines[cursor++]
				if (native.type !== 'action') break
				actions.push(native)
			}
			frames.push({ sceneId, lineId: line.id, line, actions, inherited, stage })
		}
	}
	return { frames, before }
}

export interface Selection {
	input: DirectionRequest
	options: Options
	index: number
	frames: Frame[]
	lines: Frame[]
	before: Map<number, StageState>
	from: number
	to: number
	rows: string[]
	newline: string
	base: number
	row: (line: ScriptLine) => string
}
export function select(input: DirectionRequest, options: Options): Selection {
	const { sceneId, fromLineId, toLineId, scenes } = input
	const index = scenes.findIndex((s) => s.sceneId === sceneId)
	if (index < 0) invalid('选中的场次不存在。')
	const { frames, before } = timeline(scenes, options)
	const lines = frames.filter((f) => f.sceneId === sceneId)
	const from = lines.findIndex((f) => f.lineId === fromLineId)
	const to = lines.findIndex((f) => f.lineId === toLineId)
	if (from < 0 || to < from) invalid('选段起止句不存在或顺序颠倒。')
	const raw = scenes[index].nvs
	const newline = raw.includes('\r\n') ? '\r\n' : '\n'
	const rows = raw.split(/\r\n?|\n/)
	let base = 1
	for (let i = 0; i < index; i++) base += scenes[i].nvs.split(/\r\n?|\n/).length
	const row = (line: ScriptLine) => rows[line.line - base]
	for (const f of lines)
		if (!row(f.line)?.trimEnd().endsWith(`#${f.lineId}`))
			invalid('剧本中有未编号的句子，请先补全句子编号。')
	return {
		input,
		options,
		index,
		frames,
		lines,
		before,
		from,
		to,
		rows,
		newline,
		base,
		row,
	}
}

/** Transitions and shake are performances, not persistent state. */
export function snapshot(stage: StageState) {
	const {
		camera: { motion, zoom },
		sprites,
		background,
		cg,
		foreground,
		mask,
		filter,
		particle,
	} = stage
	return {
		background: background?.assetId,
		cg,
		foreground,
		motion,
		zoom,
		mask,
		filter,
		particle,
		sprites: Object.entries(sprites).map(([slot, s]) => ({
			slot,
			asset: s.assetId,
			x: s.transform.x,
			...(s.shadow && { shadow: true }),
		})),
	}
}
