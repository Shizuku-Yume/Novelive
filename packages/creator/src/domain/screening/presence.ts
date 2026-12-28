import {
	type StageState,
	stageCover,
	stageView,
} from '@novelive/format/playback'
import type { TextLine } from '@novelive/format/script'
import type { DomainProject } from '../project'
import type { ScreeningDraft } from './gaze'

type Depicted = {
	(assetId: string): readonly string[] | undefined
	/** 导演排的是待画素材；只有成片检查才按编辑器实际能加载的图片过滤。 */
	available?: (assetId: string) => boolean
	rendered?: (assetId: string) => boolean
}

export interface ScreeningImages {
	(id: string): readonly string[] | undefined
	rendered(id: string): boolean
	available(id: string): boolean
	drawn(id: string): boolean
	image(id: string): string | undefined
}

/** 以草稿里那一版图为准。旧登记表没带名单时，也不能用重画后的阵容替代。 */
export function screeningDepicted(
	project: DomainProject | undefined,
	input: ScreeningDraft,
): ScreeningImages {
	const entries = new Map(
		input.registry.entries.map((entry) => [entry.id, entry]),
	)
	const cache = new Map<string, readonly string[] | undefined>()
	function rendered(id: string) {
		const entry = entries.get(id)
		return (
			!!entry &&
			entry.status !== 'pending' &&
			!entry.path.startsWith('editor/unavailable/')
		)
	}
	// 编辑器路径按图片内容寻址。表情失败时可回退到同一角色的真实立绘，
	// 但不能把没有对应实图的占位素材或登记的预期阵容当成现场人物。
	let portraits: Set<string> | undefined
	function available(id: string) {
		const entry = entries.get(id)
		if (!entry || !rendered(id)) return false
		if (entry.status === 'drawn') return true
		if (entry.type !== 'expression' || entry.status !== 'placeholder')
			return false
		if (!portraits) {
			portraits = new Set()
			for (const base of entries.values()) {
				if (
					(base.type === 'character' || base.type === 'expression') &&
					base.status === 'drawn' &&
					rendered(base.id)
				)
					portraits.add(`${base.id.split('/')[0]}:${base.path}`)
			}
		}
		return portraits.has(`${id.split('/')[0]}:${entry.path}`)
	}
	function depicted(id: string) {
		const entry = entries.get(id)
		if (!entry || !available(id)) return
		if (entry.depicts) return entry.depicts.characters
		if (!project || entry.type !== 'cg') return
		if (!cache.has(id)) {
			const asset = project.store.getAsset(input.workId, id)
			const current = asset?.currentContent
			cache.set(
				id,
				current && entry.path.startsWith(`editor/${current.contentId}.`)
					? asset.depicts?.characters
					: undefined,
			)
		}
		return cache.get(id)
	}
	return Object.assign(depicted, {
		rendered,
		available,
		drawn: (id: string) => entries.get(id)?.status === 'drawn' && rendered(id),
		image: (id: string) => (available(id) ? entries.get(id)?.path : undefined),
	})
}

export function overlay(state: StageState, depicted: Depicted) {
	return stageCover(state, depicted.rendered)
}

/** 前景能直接使用角色图；插画只认明确登记的阵容，不从图名或底层立绘猜。 */
export function pictureCast(id: string, depicted: Depicted) {
	const parts = id.split('/')
	if (parts.length === 3) return [parts[0]]
	return [...new Set(depicted(id)?.map((actor) => actor.split('/')[0]))]
}

/** 遮脸保留了人物轮廓，不等于离场。 */
export function visibleCast(state: StageState, depicted: Depicted): string[] {
	const { cover, sprites } = stageView(state, depicted.rendered)
	if (cover)
		return depicted.available?.(cover) === false
			? []
			: pictureCast(cover, depicted)
	const cast: string[] = []
	for (const sprite of sprites)
		if (depicted.available?.(sprite.assetId) !== false)
			cast.push(sprite.assetId.split('/')[0])
	return cast
}

type Cue = { sceneId: string; lineId: string }
type Row = { evidence: Cue; line: TextLine; state: StageState }
type Presence = Cue & {
	index: number
	characterId: string
	entrant: boolean
	subject: string
	visibleNames: string[]
	kind: 'misattributed' | 'away' | 'solo' | 'unfocused'
}

/** 上游按改稿后的句子核过收据；这里按场、句、身份逐人核对。别名只管显示。 */
export function checkPresence(
	rows: readonly Row[],
	{
		speakerNames,
		depicted,
		changes = [],
		offscreen = [],
	}: {
		speakerNames: Readonly<Record<string, string>>
		depicted: Depicted
		changes?: readonly (Cue & { entrants?: readonly string[] })[]
		offscreen?: readonly (Cue & { characterId: string; reaction?: string })[]
	},
) {
	const arrivals = new Map<string, readonly string[]>()
	for (const { sceneId, lineId, entrants } of changes)
		if (entrants?.length) arrivals.set(`${sceneId}:${lineId}`, entrants)
	const voices = new Map<string, string | undefined>()
	for (const { sceneId, lineId, characterId, reaction } of offscreen)
		voices.set(`${sceneId}:${lineId}:${characterId}`, reaction?.trim())
	// 旁白先写登场时，沿用此人第一次开口时的称呼；之后才随名字条更新。
	const names = new Map<string, string>()
	const name = (id: string) => names.get(id) ?? speakerNames[id] ?? id
	for (const { line } of rows) {
		if (line.speaker && !names.has(line.speaker))
			names.set(line.speaker, line.alias ?? name(line.speaker))
	}
	const issues: Presence[] = []
	let previous: string[] = []
	for (const [
		index,
		{
			line,
			state,
			evidence: { sceneId, lineId },
		},
	] of rows.entries()) {
		const key = `${sceneId}:${lineId}`
		const entrants = arrivals.get(key)
		const speaker = line.speaker
		if (speaker)
			names.set(speaker, line.alias ?? speakerNames[speaker] ?? speaker)
		const cast = visibleCast(state, depicted)
		function report(characterId: string, kind: Presence['kind']) {
			if (kind !== 'unfocused' && voices.has(`${key}:${characterId}`)) return
			issues.push({
				index,
				sceneId,
				lineId,
				kind,
				characterId,
				entrant: entrants?.includes(characterId) ?? false,
				subject: name(characterId),
				visibleNames: cast.map(name),
			})
		}
		if (speaker) {
			const present = cast.includes(speaker)
			const voice = `${key}:${speaker}`
			if (!present && !voices.has(voice))
				report(speaker, cast.length ? 'misattributed' : 'away')
			// 独立立绘在播放时按身份压暗听者。整张插画不能单独照亮其中一人；
			// 名单里即使只有主角，画外喊话也不能借主角的脸证明声源。
			// 登记两个人不意味着远景，双人近景可以照常对话。
			else if (
				line.kind === 'dialogue' &&
				!line.voiceSource &&
				(present
					? cast.length > 2 && overlay(state, depicted)
					: !voices.get(voice) &&
						(cast.length > 1 || (cast.length && overlay(state, depicted))))
			)
				report(speaker, 'unfocused')
		}
		if (entrants) {
			for (const entrant of entrants)
				if (entrant !== speaker && !cast.includes(entrant))
					report(entrant, cast.length ? 'misattributed' : 'away')
		}
		// 只提示多人站位直接换人；同时登场、回到群像或插画切换都不要求拆拍。
		if (
			previous.length > 1 &&
			cast.length > 1 &&
			!overlay(state, depicted) &&
			!overlay(rows[index - 1].state, depicted) &&
			previous.some((id) => !cast.includes(id)) &&
			previous.some((id) => cast.includes(id))
		) {
			for (const id of cast) if (!previous.includes(id)) report(id, 'solo')
		}
		previous = cast
	}
	return issues
}
