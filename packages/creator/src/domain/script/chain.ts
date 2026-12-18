import { AsyncLocalStorage } from 'node:async_hooks'
import type { Chapter, ChapterRef } from '@novelive/format/model'
import { projectFiles } from '@novelive/format/model'
import type { ContentRef, InputRef } from '../../contract/refs'
import {
	contentRefForBytes,
	primaryStyle,
	resolveWorkImageStyle,
} from '../assets'
import { resolveInheritedBible } from '../bible'
import { type DomainProject, DomainProjectError } from '../project'

type Snapshot = {
	chapter: Chapter
	scripts: Record<string, string>
	bases: Record<string, ContentRef>
}
type Active = {
	p: DomainProject
	workId: string
	executionId: string
	input: InputRef
	snapshot?: Snapshot
}
const active = new AsyncLocalStorage<Active>()
const controls = new Map<string, AbortController>()

export function stopExecution(id: string) {
	controls.get(id)?.abort()
}

export async function duringChain<T>(
	p: DomainProject,
	task: { executionId: string; workId: string; inputRef: InputRef },
	signal: AbortSignal,
	run: (signal: AbortSignal) => Promise<T>,
	cancelled: T,
) {
	const { workId, executionId } = task
	const controller = new AbortController()
	controls.set(executionId, controller)
	try {
		return await active.run(
			{ p, workId, executionId, input: task.inputRef },
			async () => {
				try {
					const result = await run(AbortSignal.any([signal, controller.signal]))
					return controller.signal.aborted ? cancelled : result
				} catch (e) {
					if (controller.signal.aborted) return cancelled
					throw e
				}
			},
		)
	} finally {
		controls.delete(executionId)
	}
}

export function chainInput(
	p: DomainProject,
	ref: { workId: string; chapterId?: string },
	baseId?: string,
) {
	const current = active.getStore()
	if (
		!current ||
		current.p !== p ||
		current.workId !== ref.workId ||
		!current.snapshot ||
		(ref.chapterId && ref.chapterId !== current.input.chapterId)
	)
		return
	const { input, snapshot } = current
	return {
		...input,
		...(baseId && snapshot.bases[baseId]
			? { baseAssetId: baseId, baseRef: snapshot.bases[baseId] }
			: {}),
	}
}
export function detached(
	p: DomainProject,
	ref: { workId: string; chapterId?: string },
) {
	const current = active.getStore()
	if (!current || !chainInput(p, ref)) return
	if (
		!p.database
			.prepare('SELECT 1 FROM detached_execution WHERE execution_id=?')
			.get(current.executionId)
	)
		return
	return current
}
export function frozenScene(p: DomainProject, ref: ChapterRef, id: string) {
	const chain = detached(p, ref)
	if (chain) {
		const scene = chain.snapshot?.scripts[id]
		if (!scene) throw new DomainProjectError('conflict', '原输入中找不到场次。')
		return scene
	}
}
export async function saveDetached(
	p: DomainProject,
	ref: ChapterRef,
	id: string,
	text: string,
) {
	const chain = detached(p, ref)
	if (!chain?.snapshot) return
	const path =
		'volumes/' +
		ref.volumeId +
		'/works/' +
		ref.workId +
		'/inputs/detached/' +
		chain.executionId +
		'/' +
		id +
		'.nvs'
	const previousSource = frozenScene(p, ref, id)
	await p.writeFile(path, text)
	chain.snapshot.scripts[id] = text
	return {
		path,
		previousSource,
		revision: Number(chain.input.inputChapterRevision),
	}
}

export async function freezeChain(p: DomainProject, ref: ChapterRef) {
	const chain = active.getStore()
	if (!chain || chain.p !== p || chain.workId !== ref.workId) return
	const { workId, volumeId, chapterId } = ref
	if (chain.input.chapterId === chapterId && chain.input.chapterSnapshotRef) {
		if (chain.snapshot) return chain.input
		const frozen = chain.input.chapterSnapshotRef
		const bytes = await p.readFile(frozen.path)
		if (contentRefForBytes(frozen.path, bytes).contentId !== frozen.contentId)
			throw new DomainProjectError(
				'invalid_document',
				'本次派发的原章快照不完整。',
			)
		chain.snapshot = JSON.parse(bytes.toString()) as Snapshot
		return chain.input
	}
	const chapter = await p.readOptional(projectFiles.chapter(ref))
	if (!chapter?.sceneIds.length) return
	const initial = p.store.getChapter(workId, chapterId)?.revision
	const prefix = 'volumes/' + volumeId + '/works/' + workId + '/inputs'
	async function keep(dir: string, bytes: Buffer, ext = 'json') {
		const value = contentRefForBytes(prefix, bytes)
		value.path = prefix + '/' + dir + '/' + value.contentId + '.' + ext
		if (!(await p.exists(value.path))) await p.writeFile(value.path, bytes)
		return value
	}
	const scripts: Record<string, string> = {}
	for (const sceneId of chapter.sceneIds) {
		const path = projectFiles.scene(ref, sceneId)
		if (!(await p.exists(path))) return
		scripts[sceneId] = (await p.readFile(path)).toString()
	}
	const assets = p.store.listAssets(workId)
	const bases: Snapshot['bases'] = {}
	for (const a of assets) {
		if (!a.currentContent || !['character', 'location'].includes(a.kind))
			continue
		const bytes = await p.readFile(a.currentContent.path)
		const copy = await keep('image-base', bytes, 'webp')
		if (copy.contentId !== a.currentContent.contentId)
			throw new DomainProjectError('conflict', '基准图在派发时已变化。')
		bases[a.assetId] = copy
	}
	const scope = { level: 'work', workId, volumeId } as const
	const bible = await resolveInheritedBible(p, scope)
	const style = (await resolveWorkImageStyle(p, scope, bible.style[0])) ?? null
	const references = []
	for (const ref of style?.references ?? []) {
		if (await p.exists(ref.path))
			references.push({
				source: ref.path,
				data: (await p.readFile(ref.path)).toString('base64'),
			})
		else if (style?.source?.kind === 'library')
			throw new DomainProjectError(
				'not_found',
				'作品的画风样本缺失，请在作品设置中重新选择画风。',
			)
	}
	const styleSnapshotRef = await keep(
		'image-style',
		Buffer.from(JSON.stringify({ style, references, selectByKind: true })),
	)
	const styleRef =
		chain.input.assetId &&
		p.store.getAsset(workId, chain.input.assetId)?.kind === 'style'
			? undefined
			: (primaryStyle(p, workId, assets)?.currentContent ?? undefined)
	const snapshot = { chapter, scripts, bases }
	const chapterSnapshotRef = await keep(
		'chapter',
		Buffer.from(JSON.stringify(snapshot)),
	)
	if (initial !== p.store.getChapter(workId, chapterId)?.revision)
		throw new DomainProjectError('conflict', '章节在派发时已变化。')
	const input: InputRef = {
		...(chain.input.assetId ? chain.input : { upstreamResultRefs: [] }),
		chapterId,
		inputChapterRevision: initial,
		chapterSnapshotRef,
		styleSnapshotRef,
		styleRef,
	}
	if (input.baseAssetId && bases[input.baseAssetId])
		input.baseRef = bases[input.baseAssetId]
	chain.snapshot = snapshot
	chain.input = input
	const json = JSON.stringify(input)
	p.database
		.prepare(
			"UPDATE task_execution SET input_ref=? WHERE execution_id=? AND status='running'",
		)
		.run(json, chain.executionId)
	p.database
		.prepare(
			"UPDATE rework_target SET input_ref=? WHERE execution_id=? AND status='running'",
		)
		.run(json, chain.executionId)
	return input
}

// 只有本链自己的导演写入能推进已派发的章输入。用户另行提交的修订从不被这里吸入。
export function chainDelivery(
	p: DomainProject,
	ref: ChapterRef,
	id: string,
	nvs: string,
	files: Map<string, string>,
) {
	const chain = active.getStore()
	if (!chain?.snapshot || !chainInput(p, ref)) return
	const snapshot = {
		...chain.snapshot,
		scripts: { ...chain.snapshot.scripts, [id]: nvs },
	}
	if (!snapshot.chapter.sceneIds.includes(id))
		snapshot.chapter = {
			...snapshot.chapter,
			sceneIds: [...snapshot.chapter.sceneIds, id],
		}
	const data = JSON.stringify(snapshot)
	const chapterSnapshotRef = contentRefForBytes('', Buffer.from(data))
	chapterSnapshotRef.path = `volumes/${ref.volumeId}/works/${ref.workId}/inputs/chapter/${chapterSnapshotRef.contentId}.json`
	files.set(chapterSnapshotRef.path, data)
	return (revision: number) => {
		chain.snapshot = snapshot
		chain.input = {
			...chain.input,
			inputChapterRevision: revision,
			chapterSnapshotRef,
		}
		p.database
			.prepare(
				"UPDATE task_execution SET input_ref=? WHERE execution_id=? AND status='running'",
			)
			.run(JSON.stringify(chain.input), chain.executionId)
	}
}
