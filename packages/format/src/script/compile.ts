import type { AssetRegistry } from '../model/metadata'
import { isAudioAction, type SceneAudio, sceneAudio } from './audio'
import { formatLine } from './format'
import { actionSpec, slots } from './grammar'
import { assignScriptIds, type IdentityOptions } from './identity'
import { parseScript } from './parse'
import type { Diagnostic, Scene, ScriptLine, StageAction } from './schema'

type Asset = AssetRegistry['entries'][number]
type Slot = (typeof slots)[number]
type Point = Pick<Diagnostic, 'line' | 'col'>
type Report = (
	code: Diagnostic['code'],
	at: Point,
	message: string,
	hint: string,
) => void
type Sprite = { character: string; costume: string; assetId: string }
type Stage = {
	/** 正盖着一张 CG。 */
	cg?: boolean
	cast: Map<Slot, Sprite>
	/** 每个人最近一次站的位置和穿的衣服，退场后还记得。 */
	last?: Map<string, { slot: Slot; costume: string }>
	location?: string
	relocations?: Map<StageAction, Slot[]>
}
export type CompiledAction = StageAction & {
	assets: Array<{ id: string; slot?: Slot }>
}
export type Advance =
	| { kind: 'click' | 'auto' }
	| { kind: 'delay'; seconds: number }
export interface Beat {
	actions: CompiledAction[]
	line?: Exclude<ScriptLine, StageAction>
	advance: Advance
}
export interface CompiledScene {
	scene: Scene
	beats: Beat[]
	audio?: SceneAudio
}
export interface CompileOptions extends IdentityOptions {
	paragraphIds: readonly string[]
	assets: readonly Asset[]
	speakers: Iterable<string>
	customMarks?: Iterable<string>
	/** Supply the work's committed catalogue (including an empty set) at publication. */
	musicIds?: ReadonlySet<string>
	/** 播放已发布的章节：缺一张图就跳过那条指令，不拦住整章。 */
	playback?: boolean
}

function lookup(entries: readonly Asset[]) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]))
	const aliases = new Map<string, Asset | null>()
	for (const entry of entries) {
		const parts = entry.id.split('/')
		const costume =
			entry.type === 'character' && parts.length === 3
				? parts.slice(0, 2).join('/')
				: undefined
		for (const alias of costume ? [...entry.aliases, costume] : entry.aliases) {
			const existing = aliases.get(alias)
			aliases.set(
				alias,
				existing === undefined || existing === entry ? entry : null,
			)
		}
	}
	return (id: string) => byId.get(id) ?? aliases.get(id)
}

function validateSource(
	scenes: readonly Scene[],
	paragraphs: readonly string[],
	report: Report,
) {
	const indices = new Map(paragraphs.map((id, index) => [id, index]))
	let expected = 0
	let valid = true
	for (const { source } of scenes) {
		const from = indices.get(source.from)
		const to = indices.get(source.to)
		if (from === undefined || to === undefined || from > to) {
			const offset =
				from !== undefined && to === undefined ? source.from.length + 1 : 0
			report(
				'E_SOURCE_RANGE',
				{ line: source.line, col: source.col + offset },
				'原文范围不存在或顺序颠倒。',
				'选择本章内有效的段落起止编号。',
			)
			valid = false
			continue
		}
		if (valid && from !== expected)
			report(
				'W_SOURCE_COVERAGE',
				source,
				'场景原文范围有重叠、断档或顺序错误。',
				`该场景应从 ${paragraphs[expected] ?? '章末'} 开始。`,
			)
		expected = to + 1
	}
	const last = scenes.at(-1)
	if (valid && last && expected !== paragraphs.length)
		report(
			'W_SOURCE_COVERAGE',
			last.source,
			'最后一个场景没有覆盖到章末。',
			'各范围按顺序覆盖本章每一段一次。',
		)
}

function compileAction(
	line: StageAction,
	stage: Stage,
	find: ReturnType<typeof lookup>,
	report: Report,
): CompiledAction {
	const { cast } = stage
	const spec = actionSpec(line.name)
	const args = {
		...Object.fromEntries(
			(spec.optional ?? []).map(({ name, default: fallback }) => [
				name,
				fallback as string | number,
			]),
		),
		...line.args,
	}
	const assets: CompiledAction['assets'] = []
	const resolve = (
		id: string,
		allowed?: readonly Asset['type'][],
		slot?: Slot,
	) => {
		const asset = find(id)
		if (!asset || (allowed && !allowed.includes(asset.type))) {
			report(
				'E_ASSET',
				line,
				`未登记、歧义或类型错误的素材：${id}`,
				'使用素材登记表中的正确 ID 或无歧义的别名。',
			)
			return
		}
		assets.push(slot ? { id: asset.id, slot } : { id: asset.id })
		return asset
	}
	const absent = (target: string) => {
		report(
			'W_STAGE',
			line,
			`舞台上找不到 ${target}`,
			'这条指令没有效果；先用 @show 让角色上台。',
		)
		return { ...line, args, assets: [] }
	}
	// 给没上台的人换表情或衣服，就是让他这样上台：换地点清场后常这么写。
	const enter = (asset: Asset) => {
		const [character] = asset.id.split('/')
		const wanted = [
			stage.last?.get(character)?.slot,
			...(cast.size ? (['right', 'left', 'center'] as const) : []),
			'center' as const,
		]
		const slot = wanted.find((s) => s && !cast.has(s))
		// 台上站满了：这次不上台，图仍算用到，发布时一起带上。
		if (!slot) return { ...absent(character), assets }
		return compileAction(
			{ ...line, name: 'show', args: { asset: asset.id, slot } },
			stage,
			find,
			report,
		)
	}
	const remember = (slot: Slot, character: string, costume: string) => {
		stage.last ??= new Map()
		stage.last.set(character, { slot, costume })
	}
	const onStage = (character: string) =>
		[...cast.values()].some((sprite) => sprite.character === character)
	const changeCostume = (asset: Asset) => {
		const [character, costume] = asset.id.split('/')
		for (const [key, sprite] of cast) {
			if (sprite.character !== character) continue
			cast.set(key, { character, costume, assetId: asset.id })
			remember(key, character, costume)
		}
	}
	const input = String(args.asset)
	const slot = args.slot as Slot
	switch (line.name) {
		case 'bg': {
			const asset = resolve(input, ['location', 'variant'])
			if (asset) {
				const location = asset.id.split('/')[0]
				if (stage.location === location && line.args.transition === undefined)
					args.transition = 'none'
				stage.location = location
			}
			break
		}
		case 'cg':
			stage.cg = input !== 'none'
			if (stage.cg) resolve(input, ['cg'])
			break
		case 'fg':
			if (input !== 'none') resolve(input)
			break
		case 'show': {
			const asset = resolve(input, ['character', 'expression'], slot)
			if (asset) {
				const [character, costume] = asset.id.split('/')
				// 同一个人只站一处：换位置登场时，原来的位置空出来。
				const old = slots.filter(
					(s) => s !== slot && cast.get(s)?.character === character,
				)
				if (old.length && stage.relocations && line.line === 0)
					stage.relocations.set(line, old)
				for (const s of old) cast.delete(s)
				cast.set(slot, { character, costume, assetId: asset.id })
				remember(slot, character, costume)
			}
			break
		}
		case 'hide': {
			const target = String(args.target)
			if (slots.includes(target as Slot)) cast.delete(target as Slot)
			else
				for (const [key, sprite] of cast)
					if (sprite.character === target) cast.delete(key)
			break
		}
		case 'move':
			if (!cast.has(slot)) return absent(slot)
			break
		case 'shadow':
			if (!onStage(String(args.target))) return absent(String(args.target))
			break
		case 'face': {
			const [character, second, expression] = input.split('/')
			if (expression) {
				const asset = resolve(input, ['character', 'expression'])
				if (asset && !onStage(character)) return enter(asset)
				if (asset) changeCostume(asset)
			} else {
				const matches = [...cast].filter(
					([, sprite]) => sprite.character === character,
				)
				if (!matches.length) {
					const worn = stage.last?.get(character)?.costume
					if (!worn) return absent(character)
					const asset = resolve(`${character}/${worn}/${second}`, [
						'character',
						'expression',
					])
					return asset ? enter(asset) : { ...line, args, assets }
				}
				for (const [key, sprite] of matches) {
					const asset = resolve(
						`${character}/${sprite.costume}/${second}`,
						['character', 'expression'],
						key,
					)
					if (asset) sprite.assetId = asset.id
				}
			}
			break
		}
		case 'costume': {
			const asset = resolve(input, ['character'])
			if (asset && !onStage(asset.id.split('/')[0])) return enter(asset)
			if (asset) changeCostume(asset)
			break
		}
	}
	return { ...line, args, assets }
}

function compileScene(
	scene: Scene,
	stage: Stage,
	find: ReturnType<typeof lookup>,
	speakers: Set<string> | undefined,
	report: Report,
	/** 每一句出现时台上的情形。 */
	onLine?: (line: ScriptLine, stage: Stage) => void,
): CompiledScene {
	const beats: Beat[] = []
	let actions: CompiledAction[] = []
	let seenBg = false
	// 上一场的 CG 还盖着，本场也没写怎么收：开始摆背景或立绘时随之退出。
	let carried =
		stage.cg && !scene.lines.some((l) => l.type === 'action' && l.name === 'cg')
	for (const line of scene.lines) {
		if (line.type === 'action') {
			if (isAudioAction(line)) continue
			const prevLocation = stage.location
			const compiled = compileAction(line, stage, find, report)
			actions.push(compiled)
			if (carried && (line.name === 'bg' || line.name === 'show')) {
				carried = stage.cg = false
				actions.push({
					type: 'action',
					line: line.line,
					col: line.col,
					name: 'cg',
					args: { asset: 'none', transition: 'none', duration: 0 },
					assets: [],
				})
			}
			// 换地点清场：本场首个合法 `@bg` 指向与上一场不同的 location 时，
			// 当前舞台上的立绘随背景一起退场（见 work-format「槽位规则」）。
			if (line.name === 'bg' && !seenBg && compiled.assets.length > 0) {
				seenBg = true
				if (
					prevLocation !== undefined &&
					stage.location !== prevLocation &&
					stage.cast.size > 0
				) {
					const characters = [
						...new Set(
							[...stage.cast.values()].map((sprite) => sprite.character),
						),
					]
					stage.cast.clear()
					for (const character of characters) {
						actions.push({
							type: 'action',
							line: compiled.line,
							col: compiled.col,
							name: 'hide',
							args: { target: character, transition: 'none', duration: 0 },
							assets: [],
						})
					}
				}
			}
			continue
		}
		onLine?.(line, stage)
		if (!speakers) continue
		if (line.type === 'text' && line.speaker && !speakers.has(line.speaker)) {
			report(
				'E_SPEAKER',
				line,
				`设定集没有角色：${line.speaker}`,
				'说话人使用设定集角色 ID；显示别名写在 as 后。',
			)
		}
		const advance: Advance =
			line.type === 'wait'
				? line.seconds === undefined
					? { kind: 'click' }
					: { kind: 'delay', seconds: line.seconds }
				: { kind: line.click ? 'click' : 'auto' }
		beats.push({ actions, line, advance })
		actions = []
	}
	if (actions.length) beats.push({ actions, advance: { kind: 'auto' } })
	return { scene, beats }
}

/** 演完这几场后还站在台上的人。 */
export function castAfter(scenes: readonly Scene[], assets: readonly Asset[]) {
	const stage: Stage = { cast: new Map() }
	const find = lookup(assets)
	for (const scene of scenes)
		compileScene(scene, stage, find, undefined, () => {})
	return new Set([...stage.cast.values()].map((s) => s.character))
}

/** 每一句台词出现时，说话的人在不在台上。 */
export function speakersOnStage(
	scenes: readonly Scene[],
	assets: readonly Asset[],
) {
	const stage: Stage = { cast: new Map() }
	const find = lookup(assets)
	const present = new Map<ScriptLine, boolean>()
	for (const scene of scenes)
		compileScene(
			scene,
			stage,
			find,
			undefined,
			() => {},
			(line, { cast }) => {
				if (line.type === 'text' && line.speaker)
					present.set(
						line,
						[...cast.values()].some((s) => s.character === line.speaker),
					)
			},
		)
	return present
}

// Validate only the stage track, with the same cross-scene cast and background
// rules as playback. An unrelated issue in an unfinished scene must not block an edit.
export function prepareStageEdit(
	scenes: readonly Scene[],
	index: number,
	next: Scene,
	assets: readonly Asset[],
): Scene {
	const find = lookup(assets)
	const relocations = new Map<StageAction, Slot[]>()
	const issues = new Map<Point, string>()
	const stage: Stage = { cast: new Map() }
	for (const [i, old] of scenes.entries()) {
		const scene = i === index ? next : old
		stage.relocations = i === index ? relocations : undefined
		compileScene(scene, stage, find, undefined, (code, at, message, hint) => {
			const action = at as StageAction
			if (code.startsWith('W_') && action.name !== 'shadow') return
			issues.set(
				at,
				`「${scene.title}」无法执行「${formatLine(action)}」：${message}。${hint}`,
			)
		})
	}
	if (issues.size) {
		const original: Stage = { cast: new Map() }
		for (const scene of scenes)
			compileScene(scene, original, find, undefined, (_, at) => {
				issues.delete(at)
			})
		for (const issue of issues.values()) throw new Error(issue)
	}
	if (!relocations.size) return next
	const lines: ScriptLine[] = []
	for (const line of next.lines) {
		if (line.type === 'action') {
			for (const slot of relocations.get(line) ?? [])
				lines.push({
					type: 'action',
					name: 'hide',
					args: { target: slot },
					line: 0,
					col: 0,
				})
		}
		lines.push(line)
	}
	return { ...next, lines }
}

export function compileScript(input: string, options: CompileOptions) {
	const parsed = parseScript(input, options)
	const diagnostics = [...parsed.diagnostics]
	const report: Report = (code, at, message, hint) =>
		diagnostics.push({
			code: options.playback && code === 'E_ASSET' ? 'W_ASSET' : code,
			line: at.line,
			col: at.col,
			message,
			hint,
		})
	const errors = () => diagnostics.some(({ code }) => code.startsWith('E_'))
	if (errors()) return { ok: false as const, diagnostics }
	validateSource(parsed.scenes, options.paragraphIds, report)
	const find = lookup(options.assets)
	const stage: Stage = { cast: new Map() }
	const speakers = new Set(options.speakers)
	const semantic = parsed.scenes.map((scene) =>
		compileScene(scene, stage, find, speakers, report),
	)
	if (errors()) return { ok: false as const, diagnostics }
	const assigned = assignScriptIds(parsed.scenes, options)
	diagnostics.push(...assigned.diagnostics)
	if (errors()) return { ok: false as const, diagnostics }
	const scenes = semantic.map(({ beats }, index) => {
		const scene = assigned.scenes[index]
		const audio = sceneAudio(scene)
		const text = scene.lines.filter((line) => line.type !== 'action')
		return {
			scene,
			...(audio?.sound || audio?.music ? { audio } : {}),
			beats: beats.map((beat, j) => ({
				...beat,
				...(beat.line ? { line: text[j] } : {}),
				...(options.playback
					? {
							actions: beat.actions.filter(
								({ args, assets }) =>
									assets.length || !args.asset || args.asset === 'none',
							),
						}
					: {}),
			})),
		}
	})
	return { ok: true as const, scenes, diagnostics }
}
