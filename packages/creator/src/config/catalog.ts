import {
	catalogModel,
	type ResolvedCrewTextModel,
	supportedLevels,
} from '../infra/config'

export const defaultContextWindow = 262_144
export const defaultMaxOutputTokens = 65_536

export function textCapabilities(config: ResolvedCrewTextModel) {
	const entry = catalogModel(config)
	const contextWindow =
		config.contextWindow ?? entry?.contextWindow ?? defaultContextWindow
	const maxOutputTokens = Math.min(
		contextWindow,
		config.maxOutputTokens ?? entry?.maxTokens ?? defaultMaxOutputTokens,
		entry?.maxTokens ?? contextWindow,
	)
	const thinkingLevels = supportedLevels(
		entry,
		config.format,
		config.thinkingLevels,
	)
	const level = config.thinkingLevel
	const thinkingLevel =
		level &&
		(level === 'off'
			? thinkingLevels.length > 0 && entry?.thinkingLevelMap?.off !== null
			: thinkingLevels.includes(level))
			? level
			: undefined
	return {
		entry,
		contextWindow,
		maxOutputTokens,
		thinkingLevels,
		thinkingLevel,
	}
}

export function catalogCapabilities(
	config: Pick<ResolvedCrewTextModel, 'model' | 'format' | 'compat'>,
): { contextWindow: number | null; vision: true | null } | null {
	const entry = catalogModel(config)
	if (!entry) return null
	return {
		contextWindow:
			entry.contextWindow !== undefined && entry.contextWindow > 0
				? entry.contextWindow
				: null,
		vision:
			Array.isArray(entry.input) && entry.input.includes('image') ? true : null,
	}
}
