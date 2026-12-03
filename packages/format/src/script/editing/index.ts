import { type CompileOptions, compileScript } from '../compile'
import { portraitsAt } from './portraits'

export interface SceneScript {
	sceneId: string
	nvs: string
}

export type LineEdit =
	| { kind: 'text'; lineId: string; previous: string; next: string }
	| { kind: 'expression'; lineId: string; previous: string; next: string }
	| {
			kind: 'insert'
			afterLineId: string | null
			lineId: string
			text: string
	  }
	| { kind: 'delete'; lineId: string }
	| {
			kind: 'move'
			lineId: string
			afterLineId: string | null
			/** IDs of the moved block, source order, anchor last. */
			block: string[]
	  }

export interface ScriptLinePatch {
	offset: number
	before: string
	after: string
}

export class ScriptEditError extends Error {
	constructor(
		readonly code: 'not_found' | 'stale_revision' | 'invalid_config',
		message: string,
	) {
		super(message)
	}
}

const newline = /\r\n?|\n/
const idSuffix = /\s+#([0-9a-f]{4})$/
const randomSuffix = () =>
	Array.from(crypto.getRandomValues(new Uint8Array(2)), (value) =>
		value.toString(16).padStart(2, '0'),
	).join('')

const lines = (nvs: string) => nvs.split(/(\r\n?|\n)/)

export function applyScriptLinePatch(nvs: string, patch: ScriptLinePatch) {
	const end = patch.offset + patch.before.length
	if (nvs.slice(patch.offset, end) !== patch.before)
		throw new ScriptEditError('stale_revision', '剧本行已改变，请刷新后重试。')
	return nvs.slice(0, patch.offset) + patch.after + nvs.slice(end)
}

export function compileEditorScript(
	scenes: readonly SceneScript[],
	options: Omit<CompileOptions, 'sceneIds' | 'previous' | 'makeId'>,
) {
	const result = compileScript(
		scenes.map(({ nvs }) => nvs.replace(/\r\n?/g, '\n')).join('\n'),
		{
			...options,
			sceneIds: scenes.map(({ sceneId }) => sceneId),
		},
	)
	if (!result.ok)
		throw new ScriptEditError(
			'invalid_config',
			result.diagnostics
				.filter(({ code }) => code.startsWith('E_'))
				.map(({ message }) => message)
				.join(' '),
		)
	if (result.scenes.length !== scenes.length)
		throw new ScriptEditError(
			'invalid_config',
			'每个剧本文件必须包含一个场景。',
		)
	return result.scenes
}

/** Result of one applied line edit: exact forward patch plus display payloads. */
export interface LineEditResult {
	patch: ScriptLinePatch
	nvs: string
	previous: string
	next: string
	/** Assigned id of an inserted line; unchanged id otherwise. */
	lineId: string
	/** Anchor the line stood at before a move/delete, for inverse reconstruction. */
	beforeAnchor: string | null
	/** Anchor the line stands at after an insert/move. */
	afterAnchor: string | null
}

type Options = Parameters<typeof compileEditorScript>[1]

/** Parser-line base: scenes join with `\n`, so each prior scene contributes its line count. */
function lineBase(scenes: readonly SceneScript[], sceneIndex: number) {
	return scenes
		.slice(0, sceneIndex)
		.reduce((sum, { nvs }) => sum + nvs.split(newline).length, 1)
}

/** Raw position of a parser line inside one scene NVS. */
function rawPosition(
	nvs: string,
	base: number,
	line: number,
): { offset: number; raw: string; end: number; index: number } {
	const rawLines = lines(nvs)
	const index = (line - base) * 2
	const offset = rawLines.slice(0, index).join('').length
	const raw = rawLines[index] ?? ''
	return { offset, raw, end: offset + raw.length, index }
}

/** Allocates a collision-free four-hex line id within one scene NVS. */
function allocateLineId(nvs: string) {
	const taken = new Set(
		Array.from(nvs.matchAll(/\s+#([0-9a-f]{4})\s*$/gm), (match) => match[1]),
	)
	for (let i = 0; i < 64; i++) {
		const id = randomSuffix()
		if (!taken.has(id)) return id
	}
	for (let i = 0; i <= taken.size; i++) {
		const id = i.toString(16).padStart(4, '0')
		if (!taken.has(id)) return id
	}
	throw new ScriptEditError('invalid_config', '场景已用尽四位句子 ID。')
}

/**
 * Anchor of the line position directly above a parser line: the id of the
 * nearest preceding text/wait line, or null when the position is the top of
 * the scene body.
 */
function anchorAbove(
	scene: CompiledSceneLike,
	lineNumber: number,
): string | null {
	let anchor: string | null = null
	for (const line of scene.scene.lines) {
		if (line.line >= lineNumber) break
		if (line.type !== 'action' && line.id) anchor = line.id
	}
	return anchor
}

type CompiledSceneLike = ReturnType<typeof compileEditorScript>[number]

export function editScriptLine(
	scenes: readonly SceneScript[],
	sceneId: string,
	edit: LineEdit,
	options: Options,
): LineEditResult {
	const sceneIndex = scenes.findIndex((scene) => scene.sceneId === sceneId)
	if (sceneIndex < 0) throw new ScriptEditError('not_found', '找不到场景。')
	const scene = scenes[sceneIndex]
	const base = lineBase(scenes, sceneIndex)
	const compiled = compileEditorScript(scenes, options)
	const compiledScene = compiled[sceneIndex]
	const beatOf = (lineId: string) => {
		const beat = compiledScene.beats.find(({ line }) => line?.id === lineId)
		if (!beat?.line) throw new ScriptEditError('not_found', '找不到剧本行。')
		// The throw above narrows `line` to present for every caller.
		return beat as typeof beat & { line: NonNullable<typeof beat.line> }
	}

	if (edit.kind === 'insert') {
		const trimmed = edit.text.trim()
		if (!trimmed || newline.test(edit.text))
			throw new ScriptEditError('invalid_config', '只能插入单行。')
		// Fresh inserts never carry an id — one is allocated. A line whose
		// text ends in `#<edit.lineId>` is a trusted reinsertion (undo of a
		// delete) restoring the original id, which keeps line ids stable
		// across the delete/undo round trip.
		const explicit = idSuffix.exec(trimmed)?.[1]
		const reinsert = explicit !== undefined && explicit === edit.lineId
		if (explicit !== undefined && !reinsert)
			throw new ScriptEditError(
				'invalid_config',
				'插入的句子不带句子 ID，保存时自动分配。',
			)
		// Position: end of the anchor's raw line (or of the `source` header for
		// a scene-top insert), so following action lines keep their beat.
		let position: ReturnType<typeof rawPosition>
		if (edit.afterLineId === null) {
			position = rawPosition(scene.nvs, base, compiledScene.scene.source.line)
		} else {
			position = rawPosition(
				scene.nvs,
				base,
				beatOf(edit.afterLineId).line.line,
			)
		}
		const rawLines = lines(scene.nvs)
		const eol = rawLines[position.index + 1] ?? '\n'
		const isTextual =
			!trimmed.startsWith('@') ||
			trimmed.startsWith('@caption') ||
			trimmed.startsWith('@wait')
		const id = reinsert
			? edit.lineId
			: isTextual
				? allocateLineId(scene.nvs)
				: undefined
		const inserted = reinsert ? trimmed : id ? `${trimmed} #${id}` : trimmed
		const patch: ScriptLinePatch = {
			offset: position.end,
			before: '',
			after: `${eol}${inserted}`,
		}
		const nvs = applyScriptLinePatch(scene.nvs, patch)
		validate(scenes, scene, sceneIndex, nvs, options)
		return {
			patch,
			nvs,
			previous: '',
			next: inserted,
			lineId: id ?? edit.lineId,
			beforeAnchor: null,
			afterAnchor: edit.afterLineId,
		}
	}

	if (edit.kind === 'delete') {
		const beat = beatOf(edit.lineId)
		const position = rawPosition(scene.nvs, base, beat.line.line)
		const rawLines = lines(scene.nvs)
		const trailing = rawLines[position.index + 1]
		const leading = rawLines[position.index - 1]
		// Remove exactly one adjoining EOL so no blank line is left behind.
		const patch: ScriptLinePatch =
			trailing !== undefined
				? {
						offset: position.offset,
						before: `${position.raw}${trailing}`,
						after: '',
					}
				: leading !== undefined
					? {
							offset: position.offset - leading.length,
							before: `${leading}${position.raw}`,
							after: '',
						}
					: { offset: position.offset, before: position.raw, after: '' }
		const nvs = applyScriptLinePatch(scene.nvs, patch)
		validate(scenes, scene, sceneIndex, nvs, options)
		return {
			patch,
			nvs,
			previous: position.raw.trim(),
			next: '',
			lineId: edit.lineId,
			beforeAnchor: anchorAbove(compiledScene, beat.line.line),
			afterAnchor: null,
		}
	}

	if (edit.kind === 'move') {
		const block = edit.block.length ? [...edit.block] : [edit.lineId]
		if (
			block[block.length - 1] !== edit.lineId ||
			new Set(block).size !== block.length
		)
			throw new ScriptEditError('invalid_config', '无效的移动范围。')
		if (edit.afterLineId !== null && block.includes(edit.afterLineId))
			throw new ScriptEditError('invalid_config', '不能移动到移动范围内部。')
		const positions = block.map((id) => {
			const beat = beatOf(id)
			return {
				id,
				line: beat.line.line,
				position: rawPosition(scene.nvs, base, beat.line.line),
			}
		})
		// The block must be contiguous but for blank lines: moving across
		// action lines would silently detach them from their cue.
		for (let i = 0; i + 1 < positions.length; i++) {
			const gap = scene.nvs.slice(
				positions[i].position.end,
				positions[i + 1].position.offset,
			)
			if (!/^(\r\n?|\n)*$/.test(gap))
				throw new ScriptEditError(
					'invalid_config',
					'只能移动相邻的句子；中间隔着演出指令。',
				)
		}
		const first = positions[0]
		const last = positions[positions.length - 1]
		const rawLines = lines(scene.nvs)
		const trailingEol = rawLines[last.position.index + 1] ?? ''
		const blockStart = first.position.offset
		const blockEnd = last.position.end + trailingEol.length
		const blockText = scene.nvs.slice(blockStart, blockEnd)
		const without = scene.nvs.slice(0, blockStart) + scene.nvs.slice(blockEnd)
		// insertion lands at the start of the line following the anchor (or
		// right after the `source` header for a scene-top move).
		const removedScene = { ...scene, nvs: without }
		const removedScenes = scenes.map((item) =>
			item === scene ? removedScene : item,
		)
		const removedCompiled = compileEditorScript(removedScenes, options)
		const removedBase = lineBase(removedScenes, sceneIndex)
		let anchorPosition: { end: number; index: number }
		if (edit.afterLineId === null) {
			const sourceLine = removedCompiled[sceneIndex].scene.source.line
			anchorPosition = rawPosition(without, removedBase, sourceLine)
		} else {
			const beat = removedCompiled[sceneIndex].beats.find(
				({ line }) => line?.id === edit.afterLineId,
			)
			if (!beat?.line)
				throw new ScriptEditError('not_found', '找不到移动目标位置。')
			anchorPosition = rawPosition(without, removedBase, beat.line.line)
		}
		const removedLines = lines(without)
		const anchorEol = removedLines[anchorPosition.index + 1]
		// Insertion point in `without` coordinates: start of the line after
		// the anchor. When the anchor is the file's last line (no trailing
		// EOL), the block keeps its own trailing EOL so the anchor gains one
		// from the splice.
		const insertionPoint = anchorPosition.end + (anchorEol?.length ?? 0)
		const blockEol = trailingEol || '\n'
		let rearranged: string
		if (anchorEol === undefined && insertionPoint === without.length) {
			// Anchor lacks a trailing EOL: the block's trailing EOL terminates
			// the anchor instead, and the block ends the file without one.
			const stripped = blockText.replace(/\r\n?$|\n$/, '')
			rearranged = `${without}${blockEol}${stripped}`
		} else {
			rearranged =
				without.slice(0, insertionPoint) +
				blockText +
				without.slice(insertionPoint)
		}
		// A move that rearranges nothing (the block already sits at the
		// target position) is a semantic no-op: reporting empty payloads
		// lets the batch loop skip it instead of rewriting the file with
		// whitespace churn and a phantom history row.
		const unchanged = rearranged === scene.nvs
		// Whole-scene exact patch: move rearranges two spans, so the patch
		// covers the scene text; inverse undo stays exact.
		const patch: ScriptLinePatch = {
			offset: 0,
			before: scene.nvs,
			after: rearranged,
		}
		const nvs = rearranged
		validate(scenes, scene, sceneIndex, nvs, options)
		return {
			patch,
			nvs,
			previous: unchanged ? '' : first.position.raw.trim(),
			next: unchanged ? '' : first.position.raw.trim(),
			lineId: edit.lineId,
			beforeAnchor: anchorAbove(compiledScene, first.line),
			afterAnchor: edit.afterLineId,
		}
	}

	// text / expression replacements
	const beat = beatOf(edit.lineId)
	function patchAt(line: number, replacement: (raw: string) => string) {
		const position = rawPosition(scene.nvs, base, line)
		return {
			offset: position.offset,
			before: position.raw,
			after: replacement(position.raw),
		}
	}

	let patch: ScriptLinePatch
	let previous: string
	let next: string
	if (edit.kind === 'text') {
		// @wait 行同样是带 id 的文字行：创作者在编辑器里调等待时长，
		// 与改台词/旁白走同一条单行星替换通道（ED-3）。
		if (beat.line.type !== 'text' && beat.line.type !== 'wait')
			throw new ScriptEditError('invalid_config', '只能修改文字行。')
		const before = rawPosition(scene.nvs, base, beat.line.line).raw
		previous = before.trim()
		const supplied = edit.previous.trim()
		if (supplied !== previous && supplied !== previous.replace(idSuffix, ''))
			throw new ScriptEditError('stale_revision', '文字已改变，请刷新后重试。')
		const replacement = edit.next.trim()
		const id = idSuffix.exec(replacement)?.[1]
		if (!replacement || newline.test(edit.next) || (id && id !== edit.lineId))
			throw new ScriptEditError(
				'invalid_config',
				'只可替换单行且不可更改句子 ID。',
			)
		next = id ? replacement : `${replacement} #${edit.lineId}`
		patch = patchAt(beat.line.line, (raw) =>
			raw.replace(raw.trim(), () => next),
		)
	} else {
		const portraits = portraitsAt(compiled, beat)
		const speaker = beat.line.type === 'text' ? beat.line.speaker : undefined
		const matches = [...portraits].filter(
			([, { id }]) =>
				id === edit.previous &&
				(speaker === undefined || id.split('/')[0] === speaker),
		)
		if (matches.length !== 1)
			throw new ScriptEditError('stale_revision', '此句没有唯一匹配的原表情。')
		const asset = options.assets.find(({ id }) => id === edit.next)
		if (
			!asset ||
			(asset.type !== 'expression' && asset.type !== 'character') ||
			edit.previous.split('/').length !== 3 ||
			edit.next.split('/').slice(0, -1).join('/') !==
				edit.previous.split('/').slice(0, -1).join('/')
		)
			throw new ScriptEditError(
				'invalid_config',
				'请选择同一角色和造型的表情。',
			)
		const [slot, { action }] = matches[0]
		previous = edit.previous
		next = edit.next
		const rawLines = lines(scene.nvs)
		const beatIndex = (beat.line.line - base) * 2
		const eol = rawLines[beatIndex + 1] ?? rawLines[beatIndex - 1]
		const linePatch = patchAt(
			beat.line.line,
			(raw) => `@show ${next} ${slot}${eol}${raw}`,
		)
		if (action.name === 'show' && beat.actions.includes(action)) {
			patch = patchAt(action.line, (raw) =>
				raw.replace(/\S+/g, (token) =>
					token === action.args.asset ? next : token,
				),
			)
		} else {
			patch = linePatch
		}
		const beats = compiled.flatMap((item) => item.beats)
		const following = beats[beats.indexOf(beat) + 1]
		const firstAction = following?.actions[0]
		if (
			following &&
			(firstAction?.name !== 'show' || firstAction.args.slot !== slot)
		) {
			// Restore the old expression in the same file, including at a scene boundary.
			const tail = scene.nvs.slice(
				patch.offset + patch.before.length,
				linePatch.offset + linePatch.before.length,
			)
			patch = {
				offset: patch.offset,
				before: patch.before + tail,
				after: `${patch.after}${tail}${eol}@show ${previous} ${slot}`,
			}
		}
	}

	const nvs =
		previous === next ? scene.nvs : applyScriptLinePatch(scene.nvs, patch)
	const updated = compileEditorScript(
		scenes.map((item) => (item === scene ? { ...scene, nvs } : item)),
		options,
	)
	// 行类型不得跨界：文字行还是文字行，@wait 还是 @wait——等待时长
	// 可以调，但不能把一句台词改成停顿（反之亦然）。
	if (
		edit.kind === 'text' &&
		!updated[sceneIndex].scene.lines.some(
			(line) => line.type === beat.line.type && line.id === edit.lineId,
		)
	)
		throw new ScriptEditError('invalid_config', '只能替换成文字行。')
	return {
		patch,
		nvs,
		previous,
		next,
		lineId: edit.lineId,
		beforeAnchor: null,
		afterAnchor: null,
	}
}

/** Compile-validates one scene replacement, throwing diagnostics as edit errors. */
function validate(
	scenes: readonly SceneScript[],
	scene: SceneScript,
	sceneIndex: number,
	nvs: string,
	options: Options,
) {
	compileEditorScript(
		scenes.map((item, index) =>
			index === sceneIndex ? { ...scene, nvs } : item,
		),
		options,
	)
}
