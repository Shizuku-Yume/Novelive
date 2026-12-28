import { arr, obj, type Static, str } from '@earendil-works/pi-schema'
import type { Scene } from '@novelive/format/script'

export const voiceSourcesSchema = arr(
	obj({
		lineId: str({ minLength: 1 }),
		source: str({ minLength: 1, maxLength: 24 }),
	}),
	{
		description:
			'多人插画中有人开口，优先切回已有近景、半身或用立绘压暗听者，保留必要的反应镜头。若仍难辨认，按本场对白句号逐句给名字条加声源：source 只写正文或已确认画面有依据的简短位置（如阵外、楼下），用作品语言，不重复人名、不泄露身份、不猜左右。没有依据改取景，不为此新画路人。画外发言仍须填 offscreen。replaceScene 时重交全部声源。',
	},
)

/** 只给原句加方位，不改变剧本身份、别名或正文；重排撤下未重交的旧方位。 */
export function applyVoiceSources(
	scene: Scene,
	requests: Static<typeof voiceSourcesSchema> = [],
	replaceScene = false,
	speakerNames: Readonly<Record<string, string>> = {},
): Scene {
	if (!requests.length && !replaceScene) return scene
	const sources = new Map<string, string>()
	for (const { lineId, source } of requests) {
		if (sources.has(lineId)) throw new Error(`#${lineId} 只能填一个声源。`)
		if (!source.trim() || source.length > 24 || /[:\r\n〔〕]/.test(source))
			throw new Error(`#${lineId} 的声源只写简短方位，不加冒号、换行或括号。`)
		sources.set(lineId, source.trim())
	}
	let lines: Scene['lines'] | undefined
	for (const [i, line] of scene.lines.entries()) {
		if (
			line.type !== 'text' ||
			line.kind !== 'dialogue' ||
			!line.speaker ||
			!line.id
		)
			continue
		const source = sources.get(line.id)
		if (!source && !(replaceScene && line.voiceSource)) continue
		sources.delete(line.id)
		const { voiceSource: previous, ...original } = line
		const canonical = speakerNames[line.speaker]
		const name = line.alias ?? canonical ?? previous?.fallback
		if (
			source &&
			(!name || /[:\r\n]/.test(name) || source === name || source === canonical)
		)
			throw new Error(`#${line.id} 请保留原显示名，声源另写有依据的方位。`)
		if (source === previous?.source) continue
		lines ??= scene.lines.slice()
		lines[i] = source
			? {
					...original,
					voiceSource: { source, ...(!line.alias && { fallback: name }) },
				}
			: original
	}
	if (sources.size)
		throw new Error(
			`#${sources.keys().next().value} 不是本场对白，无法标注声源。`,
		)
	return lines ? { ...scene, lines } : scene
}
