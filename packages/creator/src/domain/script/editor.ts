import {
	type Chapter,
	type ChapterRef,
	projectFiles,
} from '@novelive/format/model'
import {
	editScriptLine,
	parseScript,
	ScriptEditError,
} from '@novelive/format/script'
import type { CommandInput } from '../../contract'
import {
	type AuditedFileProject,
	ProjectStore,
	writeAuditedFiles,
} from '../project'
import { replaceSceneRefs, sceneRefs } from '../publication'

type SceneText = { sceneId: string; nvs: string }

export function editChapterScripts(
	scripts: SceneText[],
	options: Parameters<typeof editScriptLine>[3],
	input: CommandInput<'editor.editLines'>,
	revision: string,
): SceneText[] {
	// 文字和表情按行身份及旧值重定位；结构改动的锚点不能跨修订复用。
	const stale = revision !== input.expectedRevision
	if (
		stale &&
		input.edits.some(
			({ edit }) => edit.kind !== 'text' && edit.kind !== 'expression',
		)
	) {
		throw { code: 'stale_revision', message: '章节已改变，请刷新后重试。' }
	}
	let result = scripts
	for (const { sceneId, edit } of input.edits) {
		try {
			const updated = editScriptLine(result, sceneId, edit, options)
			if (
				updated.previous !== updated.next ||
				(edit.kind === 'move' && updated.previous !== '')
			) {
				result = result.map((item) =>
					item.sceneId === sceneId ? { ...item, nvs: updated.nvs } : item,
				)
			}
		} catch (error) {
			if (
				stale &&
				error instanceof ScriptEditError &&
				error.code === 'stale_revision'
			) {
				throw { code: 'stale_revision', message: '章节已改变，请刷新后重试。' }
			}
			throw error
		}
	}
	return result.every((item, i) => item.nvs === scripts[i].nvs)
		? scripts
		: result
}

// 只保留有差异的可读行，不保留 NVS 指令、行标识或可执行逆补丁。
function editedLines(before: string, after: string) {
	const left = before.split(/\r?\n/)
	const right = after.split(/\r?\n/)
	let from = 0
	while (from < left.length && left[from] === right[from]) from++
	let endLeft = left.length,
		endRight = right.length
	while (
		endLeft > from &&
		endRight > from &&
		left[endLeft - 1] === right[endRight - 1]
	) {
		endLeft--
		endRight--
	}
	const display = (lines: string[]) =>
		lines
			.map((line) =>
				line
					.replace(/\s*#[\da-f]{4}\s*$/i, '')
					.replace(/^\s*@[a-z]+\b.*$/i, '场景指令'),
			)
			.join('\n')
	return {
		before: display(left.slice(from, endLeft)),
		after: display(right.slice(from, endRight)),
	}
}

export function scriptChange(before: string, after: string) {
	return { kind: 'text' as const, ...editedLines(before, after) }
}

export async function commitSceneEdits(
	project: AuditedFileProject,
	ref: ChapterRef,
	chapter: Chapter,
	seq: number,
	before: SceneText[],
	after: SceneText[],
	reason: 'edit' | 'rewrite',
) {
	const files = new Map<string, string>()
	const changes: ReturnType<typeof editedLines>[] = []
	for (const [i, scene] of after.entries()) {
		const old = before[i].nvs
		if (old === scene.nvs) continue
		files.set(projectFiles.scene(ref, scene.sceneId), scene.nvs)
		changes.push(editedLines(old, scene.nvs))
	}
	const { workId, chapterId } = ref
	const store = new ProjectStore(project.database)
	await writeAuditedFiles(project, files, () => {
		if (!store.getChapter(workId, chapterId)) {
			store.upsertChapter({
				...ref,
				title: chapter.title,
				seq,
				status: chapter.published ? 'published' : 'pending',
				published: chapter.published ?? false,
			})
		}
		const revision = store.bumpChapterRevision(workId, chapterId)
		for (const item of after)
			replaceSceneRefs(
				project.database,
				ref,
				revision,
				item.sceneId,
				parseScript(item.nvs).scenes.flatMap((s) => sceneRefs(s, item.sceneId)),
			)
		store.sessions.recordChange({
			workId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: chapterId,
			title: reason === 'edit' ? '手动编辑剧本' : '应用局部改写',
			summary: chapter.title,
			change: {
				kind: 'text',
				before: changes.map((c) => c.before).join('\n'),
				after: changes.map((c) => c.after).join('\n'),
			},
		})
	})
}
