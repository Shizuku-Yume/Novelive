import type {
	CommandInput,
	CommandOutput,
	DraftContent,
	DraftKey,
} from '@novelive/creator/contract'
import { call, chapterKey, type Position } from '../source'
import {
	compile,
	content,
	type Editor,
	encode,
	lineText,
	numericRevision,
	readScene,
	restored,
	type Scene,
} from './document'
import { firstChange } from './revision'

const writes = new Map<string, Promise<void>>()
const lastBase = new Map<string, number>()
// File intents are recovered on project open, not by retrying player sync.
const pendingArt = new Set<string>()
export function enqueue(
	at: Position,
	action: () => Promise<void>,
	fail: (reason: unknown) => void,
) {
	const id = chapterKey(at)
	const next = (writes.get(id) ?? Promise.resolve()).then(action).catch(fail)
	writes.set(id, next)
	void next.then(() => {
		if (writes.get(id) === next) writes.delete(id)
	})
}
/** 新图只用新编号；试播和采用都不能改掉原编辑器的素材表。 */
export function withArt(
	editor: Editor,
	additions?: Editor['registry'],
): Editor {
	if (!additions?.entries.length) return editor
	return {
		...editor,
		registry: {
			...editor.registry,
			entries: [...editor.registry.entries, ...additions.entries],
		},
	}
}

/** 采用本身就是一次草稿写入。排在已有暂存之后，重新打开章节也要等它完成。 */
export function adoptArtDraft(
	at: Position,
	input: CommandInput<'direction.adoptArt'>,
	check: () => void,
) {
	const { promise, resolve, reject } =
		Promise.withResolvers<CommandOutput<'direction.adoptArt'>>()
	enqueue(
		at,
		async () => {
			check()
			const result = await call('direction.adoptArt', input)
			const id = chapterKey(at)
			lastBase.set(id, input.baseRevision)
			if (result.pendingMaterialization) pendingArt.add(id)
			resolve(result)
		},
		reject,
	)
	return promise
}

export function flushDraft(at: Position) {
	return writes.get(chapterKey(at))
}

export function keyFor(at: Position, revision: number): DraftKey {
	return {
		workId: at.workId,
		kind: 'script',
		ownerId: at.chapterId,
		baseRevision: revision,
	}
}
export async function read(at: Position, beforeApply?: Scene[]) {
	const id = chapterKey(at)
	await writes.get(id)
	let syncPending = false
	try {
		await call('editor.retrySync', at)
	} catch {
		// Opening the saved script remains possible; surface the outstanding sync.
		syncPending = true
	}
	const actual = await numericRevision(at)
	const key = keyFor(at, lastBase.get(id) ?? actual)
	const { draft } = await call('crew.draft.get', key)
	const editor = await call('editor.open', at)
	try {
		const base = editor.chapter.scenes.map(readScene)
		const before = draft?.baseFields?.chapter
		const original = before
			? (JSON.parse(before) as NonNullable<DraftContent['scenes']>).map(
					readScene,
				)
			: base
		const initial = restored(
			{
				...editor,
				chapter: { ...editor.chapter, scenes: original.map(encode) },
			},
			draft?.content,
		)
		return {
			editor,
			syncPending,
			pendingMaterialization: pendingArt.has(id),
			key: draft ? key : keyFor(at, actual),
			base: original,
			initial,
			change:
				beforeApply && !syncPending
					? firstChange(beforeApply, base)
					: undefined,
		}
	} catch (reason) {
		await call('editor.close', { ...at, editorId: editor.editorId })
		throw reason
	}
}
/** 本章还没应用的修改，编译好直接能放；没有修改就没有。 */
export async function readDraft(at: Position) {
	const { editor, base, initial } = await read(at)
	try {
		if (!different(content(base, initial))) return
		return {
			scenes: compile(editor, initial),
			music: editor.music,
			entries: editor.registry.entries,
		}
	} finally {
		await call('editor.close', { ...at, editorId: editor.editorId })
	}
}
export type Document = Awaited<ReturnType<typeof read>>
export const different = (content: DraftContent) =>
	!!(content.scenes || content.edits?.length)
export async function write(
	at: Position,
	key: DraftKey,
	base: Scene[],
	next: DraftContent,
) {
	if (!different(next)) {
		await clear(at, key)
		return
	}
	const { draft } = await call('crew.draft.put', {
		...key,
		content: next,
		baseFields: { chapter: JSON.stringify(base.map(encode)) },
	})
	lastBase.set(chapterKey(at), Number(key.baseRevision))
	return draft.draftId
}
export async function clear(at: Position, key: DraftKey) {
	await call('crew.draft.discard', key)
	lastBase.delete(chapterKey(at))
}
export function applied(at: Position) {
	lastBase.delete(chapterKey(at))
}

// Rebase only independent stable text and portrait fields. A structural collision or
// changing the very same field always comes back for explicit comparison.
function rebase(base: Scene[], current: Scene[], ours: Scene[]) {
	if ([current, ours].some((pair) => pair.length !== base.length)) return
	const merged: Scene[] = []
	for (const [i, prev] of base.entries()) {
		const next = current[i],
			draft = ours[i]
		if (
			[next, draft].some(
				(scene) =>
					scene.sceneId !== prev.sceneId ||
					scene.lines.length !== prev.lines.length ||
					encode({ ...scene, lines: prev.lines }).nvs !== encode(prev).nvs,
			)
		)
			return
		const lines = []
		for (const [j, line] of prev.lines.entries()) {
			const a = next.lines[j],
				b = draft.lines[j]
			if (a.id !== line.id || b.id !== line.id) return
			const changed = (row: typeof line) => lineText(row) !== lineText(line)
			const actions = (row: typeof line) =>
				row.actions.join('\n') !== line.actions.join('\n')
			if (changed(a) && changed(b) && lineText(a) !== lineText(b)) return
			if (
				actions(a) &&
				actions(b) &&
				a.actions.join('\n') !== b.actions.join('\n')
			)
				return
			if (
				[a, b].some(
					(row) =>
						actions(row) &&
						row.actions.filter((c) => !c.startsWith('@show ')).join('\n') !==
							line.actions.filter((c) => !c.startsWith('@show ')).join('\n'),
				)
			)
				return
			lines.push({
				...(changed(b) ? b : a),
				actions: actions(b) ? b.actions : a.actions,
			})
		}
		merged.push({ ...next, lines })
	}
	return merged
}
export async function prepare(at: Position, doc: Document, scenes: Scene[]) {
	await writes.get(chapterKey(at))
	const revision = await numericRevision(at)
	const { chapter } = await call('editor.snapshot', at)
	const current = chapter.scenes.map(readScene)
	const stale =
		revision !== doc.key.baseRevision || different(content(doc.base, current))
	const next = stale ? rebase(doc.base, current, scenes) : scenes
	if (!next) return { conflict: { revision, current, chapter } }
	const key = keyFor(at, revision)
	const draftId = await write(at, key, current, content(current, next))
	if (!draftId) return {}
	const impact = await call('editor.previewImpact', {
		workId: at.workId,
		draftId,
	})
	return { review: { draftId, impact, before: current } }
}
