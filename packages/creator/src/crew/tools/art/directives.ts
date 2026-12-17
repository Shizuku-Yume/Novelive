import type { Character } from '@novelive/format/model'
import {
	actionSpec,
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
	const declaredIds = new Set(input.newAssets.map((item) => item.id))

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
		if (appliedMerges[item.id]) {
			continue
		}
		const wanted = normalizeDescription(item.description)
		const match = pool.find((candidate) => {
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

		keptNewAssets.push(item)
		pool.push({
			id: item.id,
			kind: item.kind,
			description: item.description,
		})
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
	if (kind === 'main-visual') {
		if (id !== 'main_visual' && id !== 'main-visual' && id !== 'style') {
			return `资产编号「${id}」格式无效：主视觉必须使用 "main_visual"（请勿使用作品编号或自定义名称）。`
		}
		return null
	}
	if (kind === 'character') {
		if (!TWO_SEGMENT_ID_RE.test(id) && !THREE_SEGMENT_ID_RE.test(id)) {
			return `资产编号「${id}」格式无效：角色立绘基准必须为「角色/造型/表情」或「角色/造型」小写标识（如 jiang_xiaoman/default/neutral）。`
		}
		return null
	}
	return validatePlannedAssetId(id, kind)
}
export function applyDirectivesToScene(
	scene: Scene,
	directives: readonly DirectiveInputItem[],
	replaceScene: boolean,
): Scene {
	const anchored = new Map<string, number>()
	scene.lines.forEach((line, index) => {
		if (line.type !== 'action' && line.id) {
			anchored.set(line.id.toLowerCase(), index)
		}
	})
	const inserts = new Map<number, StageAction[]>()
	for (const directive of directives) {
		const normalizedAfter = directive.afterLineId
			.trim()
			.replace(/^#/, '')
			.toLowerCase()
		const at = normalizedAfter === '' ? -1 : anchored.get(normalizedAfter)
		if (at === undefined) {
			const available = Array.from(anchored.keys())
			const sample = available
				.slice(0, 8)
				.map((id) => `#${id}`)
				.join('、')
			const hint =
				available.length > 0
					? `可用行锚点：""（场首）或 ${sample}${available.length > 8 ? ` 等共 ${available.length} 个 4 位十六进制编号` : ''}（请填行尾 4 位编号，不要填台词正文）。`
					: '当前场景暂无行锚点，仅可使用 ""（场首）。'
			throw new Error(
				`锚点行号「${directive.afterLineId}」不存在于当前场景中。${hint}`,
			)
		}
		const args: Record<string, string | number> =
			directive.op === 'hide'
				? { target: directive.target ?? directive.asset ?? '' }
				: directive.op === 'show'
					? {
							asset: directive.asset ?? '',
							slot: directive.slot ?? 'center',
						}
					: { asset: directive.asset ?? '' }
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
		list.push(action)
		inserts.set(at, list)
	}
	const lines: ScriptLine[] = []
	let anchor = -1
	function flush() {
		const actions = inserts.get(anchor)
		if (actions) lines.push(...actions)
	}
	// 追加跟在同一锚点原有动作之后；替换则先让角色就位，再执行保留的移动等动作。
	if (replaceScene) flush()
	scene.lines.forEach((line, index) => {
		if (line.type !== 'action') {
			if (!replaceScene) flush()
			anchor = index
		}
		lines.push(line)
		if (line.type !== 'action' && replaceScene) flush()
	})
	if (!replaceScene) flush()
	return { ...scene, lines }
}
