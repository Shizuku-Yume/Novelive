import { isDeepStrictEqual } from 'node:util'
import { parseScript, type Scene } from '@novelive/format/script'
import { contentRevision, type DomainProject } from '../project'
import type { Narration } from './narration'
import type { Aftermath, Landing } from './return'

export interface VisibleChange {
	sceneId: string
	lineId: string
	change: string
	entrants?: string[]
}

export interface VisibleDecision {
	sceneId: string
	lineId: string
	mode: 'background' | 'pose' | 'cg' | 'light' | 'enter' | 'exit' | 'text'
	reason?: string
	target?: string
}

export interface VoiceOff {
	sceneId: string
	lineId: string
	characterId: string
	reaction?: string
}

/** 排演会改变行位置和章节版本，但不改变原句与说话人。 */
export function visibleLineKeys(nvs: string | readonly Scene[]) {
	const keys: Record<string, string> = {}
	for (const scene of typeof nvs === 'string' ? parseScript(nvs).scenes : nvs) {
		for (const line of scene.lines) {
			if (line.type !== 'text' || !line.id) continue
			keys[line.id] = contentRevision([
				line.kind,
				line.speaker,
				line.alias,
				line.content,
			])
		}
	}
	return keys
}

export interface ScenePlan {
	aftermath?: Aftermath[]
	landings?: (Pick<Aftermath, 'sceneId' | 'lineId' | 'asset'> & {
		landing: Landing
	})[]
	reopen?: { sceneId: string; message: string }[]
	lineKeys?: Record<string, string>
	decisions?: Omit<VisibleDecision, 'sceneId'>[]
	offscreen?: Omit<VoiceOff, 'sceneId'>[]
}

export interface SceneReceipt extends ScenePlan {
	sceneId: string
	errorMessage?: string
	warning?: string
}

/** 审稿整章重交，分镜逐场补交。复审交接完全相同时，导演可以沿用已有分镜。 */
export function readVisiblePlan(
	project: DomainProject,
	workId: string,
	chapterId: string,
	scenes: readonly { sceneId: string; nvs: string }[],
) {
	const changes: VisibleChange[] = []
	const narration: Narration[] = []
	const decisions: VisibleDecision[] = []
	const offscreen: VoiceOff[] = []
	const directed = new Map<string, SceneReceipt>()
	const aftermath: Aftermath[] = []
	// 事件去向绑定原句与镜头，不属于审稿清单。改动别处的交接不撤销这项约定。
	const events = new Map<string, SceneReceipt>()
	const receipts = project.database.prepare(`
		SELECT s.role, json_extract(e.content_json,'$.message.details') AS details
		FROM session s JOIN session_entry e ON e.session_id=s.session_id
		WHERE s.work_id=? AND s.anchor_kind='chapter' AND s.anchor_id=?
		AND e.kind='tool' AND json_extract(e.content_json,'$.message.role')='toolResult'
		AND s.role IN ('reviewer','director')
		AND json_extract(e.content_json,'$.message.details.chapterId')=?
		AND ((s.role='reviewer' AND json_extract(e.content_json,'$.message.toolName')='review_submit'
			AND NOT coalesce(json_extract(e.content_json,'$.message.isError'),0)
			AND json_extract(e.content_json,'$.message.details.ok')=1
			AND NOT EXISTS (SELECT 1 FROM task_execution t WHERE t.execution_id=e.execution_id
				AND json_extract(t.input_ref,'$.inputChapterRevision') != json_extract(e.content_json,'$.message.details.record.chapterRevision'))
			AND json_extract(e.content_json,'$.message.details.record.chapterId')=?)
			OR (s.role='director' AND json_extract(e.content_json,'$.message.toolName')='art_direct'))
		ORDER BY e.rowid`)
	type Fact = VisibleChange & { lineKey: string }
	let byScene = new Map<string, Fact[]>()
	let focus: (Narration & { lineKey: string })[] = []
	for (const row of receipts.iterate(workId, chapterId, chapterId, chapterId)) {
		const details = JSON.parse(String(row.details))
		if (row.role === 'reviewer') {
			const facts: Fact[] = details.record.visibleChanges ?? []
			const next = Map.groupBy(facts, (fact) => fact.sceneId)
			// 复审可能只改一句；别让另一场已确认的画外音或留白重新变成问题。
			for (const [id, scene] of directed) {
				const previous = byScene.get(id)
				const current = next.get(id)
				if (isDeepStrictEqual(previous, current)) continue
				const changed = (lineId: string) =>
					!isDeepStrictEqual(
						previous?.find((item) => item.lineId === lineId),
						current?.find((item) => item.lineId === lineId),
					)
				scene.decisions = scene.decisions?.filter((d) => !changed(d.lineId))
				scene.offscreen = scene.offscreen?.filter((v) => !changed(v.lineId))
			}
			byScene = next
			focus = details.record.narration ?? []
			continue
		}
		for (const scene of (details.scenes ?? []) as SceneReceipt[]) {
			if (scene.errorMessage) continue
			directed.set(scene.sceneId, scene)
			if (scene.aftermath?.length) events.set(scene.sceneId, scene)
			else events.delete(scene.sceneId)
			// 跨场切回只有下一场交付后才知道落在哪一句、哪一幅。
			for (const { sceneId, lineId, asset, landing } of scene.landings ?? []) {
				const plan = events
					.get(sceneId)
					?.aftermath?.find(
						(item) => item.lineId === lineId && item.asset === asset,
					)
				if (plan) plan.landing = landing
			}
			// 前场补排改变了继承舞台，后场原本成立的安排可能需要重交。
			if (scene.reopen)
				for (const { sceneId } of scene.reopen) directed.delete(sceneId)
		}
	}
	const subjects = Map.groupBy(focus, (fact) => fact.sceneId)
	for (const { sceneId, nvs } of scenes) {
		const scene = directed.get(sceneId)
		const facts = byScene.get(sceneId)
		const descriptions = subjects.get(sceneId)
		const event = events.get(sceneId)
		if (!facts && !descriptions && !scene?.lineKeys && !event) continue
		const keys = visibleLineKeys(nvs)
		for (const { lineKey, ...fact } of descriptions ?? [])
			if (lineKey && keys[fact.lineId] === lineKey) narration.push(fact)
		const current = new Set<string>()
		for (const { lineKey, ...fact } of facts ?? []) {
			if (!lineKey || keys[fact.lineId] !== lineKey) continue
			changes.push(fact)
			current.add(fact.lineId)
		}
		for (const plan of event?.aftermath ?? []) {
			if (
				keys[plan.lineId] &&
				keys[plan.lineId] === event?.lineKeys?.[plan.lineId]
			)
				aftermath.push(plan)
		}
		if (!scene?.lineKeys) continue
		for (const decision of scene.decisions ?? []) {
			const { lineId } = decision
			if (current.has(lineId) && keys[lineId] === scene.lineKeys[lineId])
				decisions.push({ ...decision, sceneId })
		}
		for (const voice of scene.offscreen ?? []) {
			const { lineId } = voice
			if (keys[lineId] && keys[lineId] === scene.lineKeys[lineId])
				offscreen.push({ ...voice, sceneId })
		}
	}
	return {
		changes,
		narration,
		decisions,
		offscreen,
		...(aftermath.length ? { aftermath } : {}),
	}
}
