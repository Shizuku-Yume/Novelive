import type { Character } from '@novelive/format/model'
import {
	actionSpec,
	formatLine,
	isAudioAction,
	type Scene,
	type ScriptLine,
	type StageAction,
} from '@novelive/format/script'
import { assetCardLabel } from '../../../domain/assets'
import { ASSET_KIND_LABELS } from './labels'
import type {
	ArtPromptInput,
	DirectiveInputItem,
	ExistingAssetCandidate,
	PlannedAssetInputItem,
} from './types'

const THREE_SEGMENT_ID_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*){2}$/
const TWO_SEGMENT_ID_RE = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/
const CG_ID_RE = /^cg-[a-z0-9][a-z0-9_-]*$/
const normalizeDescription = (value: string): string =>
	value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')

export const assetPrefixOf = (id: string): string =>
	id.slice(0, id.lastIndexOf('/'))

function assetFamilyOf(id: string, kind: string): string {
	if (kind === 'expression') {
		return assetPrefixOf(id)
	}
	if (kind === 'character' || kind === 'location' || kind === 'variant') {
		return id.split('/')[0] ?? id
	}
	return id
}

function assetGroupOf(kind: string): string {
	if (kind === 'character' || kind === 'expression') {
		return 'character'
	}
	if (kind === 'location' || kind === 'variant') {
		return 'location'
	}
	return kind
}

export function mergeSynonymousExpressions(input: {
	directives: readonly DirectiveInputItem[]
	newAssets: readonly PlannedAssetInputItem[]
	explicitMerges?: Readonly<Record<string, string>>
	existingAssets: readonly ExistingAssetCandidate[]
	bibleCharacters?: readonly Character[]
}): {
	directives: DirectiveInputItem[]
	newAssets: PlannedAssetInputItem[]
	appliedMerges: Record<string, string>
	errors: string[]
} {
	const appliedMerges: Record<string, string> = {}
	const errors: string[] = []
	const existingIds = new Set(input.existingAssets.map((item) => item.id))
	const declaredIds = new Set<string>()
	const poses = new Set<string>()
	const local = new Set<string>()
	for (const asset of input.existingAssets) {
		if (asset.pose) poses.add(asset.id)
		if (asset.continuity) local.add(asset.id)
	}
	for (const asset of input.newAssets) {
		if (
			(existingIds.has(asset.id) || declaredIds.has(asset.id)) &&
			poses.has(asset.id) !== !!asset.pose
		)
			errors.push(`「${asset.id}」已登记，姿势与普通表情不能共用一个编号。`)
		if (asset.pose) poses.add(asset.id)
		if (asset.continuity) local.add(asset.id)
		declaredIds.add(asset.id)
	}

	const isBibleExpression = (id: string): boolean => {
		const parts = id.split('/')
		if (parts.length !== 3 || !input.bibleCharacters) {
			return false
		}
		return input.bibleCharacters.some(
			(character) =>
				character.id === parts[0] &&
				(character.expressions ?? []).some((expr) => expr.id === parts[2]),
		)
	}

	for (const [from, to] of Object.entries(input.explicitMerges ?? {})) {
		if (local.has(from) || local.has(to)) {
			errors.push(
				'有现场状态的图不参与同义合并，请直接使用符合此刻状态的素材。',
			)
			continue
		}
		if (poses.has(from) || poses.has(to)) {
			errors.push('姿势不参与同义表情合并，请直接使用要演的姿势编号。')
			continue
		}
		if (from.split('/').length === 3) {
			if (
				to.split('/').length !== 3 ||
				assetPrefixOf(to) !== assetPrefixOf(from)
			) {
				errors.push(
					`同义表情合并「${assetCardLabel(from)} → ${assetCardLabel(to)}」无效：目标必须属于同一角色与服装。`,
				)
				continue
			}
		}
		if (
			!existingIds.has(to) &&
			!declaredIds.has(to) &&
			!isBibleExpression(to)
		) {
			errors.push(
				`同义表情合并「${assetCardLabel(from)} → ${assetCardLabel(to)}」无效：目标资产尚未登记或未在本次声明。`,
			)
			continue
		}
		appliedMerges[from] = to
	}

	const pool: ExistingAssetCandidate[] = [...input.existingAssets]
	const keptNewAssets: PlannedAssetInputItem[] = []

	for (const item of input.newAssets) {
		if (
			appliedMerges[item.id] ||
			(existingIds.has(item.id) && local.has(item.id))
		) {
			continue
		}
		const wanted = normalizeDescription(item.description)
		const match = pool.find((candidate) => {
			if (!!candidate.pose !== !!item.pose) return false
			if (item.pose && candidate.base !== item.base) return false
			if (item.localEdit || candidate.localEdit) return false
			if (item.continuity || candidate.continuity) return false
			if (candidate.id === item.id) {
				return false
			}
			if (item.kind === 'character' && candidate.kind !== 'character') {
				return false
			}
			if (item.kind === 'location' && candidate.kind !== 'location') {
				return false
			}
			if (assetGroupOf(candidate.kind) !== assetGroupOf(item.kind)) {
				return false
			}
			if (
				assetFamilyOf(candidate.id, item.kind) !==
				assetFamilyOf(item.id, item.kind)
			) {
				return false
			}
			return (
				candidate.description !== undefined &&
				normalizeDescription(candidate.description) === wanted
			)
		})

		if (match) {
			appliedMerges[item.id] = match.id
			continue
		}

		if (existingIds.has(item.id)) {
			continue
		}

		const planned = item.pose ? { ...item } : item
		keptNewAssets.push(planned)
		pool.push({ ...planned, localEdit: !!planned.localEdit })
	}

	const resolveMergeTarget = (id: string): string => {
		let current = id
		const visited = new Set<string>()
		while (appliedMerges[current] && !visited.has(current)) {
			visited.add(current)
			current = appliedMerges[current]
		}
		return current
	}

	const rewrittenDirectives = input.directives.map((directive) => {
		if (!directive.asset) {
			return directive
		}
		const merged = resolveMergeTarget(directive.asset)
		return merged === directive.asset
			? directive
			: { ...directive, asset: merged }
	})

	for (const item of keptNewAssets) {
		if (!item.pose) {
			if (item.kind === 'expression' && item.base && poses.has(item.base))
				errors.push('普通表情不能以动作姿势为底图，请选择原站姿。')
			continue
		}
		const [person, , face] = item.id.split('/')
		const family = assetPrefixOf(item.id)
		const base = resolveMergeTarget(item.base ?? `${family}/neutral`)
		const source = pool.find((asset) => asset.id === base)
		if (
			item.kind !== 'expression' ||
			face === 'neutral' ||
			!input.bibleCharacters?.some((c) => c.id === person && c.major)
		)
			errors.push('只有主要角色能新增姿势，请用 expression 并保留原站姿。')
		else if (
			!pool.some(
				(asset) =>
					asset.kind === 'character' &&
					!asset.unavailable &&
					(asset.id === family || asset.id === `${family}/neutral`) &&
					// 另一章的待绘站姿只有作为本次底图或直接上场才会进入绘制队列。
					(!asset.pendingElsewhere ||
						asset.id === base ||
						rewrittenDirectives.some((d) => d.asset === asset.id)),
			)
		)
			errors.push(`请先为「${family}」准备可用的常态立绘，再登记动作。`)
		else if (
			!source ||
			source.unavailable ||
			source.pose ||
			(source.kind !== 'character' && source.kind !== 'expression') ||
			(base !== family && assetPrefixOf(base) !== family)
		)
			errors.push(`「${item.id}」须以同一造型已登记的站姿或表情为底图。`)
		else if (
			pool.filter((a) => a.pose && a.id.startsWith(`${person}/`)).length > 2
		)
			errors.push('每位主要角色除原站姿外最多再有两种姿势，请复用已有素材。')
		else if (
			!rewrittenDirectives.some(
				(d) => d.asset === item.id && (d.op === 'face' || d.op === 'show'),
			)
		)
			errors.push(`请在本场实际使用「${item.id}」，不需要的姿势不登记。`)
		else item.base = base
	}

	return {
		directives: rewrittenDirectives,
		newAssets: keptNewAssets,
		appliedMerges,
		errors,
	}
}
export function validatePlannedAssetId(
	id: string,
	kind: PlannedAssetInputItem['kind'],
): string | null {
	if (kind === 'character' || kind === 'expression') {
		if (!THREE_SEGMENT_ID_RE.test(id)) {
			return `资产编号「${id}」格式无效：${ASSET_KIND_LABELS[kind]}必须为「角色/服装/表情」三段式小写标识。`
		}
		return null
	}
	if (kind === 'location' || kind === 'variant') {
		if (!TWO_SEGMENT_ID_RE.test(id)) {
			return `资产编号「${id}」格式无效：${ASSET_KIND_LABELS[kind]}必须为「地点/变体」两段式小写标识。`
		}
		return null
	}
	if (!CG_ID_RE.test(id)) {
		return `资产编号「${id}」格式无效：事件 CG 必须以「cg-」开头且仅包含小写字母、数字、下划线或连字符。`
	}
	return null
}
export function validatePaintAssetId(
	id: string,
	kind: ArtPromptInput['kind'],
): string | null {
	if (kind === 'main-visual') return null
	if (kind === 'character') {
		if (!TWO_SEGMENT_ID_RE.test(id) && !THREE_SEGMENT_ID_RE.test(id)) {
			return `资产编号「${id}」格式无效：角色立绘基准必须为「角色/造型/表情」或「角色/造型」小写标识（如 jiang_xiaoman/default/neutral）。`
		}
		return null
	}
	return validatePlannedAssetId(id, kind)
}
// 重排只清导演调度；保留原有运镜、移动和停顿，不能假定它们来自自动编排。
const REPLACEABLE: Record<string, true> = {
	bg: true,
	show: true,
	hide: true,
	face: true,
	costume: true,
	cg: true,
	shadow: true,
}

export function applyDirectivesToScene(
	scene: Scene,
	directives: readonly DirectiveInputItem[],
	replaceScene: boolean,
) {
	const anchored = new Map<string, number>()
	let start = scene.lines.length
	// @filter none 也可能是手写模糊或泛黄的结束，只有紧跟亮度的复位才随亮度替换。
	let lighting: Set<StageAction> | undefined
	let brightness = false
	scene.lines.forEach((line, index) => {
		if (line.type === 'action') {
			if (replaceScene && line.name === 'filter') {
				const { effect } = line.args
				if (effect === 'brightness' || (brightness && effect === 'none')) {
					lighting ??= new Set()
					lighting.add(line)
				}
				brightness = effect === 'brightness'
			}
			return
		}
		if (start === scene.lines.length) start = index
		if (line.id) anchored.set(line.id.toLowerCase(), index)
	})
	const inserts = new Map<number, StageAction[]>()
	// 指令按先后顺序列出。行号对不上时跟在前一条后面，不为一个行号丢掉整场演出。
	let previous = start
	let misplaced = 0
	for (const directive of directives) {
		const lineId = directive.atLineId.trim().replace(/^#/, '').toLowerCase()
		const found = lineId === '' ? start : anchored.get(lineId)
		if (
			(directive.op === 'shadow' || directive.op === 'filter') &&
			found === undefined
		)
			throw new Error(`光线指令的句子 #${lineId} 不在本场，不能推测揭示时机。`)
		if (found === undefined) misplaced += 1
		const at = found ?? previous
		previous = at
		let args: StageAction['args']
		if (directive.op === 'filter') {
			args =
				directive.value === 1
					? { effect: 'none' }
					: { effect: 'brightness', value: directive.value ?? 1 }
		} else if (directive.op === 'shadow') {
			const { target, mode } = directive
			if (!target || !mode || !actionSpec('shadow').required[0].read(target))
				throw new Error('遮光目标必须是单个角色编号。')
			args = { target, mode }
		} else if (directive.op === 'hide') {
			args = { target: directive.target ?? directive.asset ?? '' }
		} else if (directive.op === 'show') {
			args = { asset: directive.asset ?? '', slot: directive.slot ?? 'center' }
		} else args = { asset: directive.asset ?? '' }
		if (
			directive.op === 'hide' &&
			actionSpec('hide').required[0].read(String(args.target)) === undefined
		)
			throw new Error('退场目标必须是站位或单个角色编号，不能包含空格。')
		const action: StageAction = {
			type: 'action',
			line: 0,
			col: 0,
			name: directive.op,
			args,
		}
		const list = inserts.get(at) ?? []
		// 同一句既放 CG 又收起，画面会一闪而过：留着，换场或下一条 @cg 时再收。
		if (
			action.name === 'cg' &&
			args.asset === 'none' &&
			list.some((a) => a.name === 'cg')
		)
			continue
		list.push(action)
		inserts.set(at, list)
	}
	// 同一句的停顿可能是上次调度之后才加的。先在原稿中认出整组调度，
	// 命中就原位保留；不能把新调度一律移到手写停顿之前。
	const retained = new Set<StageAction>()
	function matches(at: number, actions: StageAction[]) {
		let next = actions.length - 1
		for (let i = at - 1; i >= 0; i--) {
			const line = scene.lines[i]
			if (line.type === 'wait' && line.seconds !== undefined) continue
			if (isAudioAction(line)) continue
			if (line.type !== 'action' || retained.has(line)) break
			if (
				replaceScene
					? !REPLACEABLE[line.name] && !lighting?.has(line)
					: line.name === 'zoom' || line.name === 'shake'
			)
				continue
			const action = actions[next]
			if (line.name !== action.name || formatLine(line) !== formatLine(action))
				break
			if (--next < 0) {
				if (replaceScene)
					for (let j = i; j < at; j++) {
						const old = scene.lines[j]
						if (old.type === 'action') retained.add(old)
					}
				return true
			}
		}
		return false
	}
	// 交付时开场和首句共用锚点。若后来插入了定时停顿，先匹配整个原组，
	// 否则单独找背景会被首句的登场挡住，重排时甚至会倒置背景和人物。
	const opening = inserts.get(start)
	if (opening && scene.lines[start]?.type === 'wait') {
		const firstText = scene.lines.findIndex((line) => line.type === 'text')
		const firstActions = inserts.get(firstText)
		if (firstActions && matches(firstText, [...opening, ...firstActions])) {
			inserts.delete(start)
			inserts.delete(firstText)
		}
	}
	for (const [at, actions] of inserts) {
		if (matches(at, actions)) inserts.delete(at)
	}
	if (!replaceScene && !inserts.size)
		return { scene, misplaced, applied: 0, cleared: 0 }
	const lines: ScriptLine[] = []
	let applied = 0
	let cleared = 0
	let first = 0
	for (let at = 0; at <= scene.lines.length; at++) {
		const line = scene.lines[at]
		if (line?.type === 'action') continue
		const actions = inserts.get(at)
		if (actions) applied += actions.length
		// 追加跟在原有动作之后；替换则先让角色就位，再执行保留的移动等动作。
		if (replaceScene && actions) lines.push(...actions)
		for (let i = first; i < at; i++) {
			const old = scene.lines[i]
			if (
				replaceScene &&
				old.type === 'action' &&
				(REPLACEABLE[old.name] || lighting?.has(old)) &&
				!retained.has(old)
			)
				cleared++
			else lines.push(old)
		}
		if (!replaceScene && actions) lines.push(...actions)
		if (line) lines.push(line)
		first = at + 1
	}
	return { scene: { ...scene, lines }, misplaced, applied, cleared }
}
