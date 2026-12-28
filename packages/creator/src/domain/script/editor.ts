import {
	type Chapter,
	type ChapterRef,
	projectFiles,
} from '@novelive/format/model'
import {
	type CompiledScene,
	editScriptLine,
	ScriptEditError,
} from '@novelive/format/script'
import type { CommandInput } from '../../contract'
import { scriptLabeler } from '../assets'
import {
	type AuditedFileProject,
	ProjectStore,
	writeAuditedFiles,
} from '../project'
import { compiledSceneRefs, replaceSceneRefs } from '../publication'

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

const STAGE_LABEL: Record<string, string> = {
	bg: '背景',
	show: '出场',
	hide: '退场',
	move: '走位',
	face: '表情',
	costume: '换装',
	cg: '插画',
}

type Labeler = (id: string) => string

export function spokenLine(text: string) {
	return /^([\w-]*)(\s+\(inner\))?(?:\s+as\s+([^:]+?))?(\s+\(inner\))?:\s*(.*)$/.exec(
		text,
	)
}

export function readableLine(line: string, label: Labeler) {
	const text = line.replace(/\s*#[\da-f]{4}\s*$/i, '').trim()
	const [, action, target] = /^@([\w-]+)\s*(\S*)/.exec(text) ?? []
	if (action) {
		const kind = STAGE_LABEL[action]
		if (!kind) return '〔镜头效果〕'
		return target.includes('/') || target.startsWith('cg-')
			? `〔${kind}：${label(target)}〕`
			: `〔${kind}〕`
	}
	if (/^(?:scene|source)\s/.test(text)) return ''
	const spoken = spokenLine(text)
	if (!spoken) return text
	const [, id, before, alias, after, body] = spoken
	const inner = before ?? after
	const words = body.replace(/\{[^}]*\}/g, '')
	if (!id) return words
	return `${alias?.trim() ?? label(id)}${inner ? '（独白）' : ''}：${words}`
}

// 只有确认页要用原行对齐台词和演出。会话记录与学习示例仍只保留可读摘要。
function editedLines(
	before: string,
	after: string,
	label: Labeler | 'preview',
) {
	const left = before.split(/\r\n?|\n/)
	const right = after.split(/\r\n?|\n/)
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
	// 只动了演出指令时带上后面那句，看得出改的是哪里。
	const stageOnly = [
		...left.slice(from, endLeft),
		...right.slice(from, endRight),
	].every((line) => !line.trim() || line.trim().startsWith('@'))
	if (stageOnly) {
		const next = left
			.slice(endLeft)
			.findIndex((line) => line.trim() && !line.trim().startsWith('@'))
		if (next >= 0) {
			endLeft += next + 1
			endRight += next + 1
		}
	}
	const display = (lines: string[]) =>
		label === 'preview'
			? lines.join('\n')
			: lines
					.map((line) => readableLine(line, label))
					.filter(Boolean)
					.join('\n')
	return {
		before: display(left.slice(from, endLeft)),
		after: display(right.slice(from, endRight)),
	}
}

export function scriptChange(
	before: string,
	after: string,
	label: Labeler | 'preview',
) {
	return { kind: 'text' as const, ...editedLines(before, after, label) }
}

export async function commitSceneEdits(
	project: AuditedFileProject,
	ref: ChapterRef,
	chapter: Chapter,
	seq: number,
	before: SceneText[],
	after: SceneText[],
	compiled: CompiledScene[],
	reason: 'edit' | 'rewrite',
) {
	const files = new Map<string, string>()
	const changes: ReturnType<typeof editedLines>[] = []
	for (const [i, scene] of after.entries()) {
		const old = before[i].nvs
		if (old === scene.nvs) continue
		files.set(projectFiles.scene(ref, scene.sceneId), scene.nvs)
		changes.push(
			editedLines(old, scene.nvs, scriptLabeler(project, ref.workId)),
		)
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
		for (const [index, item] of after.entries())
			replaceSceneRefs(
				project.database,
				ref,
				revision,
				item.sceneId,
				compiledSceneRefs(compiled[index], item.sceneId),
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
