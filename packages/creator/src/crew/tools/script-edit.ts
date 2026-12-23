import { arr, bool, opt, str } from '@earendil-works/pi-schema'
import { type ChapterRef, projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import type { CrewRole, DomainProject } from '../../domain/project'
import {
	readChapterScripts,
	saveSceneScript,
	validateSceneScript,
} from '../../domain/script'
import { alike, letterPairs, lettersOf } from '../alike'

const LINE_ID_SUFFIX_RE = /\s+#([0-9a-f]{4})$/
const NORMALIZED_LINE_ID_RE = /^[0-9a-f]{4}$/

/** 逐句改法：替换本句、在其后插入、删除本句。编剧、制片与审稿共用。 */
export const lineEditFields = {
	newLine: opt(
		str({
			description: '替换本句，写成与剧本相同的格式。',
		}),
	),
	insertBefore: opt(
		arr(
			str({
				description:
					'插在本句之前的一行或多行。要在开口前换表情，把 @face 写在这里。',
			}),
		),
	),
	insertAfter: opt(arr(str({ description: '插在本句之后的一行或多行。' }))),
	remove: opt(bool()),
}

export interface EditSceneOperation {
	lineId: string
	newLine?: string
	insertBefore?: string[]
	insertAfter?: string[]
	remove?: boolean
}

function splitLines(text: string) {
	return text
		.split('\n')
		.map((line) => line.replace(LINE_ID_SUFFIX_RE, '').trim())
		.filter(Boolean)
}

/** 同一句拆成几条改时合在一起：演出指令都留，正文以后写的为准。 */
function joinNewLines(prior?: string, next?: string) {
	if (prior === undefined || next === undefined) return next ?? prior
	const lines = splitLines(prior)
	return [
		...(splitLines(next).some((line) => !line.startsWith('@'))
			? lines.filter((line) => line.startsWith('@'))
			: lines),
		next,
	].join('\n')
}

/** 出场会重设这个人的位置和表情，所以盖掉同一句之前对他的出场与表情。 */
const COVERS: Record<string, readonly string[]> = {
	bg: ['bg'],
	show: ['show', 'face'],
	face: ['face'],
}
const directive = (line: string) => {
	const [, name = '', asset = ''] = /^@(\w+)\s+(\S+)/.exec(line) ?? []
	return { name, who: name === 'bg' ? '' : asset.split('/')[0] }
}

/** 给一句新写的舞台指令取代它前面同一处的旧指令，不叠成两套。 */
function dropCovered(lines: string[], fresh: readonly string[]) {
	const next = fresh.filter((line) => line.startsWith('@')).map(directive)
	for (let i = lines.length - 1; lines[i]?.startsWith('@'); i -= 1) {
		const old = directive(lines[i])
		if (
			next.some(
				({ name, who }) => who === old.who && COVERS[name]?.includes(old.name),
			)
		)
			lines.splice(i, 1)
	}
}

export function applyLineEdits(
	existingSource: string,
	edits: readonly EditSceneOperation[],
	sceneId: string,
): { ok: true; source: string } | { ok: false; message: string } {
	const rawLines = existingSource.replace(/\r\n/g, '\n').split('\n')
	if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
		rawLines.pop()
	}

	const indexByLineId = new Map<string, number>()
	for (let i = 0; i < rawLines.length; i += 1) {
		const match = LINE_ID_SUFFIX_RE.exec(rawLines[i])
		if (match?.[1]) {
			indexByLineId.set(match[1], i)
		}
	}

	const opsByIndex = new Map<number, EditSceneOperation>()
	for (const op of edits) {
		const normalizedId = op.lineId.trim().replace(/^#/, '').toLowerCase()
		if (!NORMALIZED_LINE_ID_RE.test(normalizedId)) {
			return {
				ok: false,
				message: `句子编号「${op.lineId}」格式无效，应为 4 位十六进制编号（例如 a1b2）。`,
			}
		}
		const lineIndex = indexByLineId.get(normalizedId)
		if (lineIndex === undefined) {
			return {
				ok: false,
				message: `在场景「${sceneId}」中找不到句子编号「#${normalizedId}」，可能刚才已经删掉或改过，不要重复改。这一场现有：\n${[
					...indexByLineId,
				]
					.map(([id, i]) => `#${id} ${rawLines[i].slice(0, 24)}`)
					.join('\n')}`,
			}
		}
		const prior = opsByIndex.get(lineIndex)
		opsByIndex.set(lineIndex, {
			lineId: normalizedId,
			newLine: joinNewLines(prior?.newLine, op.newLine),
			insertBefore: [
				...(prior?.insertBefore ?? []),
				...(op.insertBefore ?? []),
			],
			insertAfter: [...(prior?.insertAfter ?? []), ...(op.insertAfter ?? [])],
			remove: prior?.remove || op.remove,
		})
	}

	const nextLines: string[] = []
	for (let i = 0; i < rawLines.length; i += 1) {
		const op = opsByIndex.get(i)
		if (!op) {
			nextLines.push(rawLines[i])
			continue
		}

		const ahead = (op.insertBefore ?? []).flatMap(splitLines)
		const own = op.newLine === undefined ? [] : splitLines(op.newLine)
		const text = own.findIndex((line) => !line.startsWith('@'))
		dropCovered(nextLines, [
			...ahead,
			...own.slice(0, text < 0 ? undefined : text),
		])
		nextLines.push(...ahead)

		if (op.remove) {
			// Skip original line when removing
		} else if (op.newLine !== undefined) {
			// 一句可以连着写演出指令和正文；编号留给最后一行正文。
			const last = own.findLastIndex((line) => !line.startsWith('@'))
			for (const [index, line] of own.entries())
				nextLines.push(index === last ? `${line} #${op.lineId}` : line)
			// 只写了演出指令：放在本句之前，原句不丢。
			if (last < 0) nextLines.push(rawLines[i])
		} else {
			nextLines.push(rawLines[i])
		}

		for (const inserted of op.insertAfter ?? [])
			nextLines.push(...splitLines(inserted))
	}

	return {
		ok: true,
		source: `${nextLines.join('\n')}\n`,
	}
}

export interface EditableScene {
	sceneId: string
	source: string
	/** 正文删空后并进这一场的场次。 */
	removed?: string[]
}

/** 句子编号 → 去掉首尾空白的整行。 */
export const lineIds = (source: string) =>
	new Map(
		source.split('\n').flatMap((line): [string, string][] => {
			const id = LINE_ID_SUFFIX_RE.exec(line.trimEnd())?.[1]
			return id ? [[id, line.trim()]] : []
		}),
	)

/** 只看有没有正文行，不看能否解析：格式写坏的场不是空场，不能当空场删掉。 */
export const hasText = (source: string) =>
	source.split('\n').some((line) => /^(?!@|scene\s|source\s)\s*\S/.test(line))

/**
 * 在本章里改几句，直接更新 `scenes`，返回落笔的那一场。
 * 句子编号写对、场次写错时按句子找；一场的正文删空了就把它并进相邻的场，
 * 不留空场：空场会被审稿当成漏写，再补回来又成了重复。
 */
export function editChapterLines(
	scenes: EditableScene[],
	paragraphIds: readonly string[],
	sceneId: string,
	edits: readonly EditSceneOperation[],
): { ok: true; scene: EditableScene } | { ok: false; message: string } {
	const holds = (scene: EditableScene, op: EditSceneOperation) => {
		const mark = ` #${op.lineId.trim().replace(/^#/, '').toLowerCase()}`
		return scene.source.split('\n').some((line) => line.endsWith(mark))
	}
	const named = scenes.find((scene) => scene.sceneId === sceneId)
	const elsewhere = scenes.filter((scene) =>
		edits.every((op) => holds(scene, op)),
	)
	const scene =
		elsewhere.length === 1 && !edits.some((op) => named && holds(named, op))
			? elsewhere[0]
			: named
	if (!scene) return { ok: false, message: `本章没有场景「${sceneId}」。` }
	const applied = applyLineEdits(scene.source, edits, scene.sceneId)
	if (!applied.ok) return applied
	const index = scenes.indexOf(scene)
	if (!hasText(scene.source) || hasText(applied.source)) {
		scene.source = applied.source
		return { ok: true, scene }
	}
	const into = scenes[index - 1] ?? scenes[index + 1]
	if (!into) return { ok: false, message: '这一章只有这一场，不能删空。' }
	const gone = parseScript(scene.source).scenes[0].source
	const kept = parseScript(into.source).scenes[0].source
	const at = (id: string) => paragraphIds.indexOf(id)
	const from = at(gone.from) < at(kept.from) ? gone.from : kept.from
	const to = at(gone.to) > at(kept.to) ? gone.to : kept.to
	into.source = into.source.replace(/^source[ \t].*$/m, `source ${from}-${to}`)
	into.removed = [
		...(into.removed ?? []),
		...(scene.removed ?? []),
		scene.sceneId,
	]
	scenes.splice(index, 1)
	return { ok: true, scene: into }
}

/** 审稿附带的逐句改法，已定位到场次。 */
export interface SceneLineFix extends EditSceneOperation {
	sceneId: string
}

const speakerOf = (line: string) => /^([\w-]*)[^:]*:/.exec(line)?.[1]
const NEARBY = 5

/** 审稿照原文补写一句时，常忘了删掉附近已有的那句近似的旧稿：留新的。 */
export function dropSuperseded(before: string, after: string) {
	const old = new Set(before.split('\n'))
	const lines = after.split('\n')
	const spoken = lines.flatMap((line, at) => {
		const speaker = line.startsWith('@') ? undefined : speakerOf(line)
		if (speaker === undefined) return []
		const text = line
			.slice(line.indexOf(':') + 1)
			.replace(LINE_ID_SUFFIX_RE, '')
		// 太短的句子可能本来就要重复。
		return lettersOf(text).length < 10
			? []
			: [{ at, speaker, pairs: letterPairs(text), fresh: !old.has(line) }]
	})
	const gone = new Set(
		spoken
			.filter(
				(prior) =>
					!prior.fresh &&
					spoken.some(
						(next) =>
							next.fresh &&
							next.speaker === prior.speaker &&
							Math.abs(next.at - prior.at) <= NEARBY &&
							alike(next.pairs, prior.pairs) &&
							alike(prior.pairs, next.pairs),
					),
			)
			.map(({ at }) => at),
	)
	return gone.size ? lines.filter((_, at) => !gone.has(at)).join('\n') : after
}

/**
 * 把逐句改法套到现稿并校验，返回有变化的场次。提交时先跑一遍，
 * 有错当场退给审稿改；写入时再跑一遍，以当时的现稿为准。
 */
async function applyFixes(
	project: DomainProject,
	ref: ChapterRef,
	fixes: readonly SceneLineFix[],
) {
	const { scenes, chapter } = await readChapterScripts(project, ref)
	const rows: EditableScene[] = scenes.map(({ sceneId, source }) => ({
		sceneId,
		source,
	}))
	const work = await project.readOptional(
		projectFiles.work(ref.volumeId, ref.workId),
	)
	const customMarks = Object.keys(work?.settings.customMarks ?? {})
	const errors: string[] = []
	const changed = new Set<EditableScene>()
	for (const [sceneId, edits] of Map.groupBy(fixes, (fix) => fix.sceneId)) {
		const next = editChapterLines(rows, chapter.paragraphIds, sceneId, edits)
		if (!next.ok) {
			errors.push(next.message)
			continue
		}
		const original = scenes.find((s) => s.sceneId === next.scene.sceneId)
		if (original)
			next.scene.source = dropSuperseded(original.source, next.scene.source)
		const checked = validateSceneScript(next.scene.source, { customMarks })
		if (!checked.ok)
			errors.push(
				...checked.errors.map(
					(e) => `场景「${sceneId}」改后第 ${e.line} 行：${e.message}`,
				),
			)
		changed.add(next.scene)
	}
	const before = new Map(scenes.map((s) => [s.sceneId, s.source]))
	return {
		errors,
		changed: rows.filter(
			(row) =>
				changed.has(row) &&
				(row.removed || row.source !== before.get(row.sceneId)),
		),
		customMarks,
	}
}

export async function checkLineFixes(
	project: DomainProject,
	ref: ChapterRef,
	fixes: readonly SceneLineFix[],
) {
	return (await applyFixes(project, ref, fixes)).errors
}

/** 逐条试写，挑出能写进现稿的改法。 */
export async function writableLineFixes(
	project: DomainProject,
	ref: ChapterRef,
	fixes: readonly SceneLineFix[],
) {
	const writable: SceneLineFix[] = []
	for (const fix of fixes) {
		const { errors } = await applyFixes(project, ref, [...writable, fix])
		if (!errors.length) writable.push(fix)
	}
	return writable
}

/** 写入审稿改法，返回写入后的章节版本。 */
export async function saveLineFixes(
	project: DomainProject,
	ref: ChapterRef,
	fixes: readonly SceneLineFix[],
	actor: CrewRole,
	signal?: AbortSignal,
) {
	const { errors, changed, customMarks } = await applyFixes(project, ref, fixes)
	if (errors.length) throw new Error(errors.join('；'))
	for (const { sceneId, source, removed } of changed)
		await saveSceneScript(project, {
			ref,
			sceneId,
			source,
			removed,
			actor,
			customMarks,
			assignLineIds: true,
			signal,
		})
	return changed.length
}
