import { obj, oneOf, opt, type Static, str } from '@earendil-works/pi-schema'
import { stageView } from '@novelive/format/playback'
import type { Scene } from '@novelive/format/script'
import { ScriptEditError } from '@novelive/format/script'
import type { AssetRegistryEntry } from '../../../domain/assets'
import {
	applyDirection,
	directionMedia,
	selectDirection,
	spriteAt,
} from '../../../domain/direction'
import { type AssetRecord, DomainProjectError } from '../../../domain/project'
import type { ReadChapterScriptsResult } from '../../../domain/script'
import type { ArtToolsContext } from './types'

export const performanceSchema = obj({
	op: oneOf(['pause', 'focus', 'impact'] as const),
	atLineId: str({ description: '本场正文句编号，不加 #。' }),
	target: opt(str({ description: '仅 focus 必填，已在场的角色编号。' })),
	untilLineId: opt(
		str({ description: '仅 focus 必填，本场恢复原取景的后一句编号。' }),
	),
	pace: opt(oneOf(['slow', 'normal', 'fast'] as const)),
})

type Performance = Static<typeof performanceSchema>
export type SceneSelection = Parameters<typeof applyDirection>[0]

export function selectScene(
	ctx: ArtToolsContext,
	chapter: ReadChapterScriptsResult,
	index: number,
	arranged: Scene,
	nvs: string,
	assets: Map<string, AssetRegistryEntry>,
) {
	const text = arranged.lines.filter((line) => line.type === 'text')
	const fromLineId = text[0]?.id,
		toLineId = text.at(-1)?.id
	if (!fromLineId || !toLineId) return
	const { paragraphIds, chapterId } = chapter.chapter
	const speakers = new Set<string>()
	const scenes = chapter.scenes.slice(0, index + 1).map((s, i) => {
		const scene = i === index ? arranged : s.parsed[0]
		for (const line of scene.lines)
			if (line.type === 'text' && line.speaker) speakers.add(line.speaker)
		return {
			sceneId: s.sceneId,
			nvs: i === index ? nvs : s.source,
			sourceIds: paragraphIds.slice(
				paragraphIds.indexOf(scene.source.from),
				paragraphIds.indexOf(scene.source.to) + 1,
			),
		}
	})
	return selectDirection(
		{
			workId: ctx.workId,
			chapterId,
			baseRevision: chapter.chapterRecord?.revision ?? 0,
			scenes,
			sceneId: scenes[index].sceneId,
			fromLineId,
			toLineId,
		},
		{
			assets: [...assets.values()],
			paragraphIds,
			speakers,
			customMarks: ctx.customMarks,
		},
	)
}

/** Only add native cues. The compiled stage (including automatic exits) is evidence, never the source to save. */
export async function performScene(
	ctx: ArtToolsContext,
	select: () => SceneSelection | undefined,
	assets: Map<string, AssetRegistryEntry>,
	records: readonly AssetRecord[],
	requests: Performance[],
	warnings: string[],
) {
	const ready = new Map<string, boolean>()
	async function drawn(id: string) {
		if (!ready.has(id)) {
			const asset = assets.get(id)
			ready.set(
				id,
				!!asset &&
					!!(await directionMedia(
						ctx.project,
						asset,
						records.find((a) => a.assetId === id),
					)),
			)
		}
		return ready.get(id)
	}
	try {
		const selection = select()
		if (!selection) {
			warnings.push('本场缺少正文句编号，未添加动作。')
			return
		}
		const { lines, index } = selection
		const anchors = new Map(
			lines.flatMap((f, i) =>
				f.line.type === 'text' ? [[f.lineId, i] as const] : [],
			),
		)
		const occupied = new Set<number>()
		const shots = new Set<number>()
		const accepted: Performance[] = []
		async function conflict(op: Performance, at: number) {
			const { line, actions, stage } = lines[at]
			if (
				ctx.direction?.automatic &&
				(op.op !== 'focus' || lines[at + 1]?.lineId !== op.untilLineId)
			)
				return '自动编排只在反应当句推近，下一句恢复'
			if (
				occupied.has(at) ||
				actions.some((a) => ['shake', 'zoom', 'camera'].includes(a.name))
			)
				return '该句已有动作'
			if (
				op.op !== 'focus' &&
				(op.target !== undefined || op.untilLineId !== undefined)
			)
				return '只有聚焦可以指定人物和结束句'
			if (op.op === 'pause') {
				if (
					lines[at - 1]?.line.type === 'wait' ||
					(line.type === 'text' && line.content.some((p) => p.type === 'pause'))
				)
					return '该句已有停顿'
				return
			}
			if (op.op === 'impact') {
				const { cover, background, sprites } = stageView(stage)
				const picture = cover ?? background
				if (picture && (await drawn(picture))) return
				for (const sprite of sprites) if (await drawn(sprite.assetId)) return
				return '没有能显示冲击的画面'
			}
			const end = anchors.get(op.untilLineId ?? '')
			if (!op.target || end === undefined || end <= at)
				return '聚焦需要人物和同场更晚的恢复句'
			const position = spriteAt(stage, op.target, 'visible')?.position
			if (
				stage.camera.zoom.scale === 1.18 &&
				stage.camera.zoom.target === position
			)
				return '已是该取景'
			for (let i = at; i <= end; i++) {
				const frame = lines[i]
				if (
					shots.has(i) ||
					frame.actions.some((a) => a.name === 'zoom' || a.name === 'camera')
				)
					return `#${frame.lineId} 已有运镜或动作`
				if (i === end) break
				const sprite = spriteAt(frame.stage, op.target, 'visible')
				if (
					!position ||
					!sprite ||
					sprite.position !== position ||
					!(await drawn(sprite.asset))
				)
					return `#${frame.lineId} 焦点人物不在原位、被遮挡或立绘不可用`
			}
			for (let i = at; i <= end; i++) shots.add(i)
		}
		for (const op of requests) {
			const at = anchors.get(op.atLineId)
			const reason =
				at === undefined ? '找不到本场正文句' : await conflict(op, at)
			if (at === undefined || reason) {
				warnings.push(`#${op.atLineId} 略过 ${op.op}：${reason}。`)
				continue
			}
			occupied.add(at)
			accepted.push(op)
		}
		if (!accepted.length) return
		const result = applyDirection(selection, [
			{ reason: '本场演出', ops: accepted },
		])
		return { source: result.scenes[index].nvs, count: accepted.length }
	} catch (error) {
		if (
			!(
				error instanceof ScriptEditError ||
				(error instanceof DomainProjectError && error.code === 'conflict')
			)
		)
			throw error
		warnings.push(`未添加动作：${error.message}`)
	}
}
