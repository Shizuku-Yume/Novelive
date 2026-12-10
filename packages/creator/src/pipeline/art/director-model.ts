import {
	arr,
	map,
	num,
	obj,
	oneOf,
	opt,
	str,
	union,
} from '@earendil-works/pi-schema'
import { type AssetRegistry, assetId } from '@novelive/format/model'
import {
	parseScript,
	type Scene,
	type ScriptLine,
	type StageAction,
} from '@novelive/format/script'
import { actionSpec } from '../../../../format/src/script/grammar'
import type { InputLike } from '../../agent/index.js'
import type { ArtBible, ManifestItem } from './plan'

export type CgReferences = { costumes: readonly string[]; location?: string }
export type ScriptOptions = NonNullable<Parameters<typeof parseScript>[1]>
export type ImageBudget = {
	limit: number
	previousBases: ReadonlyMap<string, string>
	reusedImages: ReadonlySet<string>
	paragraphIds: readonly string[]
	speakers: Iterable<string>
}

const directiveOps = ['bg', 'show', 'hide', 'face', 'costume', 'cg'] as const
export type DirectiveOp = (typeof directiveOps)[number]

export type StagingDirective = {
	afterLineId: string
	op: DirectiveOp
	args: Record<string, number | string>
}
export type StagingOutput = {
	directives: StagingDirective[]
	newAssets: {
		id: string
		kind: ManifestItem['kind']
		base?: string
		description: string
		reason: string
	}[]
	merges: Record<string, string>
}

export const stagingOutputSchema = obj({
	directives: arr(
		obj({
			afterLineId: str(),
			op: oneOf(directiveOps),
			args: map(union([num(), str()])),
		}),
	),
	newAssets: arr(
		obj({
			id: assetId,
			kind: oneOf(['character', 'location', 'cg', 'expression', 'variant']),
			base: opt(assetId),
			description: str({ minLength: 1 }),
			reason: str({ minLength: 1 }),
		}),
	),
	merges: map(assetId),
})

export const normalize = (value: string) =>
	value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
export const prefixOf = (id: string) => id.slice(0, id.lastIndexOf('/'))

export function sceneReferences(
	script: string,
	registry: AssetRegistry,
	options: ScriptOptions,
) {
	const references = new Map<string, CgReferences>()
	const cast = new Map<string, string>()
	let location: string | undefined
	let locationKey: string | undefined
	const baseFor = (id: string, kind: 'character' | 'location') => {
		const prefix = id.split('/').slice(0, -1).join('/')
		return registry.entries.find(
			(entry) => entry.type === kind && entry.id.startsWith(`${prefix}/`),
		)?.id
	}
	for (const scene of parseScript(script, options).scenes) {
		let seenBg = false
		for (const line of scene.lines) {
			if (line.type !== 'action') continue
			const asset = String(line.args.asset)
			switch (line.name) {
				case 'bg': {
					const base = baseFor(asset, 'location')
					const nextKey = (base ?? asset).split('/')[0]
					if (!seenBg) {
						seenBg = true
						if (locationKey !== undefined && nextKey !== locationKey)
							cast.clear()
					}
					locationKey = nextKey
					location = base
					break
				}
				case 'show': {
					const base = baseFor(asset, 'character')
					if (base) cast.set(String(line.args.slot), base)
					break
				}
				case 'hide': {
					const target = String(line.args.target)
					if (!cast.delete(target))
						for (const [slot, id] of cast)
							if (id.startsWith(`${target}/`)) cast.delete(slot)
					break
				}
				case 'costume':
				case 'face': {
					if (line.name === 'face' && asset.split('/').length !== 3) break
					const base = baseFor(
						line.name === 'costume' ? `${asset}/neutral` : asset,
						'character',
					)
					if (base)
						for (const [slot, id] of cast)
							if (id.split('/')[0] === asset.split('/')[0]) cast.set(slot, base)
					break
				}
				case 'cg':
					if (asset !== 'none')
						references.set(asset, {
							costumes: [
								...new Set([
									...(references.get(asset)?.costumes ?? []),
									...cast.values(),
								]),
							],
							location: references.get(asset)?.location ?? location,
						})
					break
			}
		}
	}
	return references
}

/**
 * Insert staging actions into one parsed scene, anchored by line id. An empty
 * `afterLineId` anchors before the first line of the scene; otherwise the
 * anchor must be a text/wait line id present in the scene. Directives keep
 * submission order within each anchor. Throws on unknown anchors or missing
 * required arguments — the agent run never hits this because its verify
 * hook rejects invalid directives as per-item feedback before they are
 * applied.
 */
export function applyDirectives(
	scene: Scene,
	directives: readonly StagingDirective[],
): Scene {
	const anchored = new Map<string, number>()
	scene.lines.forEach((line, index) => {
		if (line.type !== 'action' && line.id) anchored.set(line.id, index)
	})
	const inserts = new Map<number, StageAction[]>()
	for (const directive of directives) {
		const at =
			directive.afterLineId === '' ? -1 : anchored.get(directive.afterLineId)
		if (at === undefined)
			throw new Error(
				`Directive anchored at unknown line id: ${directive.afterLineId}`,
			)
		const action: StageAction = {
			type: 'action',
			line: 0,
			col: 0,
			name: directive.op,
			args: { ...directive.args },
		}
		const list = inserts.get(at) ?? []
		list.push(action)
		inserts.set(at, list)
	}
	const lines: ScriptLine[] = [...(inserts.get(-1) ?? [])]
	scene.lines.forEach((line, index) => {
		lines.push(line)
		if (line.type !== 'action' && line.id)
			lines.push(...(inserts.get(index) ?? []))
	})
	return { ...scene, lines }
}

export function validateActionArgs(
	op: DirectiveOp,
	args: Record<string, number | string>,
): string | undefined {
	const spec = actionSpec(op)
	const parameters = [...spec.required, ...(spec.optional ?? [])]
	const known = new Set(parameters.map(({ name }) => name))
	for (const key of Object.keys(args))
		if (!known.has(key))
			return `@${op} has no argument named ${JSON.stringify(key)}`
	for (const parameter of spec.required)
		if (args[parameter.name] === undefined)
			return `@${op} requires argument ${parameter.name}`
	for (const parameter of parameters) {
		const value = args[parameter.name]
		if (value === undefined) continue
		if (parameter.read(String(value)) === undefined)
			return `@${op} invalid ${parameter.name}: ${JSON.stringify(String(value))}`
	}
	return undefined
}

/**
 * The canonical asset ids a directive references, with `face`/`costume` short
 * forms expanded to the shapes the registry can resolve. Returns the raw asset
 * plus, for short forms, the expanded full id that must exist.
 */
export function directiveAssetRefs(directive: StagingDirective): string[] {
	const asset = directive.args.asset
	if (typeof asset !== 'string' || asset === 'none') return []
	const parts = asset.split('/')
	switch (directive.op) {
		case 'bg':
		case 'show':
		case 'cg':
			return [asset]
		case 'costume':
			// `ada/uniform` resolves through the costume base `ada/uniform/neutral`.
			return parts.length === 2 ? [asset, `${asset}/neutral`] : [asset]
		case 'face':
			// `ada/angry` faces every costume of ada; some `ada/*/angry` must exist.
			return [asset]
		default:
			return []
	}
}

export type SceneInput = {
	language: string
	sceneIndex: number
	sceneCount: number
	sceneTitle: string
	scene: string
	previousScene?: string
	nextScene?: string
	bible: InputLike
	registry: InputLike
	imageLimit?: number
	nonExplicit?: boolean
}

export type NewAssetItem = StagingOutput['newAssets'][number]

export type SceneShared = {
	registry: AssetRegistry
	descriptions: ReadonlyMap<string, string>
	chapterUsage: ReadonlyMap<string, number>
	declared: ReadonlyMap<string, { kind: string; description: string }>
	bible: ArtBible
	imageBudget?: ImageBudget
	mergesSoFar: () => Record<string, string>
}

export function stageStateAt(scene: Scene, lineId: string) {
	const lines = scene.lines
	const targetIndex =
		lineId === ''
			? -1
			: lines.findIndex((line) => line.type !== 'action' && line.id === lineId)
	if (targetIndex === -1 && lineId !== '') return undefined
	let background: string | undefined
	const cast = new Map<string, string>()
	for (const line of lines.slice(0, targetIndex + 1)) {
		if (line.type !== 'action') continue
		const asset = String(line.args.asset ?? '')
		switch (line.name) {
			case 'bg':
				background = asset
				break
			case 'show':
				cast.set(String(line.args.slot), asset)
				break
			case 'hide': {
				const target = String(line.args.target)
				if (!cast.delete(target))
					for (const [slot, id] of cast)
						if (id === target || id.split('/')[0] === target) cast.delete(slot)
				break
			}
			case 'face':
			case 'costume': {
				const character = asset.split('/')[0]
				for (const [slot, id] of cast)
					if (id.split('/')[0] === character) {
						const parts = id.split('/')
						cast.set(
							slot,
							line.name === 'costume'
								? `${asset}/neutral`
								: asset.split('/').length === 3
									? asset
									: `${parts[0]}/${parts[1]}/${asset.split('/').at(-1)}`,
						)
					}
				break
			}
		}
	}
	return {
		...(background !== undefined ? { background } : {}),
		cast: Object.fromEntries(cast),
	}
}
