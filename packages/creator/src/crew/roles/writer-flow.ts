import { randomBytes } from 'node:crypto'
import type { FinishTurn } from '@earendil-works/pi-agent-core'
import { type ChapterRef, projectFiles } from '@novelive/format/model'
import type { ScriptLine } from '@novelive/format/script'
import { createWriterScriptFinishTurnHook } from '../../agent-runtime'
import type { CreationDefaults } from '../../contract/settings'
import type { WriterBlock, WriterPreset } from '../../contract/writer'
import { type ResolvedBible, resolveInheritedBible } from '../../domain/bible'
import type { DomainProject } from '../../domain/project'
import {
	DomainScriptError,
	readChapterScripts,
	saveSceneScript,
	validateSceneScript,
} from '../../domain/script'
import { effectiveWork, preferences } from '../../domain/settings'
import { SourceIndex } from '../../domain/source'
import { sampleWorkId } from '../../domain/usage'

const SCENE_ID_RE = /^[0-9a-f]{8}$/
const SCENE_HEADER_RE = /^scene(?:\s|$)/
const OPENING_FENCE_RE = /^\u0060{3}(?:nvs|text|txt)?\s*$/i
const CLOSING_FENCE_RE = /^\u0060{3}\s*$/

const ADAPTATION_LABELS: Record<string, string> = {
	faithful: '忠实原著（保留丰富细节与对话）',
	balanced: '均衡改编（适合视觉小说阅读节奏）',
	condensed: '精炼紧凑（突出主线冲突与关键情绪）',
}

const DENSITY_LABELS: Record<string, string> = {
	loose: '宽松（编剧仅写关键转场，常规舞台由导演补充）',
	standard: '标准（按常规场景切换保留必要舞台提示）',
	aggressive: '高密度（可在适当时机辅以节奏与演出提示）',
}

import { alike, letterPairs, lettersOf } from '../alike'
import { replaceDraft as applyDraftReplacements } from '../writer'
import { earlierExtras, earlierStory } from './extras'

export type WriterReplacementRule =
	import('../../contract/config-schema').WriterReplacement

interface WriterPromptOptions {
	customMarks?: readonly string[]
	blocks?: readonly WriterBlock[]
	writerStyle?: string
	writerConstraints?: string
	/** 按句返修现稿，不输出整章。 */
	revision?: boolean
}

export interface BuildWriterDraftContextOptions extends WriterPromptOptions {
	creationDefaults?: CreationDefaults
	sampleText?: string
	sourceIds?: readonly string[]
	workId: string
	volumeId: string
	chapterId: string
	prevTailLines?: number
	sceneId?: string
}

export interface WriterDraftContext {
	source: string
	bible: string
	context: string
	systemAddendum: string
	userPrompt: string
	chapterTitle: string
	paragraphIds: string[]
	paragraphTexts: string[]
	chapterParagraphIds?: string[]
	revealedCharacterIds: string[]
	prevChapterId?: string
	targetLanguage: string
}

export interface ParsedDraftScenes {
	scenes: string[]
	strippedFences: boolean
}

export interface WriterDraftSaveResult {
	chapterId: string
	sceneIds: string[]
	savedPaths: string[]
	revision: number
	warnings: string[]
}

export interface CreateWriterChapterDraftHookOptions {
	project: DomainProject
	ref: ChapterRef
	onSteerFix: (fixPrompt: string, signal?: AbortSignal) => void
	customMarks?: Iterable<string>
	knownCharacterIds?: ReadonlySet<string>
	knownAssetIds?: ReadonlySet<string>
	replacements?: readonly WriterReplacementRule[]
	paragraphIds?: readonly string[]
	/** 与 paragraphIds 一一对应，用来核对出处标签和正文是否一致。 */
	paragraphTexts?: readonly string[]
	/** 附给编剧看的上一章末尾，开头整场照抄它时丢掉。 */
	context?: string
	sceneId?: string
	trial?: boolean
	onPreview?: (result: import('../../contract/writer').WriterComparison) => void
	onSaved?: (saved: WriterDraftSaveResult) => void
	onInvalid?: (errors: string[]) => void
}

function formatParagraphId(index: number): string {
	return `p${String(index + 1).padStart(4, '0')}`
}

function stripOuterCodeFences(rawText: string): {
	text: string
	strippedFences: boolean
} {
	const normalized = rawText.replace(/^\uFEFF/, '').trim()
	if (!normalized) {
		return { text: '', strippedFences: false }
	}
	const lines = normalized.split(/\r\n?|\n/)
	if (
		lines.length >= 2 &&
		OPENING_FENCE_RE.test(lines[0].trim()) &&
		CLOSING_FENCE_RE.test(lines[lines.length - 1].trim())
	) {
		return {
			text: lines.slice(1, -1).join('\n').trim(),
			strippedFences: true,
		}
	}
	return { text: normalized, strippedFences: false }
}

const QUOTED_LINE_RE =
	/^([\w-]+(?:[ \t][^:\n]*)?:[ \t]*)(?:「([^「」\n]*)」|『([^『』\n]*)』|“([^“”\n]*)”)([ \t]*(?:#[0-9a-f]{4})?)[ \t]*$/gm

/** 台词已经标了说话人，外面不再套一层引号。 */
export const unquoteLines = (script: string) =>
	script.replace(
		QUOTED_LINE_RE,
		(_line, speaker: string, a?: string, b?: string, c?: string, id = '') =>
			`${speaker}${a ?? b ?? c ?? ''}${id}`,
	)

const SCENE_SOURCE_RE = /^source[ \t]+(\S+?)(?:-(\S+))?[ \t]*$/m

function sceneRange(scene: string, paragraphIds: readonly string[]) {
	const match = SCENE_SOURCE_RE.exec(scene)
	const from = match ? paragraphIds.indexOf(match[1]) : -1
	return { from, to: match?.[2] ? paragraphIds.indexOf(match[2]) : from }
}

/** 同一场里本名和别名来回切换的说话人：多半是把别人的台词挂到了他名下。 */
function borrowedSpeakers(lines: readonly ScriptLine[]) {
	const seen = new Map<
		string,
		{ id: string; now?: string; alias?: string; turns: number }
	>()
	for (const line of lines) {
		if (line.type !== 'text' || line.kind === 'inner' || !line.speaker) continue
		const { speaker: id, alias } = line
		const last = seen.get(id)
		seen.set(id, {
			id,
			now: alias,
			alias: alias ?? last?.alias,
			turns: (last?.turns ?? 0) + (last && last.now !== alias ? 1 : 0),
		})
	}
	return [...seen.values()].filter(({ turns, alias }) => alias && turns > 1)
}

/** 把只重写了几场的回复并回上一份草稿，按原文范围替换对应场次。 */
export function mergeDraftScenes(
	held: readonly string[],
	scenes: readonly string[],
	paragraphIds: readonly string[],
): string[] {
	const range = (scene: string) => ({
		scene,
		...sceneRange(scene, paragraphIds),
	})
	const next = scenes.map(range)
	if (next.some((row) => row.from < 0 || row.to < row.from)) return [...scenes]
	const kept = held
		.map(range)
		.filter((old) => !next.some((n) => old.from <= n.to && n.from <= old.to))
	return [...kept, ...next]
		.sort((a, b) => a.from - b.from)
		.map((row) => row.scene)
}

// 长章里标段号常差几段，剧情并没有漏。差得多才算漏写。
const sourceSlip = (paragraphs: number) =>
	Math.min(8, Math.floor(paragraphs / 25))

/** 章名由播放器在开章时显示，旁白不再念一遍。 */
function withoutSpokenTitle(scene: string, title: string) {
	const lines = scene.split('\n')
	const spoken = lines.filter(
		(line, i) => i > 1 && line.trim() && !line.trim().startsWith('@'),
	)
	return spoken.length > 1 &&
		/^\s*[:：]/.test(spoken[0]) &&
		lettersOf(spoken[0]) === lettersOf(title)
		? lines.filter((line) => line !== spoken[0]).join('\n')
		: scene
}

/** 原文单独成行的小节号和分隔花纹不是正文，不念出来。 */
export const withoutSectionMarks = (scene: string) =>
	scene.replace(
		/^[ \t]*[:：][ \t]*(?:[\d０-９]{1,3}|[*＊※◇◆☆★○●□■\s]+)$\n?/gmu,
		'',
	)

/** 开头几场把上一章的结尾又演了一遍，丢掉。 */
export function withoutReplay(scenes: readonly string[], context: string) {
	const spoken = (text: string) =>
		text
			.split('\n')
			.filter((line) => !/^\s*(?:@|scene\s|source\s)/.test(line))
			.map(letterPairs)
			.filter((pairs) => pairs.size >= 4)
	const played = spoken(context)
	const fresh = scenes.findIndex((scene) => {
		const lines = spoken(scene)
		const again = lines.filter((line) => played.some((old) => alike(old, line)))
		return lines.length < 3 || again.length * 5 < lines.length * 3
	})
	return fresh > 0 ? scenes.slice(fresh) : [...scenes]
}

/** 出处标少了、正文其实写到了哪一段：逐段找相近的句子，过半都在就算写过。 */
function writtenUntil(
	scene: string,
	texts: readonly string[],
	from: number,
	end: number,
) {
	const lines = scene.split('\n').slice(2).map(letterPairs)
	let [seen, total, until] = [0, 0, from - 1]
	for (let i = from; i <= end; i += 1) {
		const pairs = letterPairs(texts[i] ?? '')
		if (pairs.size < 4) continue
		total += 1
		const written = lines.some((line) => alike(line, pairs))
		if (!written) continue
		seen += 1
		if (seen * 2 >= total) until = i
	}
	return until
}

/**
 * 按各场的起始段对齐原文范围：重叠归后一场，零星几段并入前一场。
 * 剩下成片没写到的范围放进 `missing`；起始段认不出或顺序颠倒时返回 undefined。
 */
export function alignDraftSources(
	scenes: readonly string[],
	paragraphIds: readonly string[],
	texts: readonly string[] = [],
): { scenes: string[]; missing: string[] } | undefined {
	const ranges = scenes.map((scene) => sceneRange(scene, paragraphIds))
	if (
		!ranges.length ||
		ranges.some(
			(row, i) =>
				row.from < 0 ||
				row.to < row.from ||
				(i > 0 && row.from <= ranges[i - 1].from),
		)
	)
		return
	const slip = sourceSlip(paragraphIds.length)
	const missing: string[] = []
	const label = (from: number, to: number) =>
		`${paragraphIds[from]}-${paragraphIds[to]}`
	const lead = ranges[0].from - 1
	if (lead >= slip && lead - writtenUntil(scenes[0], texts, 0, lead) > slip)
		missing.push(label(0, lead))
	else ranges[0].from = 0
	for (const [i, row] of ranges.entries()) {
		const end = (ranges[i + 1]?.from ?? paragraphIds.length) - 1
		if (end - row.to > slip)
			row.to = writtenUntil(scenes[i], texts, row.to + 1, end)
		if (end - row.to > slip) missing.push(label(row.to + 1, end))
		else row.to = end
	}
	return {
		missing,
		scenes: scenes.map((scene, i) =>
			scene.replace(
				SCENE_SOURCE_RE,
				`source ${label(ranges[i].from, ranges[i].to)}`,
			),
		),
	}
}

function parseDraftScenes(rawAssistantText: string): ParsedDraftScenes {
	const { text, strippedFences } = stripOuterCodeFences(rawAssistantText)
	if (!text) {
		return { scenes: [], strippedFences }
	}
	const lines = text.split(/\r\n?|\n/)
	const scenes: string[] = []
	let current: string[] | null = null

	for (const line of lines) {
		if (SCENE_HEADER_RE.test(line.trim())) {
			if (current) {
				scenes.push(`${current.join('\n').trimEnd()}\n`)
			}
			current = [line.trim()]
			continue
		}
		if (current) {
			current.push(line)
		}
	}
	if (current) {
		scenes.push(`${current.join('\n').trimEnd()}\n`)
	}
	return { scenes, strippedFences }
}

async function resolvePreviousChapterId(
	project: DomainProject,
	workId: string,
	volumeId: string,
	chapterId: string,
	workChapterIds?: readonly string[],
): Promise<string | undefined> {
	if (workChapterIds && workChapterIds.length > 0) {
		const idx = workChapterIds.indexOf(chapterId)
		if (idx > 0) {
			return workChapterIds[idx - 1]
		}
		if (idx === 0) {
			return undefined
		}
	}
	const chapters = project.store.listChapters(workId)
	const idx = chapters.findIndex(
		(ch) => ch.chapterId === chapterId && ch.volumeId === volumeId,
	)
	if (idx > 0) {
		return chapters[idx - 1]?.chapterId
	}
	return undefined
}

async function readPreviousTailLines(
	project: DomainProject,
	ref: ChapterRef,
	tailCount: number,
): Promise<string[]> {
	if (tailCount <= 0) {
		return []
	}
	try {
		const prevScripts = await readChapterScripts(project, ref)
		if (prevScripts.scenes.length === 0) {
			return []
		}
		const allLines = prevScripts.scenes.flatMap((scene) =>
			scene.source
				.split(/\r\n?|\n/)
				.map((line) => line.trimEnd())
				.filter((line) => line.length > 0),
		)
		return allLines.slice(-tailCount)
	} catch (error) {
		if (
			error instanceof DomainScriptError &&
			error.code === 'chapter_not_found'
		) {
			return []
		}
		throw error
	}
}
function isChapterRevealed(
	chapterId: string | undefined,
	chapterSeqMap: ReadonlyMap<string, number>,
	targetSeq: number,
): boolean {
	if (!chapterId) {
		return true
	}
	const seq = chapterSeqMap.get(chapterId)
	if (seq === undefined) {
		return true
	}
	return seq <= targetSeq
}

function isEntryRevealed(
	entry: { firstSeenChapter?: string; revealedChapter?: string },
	chapterSeqMap: ReadonlyMap<string, number>,
	targetSeq: number,
): boolean {
	return (
		isChapterRevealed(entry.firstSeenChapter, chapterSeqMap, targetSeq) &&
		isChapterRevealed(entry.revealedChapter, chapterSeqMap, targetSeq)
	)
}

function filterBibleForChapter(
	bible: ResolvedBible,
	chapterSeqMap: ReadonlyMap<string, number>,
	targetSeq: number | undefined,
): ResolvedBible {
	if (targetSeq === undefined) {
		return bible
	}

	const character = bible.character
		.filter((c) => isEntryRevealed(c, chapterSeqMap, targetSeq))
		.map((c) => ({
			...c,
			...(c.knows
				? {
						knows: c.knows.filter((k) =>
							isChapterRevealed(k.chapterId, chapterSeqMap, targetSeq),
						),
					}
				: {}),
			...(c.evidence
				? {
						evidence: c.evidence.filter((e) =>
							isChapterRevealed(e.chapterId, chapterSeqMap, targetSeq),
						),
					}
				: {}),
			...(c.changes
				? {
						changes: c.changes.filter((ch) =>
							isChapterRevealed(ch.chapterId, chapterSeqMap, targetSeq),
						),
					}
				: {}),
			...(c.costumes
				? {
						costumes: c.costumes.filter((cost) =>
							isChapterRevealed(cost.fromChapter, chapterSeqMap, targetSeq),
						),
					}
				: {}),
		}))

	const location = bible.location
		.filter((loc) => isEntryRevealed(loc, chapterSeqMap, targetSeq))
		.map((loc) => ({
			...loc,
			...(loc.changes
				? {
						changes: loc.changes.filter((ch) =>
							isChapterRevealed(ch.chapterId, chapterSeqMap, targetSeq),
						),
					}
				: {}),
		}))

	const relation = bible.relation
		.filter((r) => isEntryRevealed(r, chapterSeqMap, targetSeq))
		.map((r) => ({
			...r,
			...(r.changes
				? {
						changes: r.changes.filter((ch) =>
							isChapterRevealed(ch.chapterId, chapterSeqMap, targetSeq),
						),
					}
				: {}),
		}))

	const timeline = bible.timeline.filter(
		(t) =>
			isEntryRevealed(t, chapterSeqMap, targetSeq) &&
			isChapterRevealed(t.chapterId, chapterSeqMap, targetSeq),
	)

	const foreshadowing = bible.foreshadowing
		.filter(
			(f) =>
				isEntryRevealed(f, chapterSeqMap, targetSeq) &&
				isChapterRevealed(f.plantedChapter, chapterSeqMap, targetSeq),
		)
		.map((f) => {
			if (
				f.resolvedChapter &&
				!isChapterRevealed(f.resolvedChapter, chapterSeqMap, targetSeq)
			) {
				const { resolvedChapter: _hidden, ...rest } = f
				return rest
			}
			return f
		})

	const glossary = bible.glossary.filter((g) =>
		isEntryRevealed(g, chapterSeqMap, targetSeq),
	)

	return {
		...bible,
		character,
		location,
		relation,
		timeline,
		foreshadowing,
		glossary,
	}
}

function textParagraphs(body: string, ids: readonly string[]) {
	const raw = body.replace(/\r\n?/g, '\n').trimEnd()
	return (raw ? raw.split('\n\n') : []).map((text, i) => ({
		id: ids[i] ?? formatParagraphId(i),
		text,
	}))
}

/**
 * 人物表按全书整理，名字常比原文揭晓得早。拿原文核对名字第一次出现的位置，
 * 告诉编剧本章哪些人还不能用真名。译本里查不到的名字不作判断。
 */
function unnamedCharacters(
	project: DomainProject,
	workId: string,
	chapterId: string,
	bible: ResolvedBible,
	chapterSeqMap: ReadonlyMap<string, number>,
	source: string,
): Map<string, string> {
	const names = new Map(
		bible.character
			// 前几卷就登场的人，名字早已揭晓。
			.filter(
				(c) => !c.firstSeenChapter || chapterSeqMap.has(c.firstSeenChapter),
			)
			.map((c) => [
				c.id,
				[
					c.name,
					c.originalName ?? '',
					...bible.glossary
						.filter((g) => g.written === c.name)
						.map((g) => g.original),
				].flatMap((name) =>
					name.split(/[\s·・=＝]+/).filter((part) => part.length > 1),
				),
			]),
	)
	const here = chapterSeqMap.get(chapterId) ?? 0
	const notes = new Map<string, string>()
	for (const [id, at] of new SourceIndex(project.database).firstMentions(
		workId,
		names,
		here,
	)) {
		const { name, aliases = [] } = bible.character.find((c) => c.id === id) ?? {
			name: id,
		}
		const used = aliases.filter((alias) => source.includes(alias))
		const how = used.length
			? `不要写「${name}」，照原文叫「${used.join('」「')}」：对白写成「${id} as ${used[0]}: 」，旁白也这样称呼`
			: `对白写成「${id} as 原文当时的叫法: 」，旁白和别人的台词也不提真名`
		if (at.chapterId === chapterId)
			notes.set(
				id,
				`原文到 ${at.paragraphId} 才出现这个名字，在那之前${how}（故事跟随的主角自己除外）`,
			)
		else if ((chapterSeqMap.get(at.chapterId) ?? 0) > here)
			notes.set(id, `本章原文还没出现「${name}」这个名字，${how}`)
	}
	return notes
}

export async function buildWriterDraftContext(
	project: DomainProject,
	options: BuildWriterDraftContextOptions,
): Promise<WriterDraftContext> {
	const { workId, volumeId, chapterId } = options
	const ref: ChapterRef = { workId, volumeId, chapterId }

	const [storedWork, chapterDoc, rawChapterBytes, rawBible] = await Promise.all(
		[
			project.readOptional(projectFiles.work(volumeId, workId)),
			project.readOptional(projectFiles.chapter(ref)),
			options.sampleText !== undefined
				? Buffer.from(options.sampleText)
				: (await project.exists(projectFiles.chapterText(chapterId)))
					? project.readFile(projectFiles.chapterText(chapterId))
					: undefined,
			resolveInheritedBible(project, { level: 'work', volumeId, workId }),
		],
	)

	const chapterRecord = project.store.getChapter(workId, chapterId)
	const chapterTitle = chapterDoc?.title ?? chapterRecord?.title ?? chapterId

	const workDoc = storedWork
		? effectiveWork(
				storedWork,
				preferences(project, workId),
				options.creationDefaults,
			)
		: undefined
	const chapterSeqMap = new Map<string, number>()
	if (workDoc?.chapterIds) {
		workDoc.chapterIds.forEach((id, index) => {
			chapterSeqMap.set(id, index + 1)
		})
	}
	for (const ch of project.store.listChapters(workId)) {
		chapterSeqMap.set(ch.chapterId, ch.seq)
	}
	const targetSeq = chapterSeqMap.get(chapterId) ?? chapterRecord?.seq
	const bible = filterBibleForChapter(rawBible, chapterSeqMap, targetSeq)

	const scripts = options.sceneId
		? await readChapterScripts(project, ref)
		: undefined
	const original = scripts?.scenes.find((s) => s.sceneId === options.sceneId)
	if (options.sceneId && !original) throw new Error('所选场次不存在。')
	const ids = scripts?.chapter.paragraphIds ?? []
	const range = original?.parsed[0]?.source
	const sourceIds =
		options.sourceIds ??
		(range
			? ids.slice(ids.indexOf(range.from), ids.indexOf(range.to) + 1)
			: undefined)
	const docParagraphIds =
		options.sampleText !== undefined ? [] : (chapterDoc?.paragraphIds ?? [])
	const all = rawChapterBytes
		? textParagraphs(rawChapterBytes.toString('utf8'), docParagraphIds)
		: new SourceIndex(project.database)
				.paragraphs(workId, [chapterId])
				.map((row) => ({ id: row.paragraphId, text: row.text }))
	const ordered = docParagraphIds.length
		? docParagraphIds.map((id) => all.find((p) => p.id === id))
		: all
	if (
		ordered.some((p) => !p) ||
		(docParagraphIds.length && all.length !== docParagraphIds.length)
	)
		throw new Error('本章原文与段落标识不对应。')
	const selected = ordered.filter(
		(p): p is NonNullable<typeof p> =>
			p !== undefined && (!sourceIds || sourceIds.includes(p.id)),
	)
	const prevChapterId = await resolvePreviousChapterId(
		project,
		workId,
		volumeId,
		chapterId,
		workDoc?.chapterIds,
	)
	const prevTailLines = prevChapterId
		? await readPreviousTailLines(
				project,
				{ workId, volumeId, chapterId: prevChapterId },
				options.prevTailLines ?? 8,
			)
		: []

	return {
		...formatDraft(options, {
			settings: workDoc?.settings,
			targetLanguage: workDoc?.language ?? 'zh-CN',
			paragraphs: selected,
			bible:
				workId === sampleWorkId
					? ''
					: formatBible(
							bible,
							unnamedCharacters(
								project,
								workId,
								chapterId,
								bible,
								chapterSeqMap,
								selected.map((p) => p.text).join('\n'),
							),
						) +
						(await earlierStory(project, ref)) +
						(await earlierExtras(project, ref, rawBible)),
			context: prevTailLines.join('\n'),
			chapterTitle,
			chapterId: workId === sampleWorkId ? undefined : chapterId,
			prevChapterId,
			original: original?.source,
		}),
		chapterParagraphIds: scripts?.chapter.paragraphIds,
		revealedCharacterIds: bible.character.map((char) => char.id),
	}
}

function formatBible(
	bible: ResolvedBible,
	unnamed: ReadonlyMap<string, string>,
) {
	const characterSection =
		bible.character.length > 0
			? bible.character
					.map((c) => {
						const aliases =
							c.aliases.length > 0 ? `（别名：${c.aliases.join('、')}）` : ''
						const speech = [c.speech, c.voice?.notes].filter(Boolean).join('；')
						return [
							`- \`${c.id}\` ${c.name}${aliases}`,
							unnamed.has(c.id) && `称呼：${unnamed.get(c.id)}`,
							c.identity && `身份：${c.identity}`,
							c.personality && `性格：${c.personality}`,
							speech && `口吻：${speech}`,
							c.voice?.samples.length &&
								`原话：${c.voice.samples.map(({ quote }) => `「${quote}」`).join('')}`,
						]
							.filter(Boolean)
							.join('｜')
					})
					.join('\n')
			: '（暂无已登记角色；若本章全为旁白，仅使用 `: ` 行。）'

	const locationSection =
		bible.location.length > 0
			? bible.location
					.map((loc) => `- \`${loc.id}\` ${loc.name}：${loc.description}`)
					.join('\n')
			: '（暂无已登记地点）'

	const glossarySection =
		bible.glossary.length > 0
			? bible.glossary
					.map((g) => {
						const ruby = g.pronunciation ? `（注音：${g.pronunciation}）` : ''
						const note = g.note ? ` — ${g.note}` : ''
						return `- ${g.original} → **${g.written}**${ruby} [${g.category}]${note}`
					})
					.join('\n')
			: '（暂无术语表条目）'

	const relationSection =
		bible.relation.length > 0
			? bible.relation
					.map((r) => `- ${r.from} ↔ ${r.to}：${r.description}`)
					.join('\n')
			: ''

	const timelineSection =
		bible.timeline.length > 0
			? bible.timeline
					.map(
						(t) =>
							`- [${t.chapterId}${t.storyTime ? ` / ${t.storyTime}` : ''}] ${t.event}`,
					)
					.join('\n')
			: ''

	const foreshadowingSection =
		bible.foreshadowing.length > 0
			? bible.foreshadowing
					.map(
						(f) =>
							`- [${f.plantedChapter}${f.resolvedChapter ? ` → ${f.resolvedChapter}` : ' 未回收'}] ${f.description}`,
					)
					.join('\n')
			: ''

	return `### 已揭示设定集摘要\n#### 角色（说话人请严格使用反引号内 ID）\n${characterSection}\n\n#### 地点\n${locationSection}\n\n#### 术语表\n${glossarySection}${
		relationSection ? `\n\n#### 人物关系\n${relationSection}` : ''
	}${timelineSection ? `\n\n#### 时间线\n${timelineSection}` : ''}${
		foreshadowingSection ? `\n\n#### 伏笔\n${foreshadowingSection}` : ''
	}`
}

export function sampleWriterDraft(
	preset: WriterPreset,
	sampleText?: string,
	defaults?: CreationDefaults,
): WriterDraftContext {
	return {
		...formatDraft(
			{
				blocks: preset.blocks,
				writerStyle: preset.writerSettings.style,
				writerConstraints: preset.writerSettings.constraints,
			},
			{
				settings: defaults,
				targetLanguage: defaults?.language ?? 'zh-CN',
				paragraphs: textParagraphs(sampleText ?? '', []),
				bible: '',
				context: '',
				chapterTitle: '编剧试写',
			},
		),
		revealedCharacterIds: [],
	}
}

function formatDraft(
	options: WriterPromptOptions,
	{
		settings,
		targetLanguage,
		paragraphs,
		bible,
		context,
		chapterTitle,
		chapterId,
		prevChapterId,
		original,
	}: {
		settings?: CreationDefaults
		targetLanguage: string
		paragraphs: { id: string; text: string }[]
		bible: string
		context: string
		chapterTitle: string
		chapterId?: string
		prevChapterId?: string
		original?: string
	},
) {
	// 有显式来源块时，其位置和开关是唯一依据；无该来源块的旧预设沿用正文默认位置。
	const explicit = new Set(options.blocks?.map((b) => b.source))
	const adaptation = settings?.adaptation ?? 'balanced'
	const density = settings?.stagingDensity ?? 'standard'
	const workRequirements = settings?.requirements?.trim()
	const allCustomMarks = Array.from(
		new Set([
			...Object.keys(settings?.customMarks ?? {}),
			...(options.customMarks ?? []),
		]),
	)
	const addendumParts = [
		options.revision ? '## 本次返修参数' : '## 本次整章初稿创作参数',
		`- 目标语言：${targetLanguage}（直接以此语言创作，严禁先写源语言再机翻）`,
		`- 改编强度：${ADAPTATION_LABELS[adaptation] ?? adaptation}`,
		`- 演出密度：${DENSITY_LABELS[density] ?? density}`,
		allCustomMarks.length > 0
			? `- 已登记自定义文本标记：${allCustomMarks.map((m) => `{${m}}…{/${m}}`).join('、')}`
			: '- 已登记自定义文本标记：无',
		(options.revision || !explicit.has('style')) && options.writerStyle?.trim()
			? `- 编剧文风偏好：${options.writerStyle.trim()}`
			: null,
		(options.revision || !explicit.has('constraints')) &&
		options.writerConstraints?.trim()
			? `- 编剧额外约束：${options.writerConstraints.trim()}`
			: null,
		workRequirements ? `- 作品总体改编要求：${workRequirements}` : null,
		options.revision
			? null
			: '- 输出方式：直接以纯文本流式输出完整 .nvs 剧本（以 scene <标题> 开头，不要用工具参数包裹，不要加 Markdown 代码围栏，不要手写 #xxxx 行 ID）。',
	].filter((part): part is string => part !== null)

	const paragraphIds = paragraphs.map((p) => p.id)
	const source = paragraphs.map((p) => `${p.id}: ${p.text}`).join('\n\n')
	const range = paragraphIds.length
		? `${paragraphIds[0]}-${paragraphIds.at(-1)}`
		: '（暂无正文段落）'
	const title = chapterId
		? `章节「${chapterTitle}」（\`${chapterId}\`）`
		: '试写片段'
	const promptSections = [
		`请为${title}编写完整 .nvs 剧本初稿。`,
		`### 基本要求\n- 目标语言：${targetLanguage}\n- 原文段落范围：${range}（共 ${paragraphIds.length} 段，须按顺序不重不漏全部覆盖）`,
		!explicit.has('bible') && bible,
		!explicit.has('context') &&
			context &&
			`### 上一章（${prevChapterId}）末尾\n已经演过，只用来接上语气和状态，不要再写一遍。本章从下面的原文第一段写起。\n${context}`,
		!explicit.has('source') &&
			source &&
			`### 本章原文段落（纯净正文，不含附注）\n${source}`,
		'### 输出格式提醒\n请直接输出纯文本 .nvs 剧本（不要包裹在 JSON 或 Markdown 代码块中）。',
		original &&
			`仅重写以下选定场次，保持出处不变；只交付此场而不是整章：\n${original}`,
	]
	return {
		source,
		bible,
		context,
		systemAddendum: addendumParts.join('\n'),
		userPrompt: promptSections.filter(Boolean).join('\n\n'),
		chapterTitle,
		paragraphIds,
		paragraphTexts: paragraphs.map((p) => p.text),
		...(prevChapterId ? { prevChapterId } : {}),
		targetLanguage,
	}
}

function allocateSceneIds(
	count: number,
	existingSceneIds: readonly string[],
): string[] {
	const allocated: string[] = []
	const taken = new Set<string>()
	for (let i = 0; i < count; i += 1) {
		const candidate = existingSceneIds[i]
		if (candidate && SCENE_ID_RE.test(candidate) && !taken.has(candidate)) {
			taken.add(candidate)
			allocated.push(candidate)
			continue
		}
		let nextId = ''
		for (let attempt = 0; attempt < 64; attempt += 1) {
			const randomHex = randomBytes(4).toString('hex')
			if (!taken.has(randomHex)) {
				nextId = randomHex
				break
			}
		}
		if (!nextId) {
			let seq = i + 1
			while (taken.has(seq.toString(16).padStart(8, '0'))) {
				seq += 1
			}
			nextId = seq.toString(16).padStart(8, '0')
		}
		taken.add(nextId)
		allocated.push(nextId)
	}
	return allocated
}

export function createWriterChapterDraftHook(
	options: CreateWriterChapterDraftHookOptions,
): FinishTurn {
	// 只有个别场次出错时，合格的场次留在这里，等模型补交出错的几场。
	let held: string[] | undefined
	return createWriterScriptFinishTurnHook({
		onSteerFix: options.onSteerFix,
		trial: options.trial,
		validateAndSaveNvs: async (rawText, signal) => {
			const replaced = applyDraftReplacements(
				unquoteLines(rawText),
				options.replacements,
			)
			const parsed = parseDraftScenes(replaced)
			const errors: string[] = []
			const warnings: string[] = []
			if (!parsed.scenes.length)
				errors.push('第 1 行：请直接输出以 scene <标题> 开头的完整 .nvs 剧本。')
			let scenes = parsed.scenes.map(withoutSectionMarks)
			if (held && options.paragraphIds?.length)
				scenes = mergeDraftScenes(held, scenes, options.paragraphIds)
			held = undefined
			if (!options.sceneId && options.context)
				scenes = withoutReplay(scenes, options.context)
			const aligned =
				!options.sceneId && options.paragraphIds?.length
					? alignDraftSources(
							scenes,
							options.paragraphIds,
							options.paragraphTexts,
						)
					: undefined
			if (aligned) scenes = aligned.scenes
			if (!options.sceneId && scenes.length)
				scenes = [
					withoutSpokenTitle(
						scenes[0],
						options.project.store.getChapter(
							options.ref.workId,
							options.ref.chapterId,
						)?.title ?? '',
					),
					...scenes.slice(1),
				]
			const missing = aligned?.missing ?? []
			errors.push(...missing.map((range) => `原文 ${range} 没有写到。`))
			const failing = new Set<number>()
			let broken = !scenes.length
			if (options.sceneId) {
				const original = await readChapterScripts(options.project, options.ref)
				const chosen = original.scenes.find(
					(scene) => scene.sceneId === options.sceneId,
				)
				if (!chosen) throw new Error('所选场次不存在。')
				if (scenes.length !== 1) errors.push('选场改写必须只交付一个场次。')
				const source = validateSceneScript(scenes[0] ?? '').scenes[0]?.source
				if (
					!source ||
					source.from !== chosen.parsed[0]?.source.from ||
					source.to !== chosen.parsed[0]?.source.to
				)
					errors.push('改写场次的原文出处必须与原场一致。')
				scenes = original.scenes.map((scene) =>
					scene.sceneId === options.sceneId ? (scenes[0] ?? '') : scene.source,
				)
			}
			let covered = 0
			for (const [sceneIndex, sceneText] of scenes.entries()) {
				const sceneLabel = `第 ${sceneIndex + 1} 场`
				const validation = validateSceneScript(sceneText, {
					customMarks: options.customMarks,
				})

				const known = errors.length
				if (!validation.scenes.length) broken = true
				for (const diag of validation.errors) {
					const hint = diag.hint ? `（${diag.hint}）` : ''
					errors.push(`${sceneLabel}第 ${diag.line} 行：${diag.message}${hint}`)
				}
				for (const warn of validation.warnings) {
					const hint = warn.hint ? `（${warn.hint}）` : ''
					warnings.push(
						`${sceneLabel}第 ${warn.line} 行：${warn.message}${hint}`,
					)
				}

				for (const scene of validation.scenes) {
					const ids = options.paragraphIds
					if (ids?.length && !aligned) {
						const end = ids.indexOf(scene.source.to)
						if (ids[covered] !== scene.source.from || end < covered) {
							broken = true
							errors.push(
								`${sceneLabel}：原文出处不连续，预期从 ${ids[covered] ?? '章末'} 开始。`,
							)
						}
						covered = end + 1
					}
					for (const { id, alias } of borrowedSpeakers(scene.lines))
						errors.push(
							`${sceneLabel}：「${id}」一会儿用本名、一会儿用「${alias}」说话，像是两个人。「${alias}」如果是另一个人，请换成他自己的 ID；设定集没有就自拟一个小写英文 ID，写成「英文ID as ${alias}: 」。`,
						)
					for (const line of scene.lines) {
						if (
							options.knownCharacterIds &&
							line.type === 'text' &&
							line.speaker &&
							!line.alias &&
							!options.knownCharacterIds.has(line.speaker)
						) {
							errors.push(
								`${sceneLabel}第 ${line.line} 行：「${line.speaker}」不在设定集里。已有角色请用标准 ID；路人写成「${line.speaker} as 显示名: 」。`,
							)
						}
						if (
							options.knownAssetIds &&
							line.type === 'action' &&
							(line.name === 'bg' ||
								line.name === 'show' ||
								line.name === 'cg' ||
								line.name === 'fg' ||
								line.name === 'face' ||
								line.name === 'costume')
						) {
							const asset = line.args.asset
							if (
								typeof asset === 'string' &&
								asset !== 'none' &&
								!options.knownAssetIds.has(asset)
							) {
								errors.push(
									`${sceneLabel}第 ${line.line} 行：指令 @${line.name} 引用了未登记素材「${asset}」，请改用已登记素材 ID 或省略该演出指令交由导演补充。`,
								)
							}
						}
					}
				}
				if (errors.length > known) failing.add(sceneIndex)
			}

			if (
				options.paragraphIds?.length &&
				!aligned &&
				covered !== options.paragraphIds.length
			) {
				broken = true
				errors.push('章末：原文没有按顺序完整覆盖。')
			}
			if (options.onPreview) {
				options.onPreview({
					beforeText: rawText,
					afterText: replaced,
					diff:
						rawText === replaced
							? '无变化'
							: `- ${rawText.split('\n').join('\n- ')}\n+ ${replaced.split('\n').join('\n+ ')}`,
					validation: { ok: errors.length === 0, issues: errors },
				})
				return errors.length ? { ok: false, errors } : { ok: true }
			}
			if (errors.length > 0) {
				options.onInvalid?.(errors)
				if (broken || failing.size === scenes.length)
					return { ok: false, errors }
				held = scenes
				return {
					ok: false,
					errors,
					scenes: [
						...[...failing].map((index) =>
							scenes[index]
								.split('\n')
								.filter((line) => /^(?:scene|source)\s/.test(line))
								.join('｜'),
						),
						...missing.map((range) => `补写原文 ${range}，按需要分场`),
					],
				}
			}

			const chapterDoc = await options.project.readOptional(
				projectFiles.chapter(options.ref),
			)
			const allocatedSceneIds = allocateSceneIds(
				scenes.length,
				chapterDoc?.sceneIds ?? [],
			)

			const savedPaths: string[] = []
			let latestRevision =
				options.project.store.getChapter(
					options.ref.workId,
					options.ref.chapterId,
				)?.revision ?? 1

			for (const [index, sceneText] of scenes.entries()) {
				const sceneId = allocatedSceneIds[index]
				const saved = await saveSceneScript(options.project, {
					ref: options.ref,
					sceneId,
					source: sceneText,
					actor: 'writer',
					customMarks: options.customMarks,
					assignLineIds: true,
					signal,
				})
				savedPaths.push(saved.path)
				latestRevision = saved.revision
			}

			if (chapterDoc) {
				const latestChapterDoc = await options.project.readOptional(
					projectFiles.chapter(options.ref),
				)
				if (
					latestChapterDoc &&
					(latestChapterDoc.sceneIds.length !== allocatedSceneIds.length ||
						latestChapterDoc.sceneIds.some(
							(id, idx) => id !== allocatedSceneIds[idx],
						))
				) {
					await options.project.write(
						projectFiles.chapter(options.ref),
						{
							...latestChapterDoc,
							sceneIds: allocatedSceneIds,
						},
						signal,
					)
				}
			}

			signal?.throwIfAborted()
			options.onSaved?.({
				chapterId: options.ref.chapterId,
				sceneIds: allocatedSceneIds,
				savedPaths,
				revision: latestRevision,
				warnings,
			})

			return {
				ok: true,
				savedPath: savedPaths[0],
			}
		},
	})
}
