import type { Character, Style } from '@novelive/format/model'
import { parseScript, type Scene } from '@novelive/format/script'
import type { ContentRef } from '../../contract/refs'
import type { SampleArt } from '../../contract/sample'
import {
	type AssetCandidate,
	contentRefForBytes,
	getAssetCandidate,
	primaryStyle,
	resolveInheritedAssetRegistry,
	resolveWorkImageStyle,
	workVisualIdea,
} from '../assets'
import { eventOnlyLook, resolveInheritedBible } from '../bible'
import { unverifiedImageRequests } from '../execution'
import { contentRevision, type DomainProject } from '../project'
import { excerpt, type SampleSource, stale } from './source'

type Target = SampleArt['targets'][number]
interface Subject {
	assetId: string
	kind: Target['kind']
	name: string
	character?: Character
	speakerIds?: string[]
	outfit?: string
	description: string
}

interface ArtDraft {
	sampleId: string
	script: string
	sourceIds: string[]
	art?: string[]
}

// 不调用编剧或画师来做清单。只给有对白的人物排位，内心、旁白和字幕不算出场。
export async function planArt(
	project: DomainProject,
	source: SampleSource,
	draft: ArtDraft,
): Promise<ArtPlan> {
	const { workId, volumeId, chapterId } = source.chapter
	const scope = { level: 'work' as const, workId, volumeId }
	const text = excerpt(source, draft.sourceIds) ?? stale()
	const { scenes } = parseScript(draft.script, {
		customMarks: Object.keys(source.customMarks),
	})
	const [bible, { registry }] = await Promise.all([
		resolveInheritedBible(project, scope),
		resolveInheritedAssetRegistry(project, scope),
	])
	const { styleText, styleRef, referenceRef, referenceBytes, styleKey } =
		await illustrationStyle(project, scope, bible.style[0])
	const lines = scenes.flatMap((s) => s.lines)
	const bg = lines.find((l) => l.type === 'action' && l.name === 'bg')
	const explicit = bg?.type === 'action' ? String(bg.args.asset) : undefined
	const place = bible.location.find((l) =>
		explicit
			? l.id === explicit.split('/')[0]
			: scenes[0].title.includes(l.name) || text.includes(l.name),
	)
	const location =
		place?.id ??
		`sample_${contentRevision([chapterId, draft.sourceIds, text]).slice(0, 16)}`
	const existing = registry.entries.find(
		(e) =>
			e.type === 'location' &&
			e.id.startsWith(`${location}/`) &&
			e.status === 'drawn',
	)
	const subjects: Subject[] = [
		{
			assetId:
				explicit ??
				existing?.id ??
				`${location}/${place?.variants?.[0]?.id ?? 'default'}`,
			kind: 'background',
			name: place?.name ?? scenes[0].title,
			description: place?.description ?? scenes[0].title,
		},
	]
	const speakers = new Map<string, { count: number; name: string }>()
	for (const line of lines) {
		if (line.type !== 'text' || line.kind !== 'dialogue' || !line.speaker)
			continue
		const id = line.speaker
		const speaker = speakers.get(id) ?? { count: 0, name: line.alias ?? id }
		speaker.count++
		speakers.set(id, speaker)
	}
	for (const [id, speaker] of [...speakers].sort(
		(a, b) => b[1].count - a[1].count,
	)) {
		const character =
			bible.character.find((c) => c.id === id) ??
			bible.character.find(
				(c) => c.name === speaker.name || c.aliases.includes(speaker.name),
			)
		const owner = character?.id ?? id
		const selected = subjects.find(
			(s) => s.kind === 'character' && s.assetId.startsWith(`${owner}/`),
		)
		if (selected) {
			selected.speakerIds?.push(id)
			continue
		}
		if (subjects.length === 3) continue
		let eventOnly = false
		const outfit = character?.costumes?.findLast((look) => {
			if (
				look.fromChapter &&
				(project.store.getChapter(workId, look.fromChapter)?.seq ?? Infinity) >
					source.chapter.seq
			)
				return false
			if (!look.eventOnly) return true
			eventOnly = true
			return false
		})
		if (!outfit && eventOnly) continue
		const prefix = `${owner}/${outfit?.id ?? 'default'}/`
		const shown = lines.find(
			(l) =>
				l.type === 'action' &&
				l.name === 'show' &&
				String(l.args.asset).startsWith(`${owner}/`),
		)
		if (
			character &&
			shown?.type === 'action' &&
			eventOnlyLook(character, String(shown.args.asset).split('/')[1])
		)
			continue
		const reusable = registry.entries.find(
			(e) =>
				e.type === 'character' &&
				e.id.startsWith(prefix) &&
				e.status === 'drawn',
		)
		subjects.push({
			assetId:
				shown?.type === 'action'
					? String(shown.args.asset)
					: (reusable?.id ?? `${prefix}neutral`),
			kind: 'character',
			name: character?.name ?? speaker.name,
			speakerIds: [id],
			character,
			outfit: outfit?.description,
			description:
				character?.appearance?.description ??
				character?.identity ??
				speaker.name,
		})
	}
	const blocked = unverifiedImageRequests(project, workId)
	const targets = await Promise.all(
		subjects.map(async (subject, index) => {
			const { assetId, kind, name, character, outfit, description } = subject
			// 场名只是试写稿的展示标签。相同原段重新试写时沿用原图；授权仍按导入批次和本次稿件验证。
			const sceneLabel = kind === 'background' && !place
			const look = contentRevision([
				assetId,
				sceneLabel ? undefined : name,
				sceneLabel ? undefined : description,
				outfit,
				character?.appearance,
				character?.figure,
				character?.stature,
				styleKey,
			])
			const taskId = `sample:${contentRevision([source.revision, draft.sourceIds, look])}`
			const prior = project.database
				.prepare(`SELECT r.request_key, r.state, r.result_ref FROM model_request r JOIN task_execution e USING(execution_id)
			WHERE e.work_id=? AND e.task_id=? AND r.target_id=? ORDER BY r.rowid DESC LIMIT 1`)
				.get(workId, taskId, assetId)
			const formal = project.store.getAsset(workId, assetId)
			const registered = registry.entries.find((e) => e.id === assetId)
			const revision = formal?.revision ?? 0
			const target: Target = {
				assetId,
				kind,
				name,
				status: 'missing',
				drawn: false,
			}
			let candidate: AssetCandidate | undefined
			let path: string | undefined
			const saved =
				prior?.state === 'delivered' && prior.result_ref
					? getAssetCandidate(project, String(prior.result_ref), 'sample')
					: undefined
			const pending =
				saved?.state === 'pending' && saved.targetRevision === revision
			const formalPath = formal ? formal.currentContent?.path : registered?.path
			if (pending && (await project.exists(saved.filePath))) {
				candidate = saved
				target.drawn = true
				path = saved.filePath
			} else if (
				(formal?.status ?? registered?.status) === 'drawn' &&
				formalPath &&
				(!formal?.metadata.sampleLook || formal.metadata.sampleLook === look) &&
				(await project.exists(formalPath))
			) {
				path = formalPath
			}
			if (path) target.status = 'ready'
			else if (
				blocked.has(assetId) &&
				project.locks.isLocked(`image-asset:${workId}:${assetId}`)
			)
				target.status = 'drawing'
			else if (blocked.has(assetId) || pending) {
				target.status = 'unknown'
				target.message = '上次请求的交付结果尚未核实，不会重复发送。'
			} else if (prior?.state === 'rejected') {
				target.status = 'failed'
				target.message = '图片未生成，请检查绘图设置后再确认。'
			} else if (
				formal?.currentContent ||
				(draft.art?.[index] && draft.art[index] !== taskId)
			) {
				target.status = 'changed'
				target.message =
					'画风、造型或原图已变。确认重画并采用后才会替换正式图。'
			}
			const key = contentRevision([
				taskId,
				revision,
				formal?.currentContent?.contentId,
				prior?.request_key,
				target.status,
				path,
			])
			return { subject, target, candidate, path, taskId, revision, look, key }
		}),
	)
	const art: SampleArt = {
		revision: contentRevision([
			draft.sampleId,
			draft.script,
			targets.map((t) => t.key),
		]),
		textTurns: 0,
		targets: targets.map((t) => t.target),
		imageRequests: targets.filter((t) => t.target.status === 'missing').length,
	}
	return {
		art,
		targets,
		text,
		styleText,
		styleRef,
		referenceRef,
		referenceBytes,
		scenes,
	}
}

export async function illustrationStyle(
	project: DomainProject,
	scope: { workId: string; volumeId: string },
	setting?: Style,
) {
	const { workId } = scope
	const style = await resolveWorkImageStyle(project, scope, setting)
	const styleRef = primaryStyle(project, workId)?.currentContent ?? undefined
	const styleText = [
		style?.description,
		style?.supplement,
		workVisualIdea(project, workId)?.extraStyleText,
	]
		.filter(Boolean)
		.join('\n')
	const reference = style?.references?.[0]
	const referenceBytes = reference && (await project.readFile(reference.path))
	const referenceRef =
		reference &&
		referenceBytes &&
		contentRefForBytes(reference.path, referenceBytes)
	const styleKey = contentRevision([
		styleText,
		style?.source,
		styleRef?.contentId,
		referenceRef?.contentId,
	])
	return { styleText, styleRef, referenceRef, referenceBytes, styleKey }
}

export function drawable(target: Target) {
	return (
		target.status === 'missing' ||
		target.status === 'failed' ||
		target.status === 'changed'
	)
}
export interface ArtPlan {
	art: SampleArt
	targets: {
		subject: Subject
		target: Target
		candidate?: AssetCandidate
		path?: string
		taskId: string
		revision: number
		look: string
		key: string
	}[]
	text: string
	styleText: string
	styleRef?: ContentRef
	referenceRef?: ContentRef
	referenceBytes?: Buffer
	scenes: Scene[]
}
