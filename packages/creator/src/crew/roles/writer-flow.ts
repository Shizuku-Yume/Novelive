import { randomBytes } from 'node:crypto'
import type { FinishTurn } from '@earendil-works/pi-agent-core'
import { type ChapterRef, projectFiles } from '@novelive/format/model'
import type { ScriptLine } from '@novelive/format/script'
import { createWriterScriptFinishTurnHook } from '../../agent-runtime'
import type { CreationDefaults } from '../../contract/settings'
import type { WriterBlock, WriterPreset } from '../../contract/writer'
import { type ResolvedBible, resolveInheritedBible } from '../../domain/bible'
import { adaptationChapters } from '../../domain/outline'
import type { DomainProject } from '../../domain/project'
import { nameplateRules, normalizeNameplates } from '../../domain/publication'
import {
	DomainScriptError,
	type ReadChapterScriptsResult,
	readChapterScripts,
	saveSceneScript,
	spokenLine,
	validateSceneScript,
} from '../../domain/script'
import { effectiveWork, preferences } from '../../domain/settings'
import { SourceIndex } from '../../domain/source'
import { sampleWorkId } from '../../domain/usage'
import { alike, letterPairs, lettersOf } from '../alike'
import { replaceDraft as applyDraftReplacements } from '../writer'
import { earlierExtras, earlierStory, unnamedCharacters } from './extras'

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
	loose: '宽松',
	standard: '标准',
	aggressive: '高密度',
}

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
	/** 独立试制：只用指定段落，不带设定、现稿和前文。 */
	excerpt?: boolean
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
	/** 只有章尾属于已经演过的衔接段；同场摘句不参与开头去重。 */
	previousTail: string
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
	excerpt?: boolean
	onPreview?: (result: import('../../contract/writer').WriterComparison) => void
	expectedRevision?: number
	hasCorrection?: () => boolean
	/** 从同一次落笔的历史回复还原补场底稿，不写回、不再要求模型修正。 */
	rebuilding?: () => boolean
	onRecord?: (revision: number, completedSceneIds?: string[]) => void
	onSaved?: (saved: WriterDraftSaveResult) => void
	onInvalid?: (errors: string[], keepScenes: boolean) => void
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
): string[] | undefined {
	const range = (scene: string) => ({
		scene,
		...sceneRange(scene, paragraphIds),
	})
	const next = scenes.map(range).sort((a, b) => a.from - b.from)
	if (next.some((row) => row.from < 0 || row.to < row.from)) return
	const kept = []
	for (const old of held.map(range)) {
		// 补交可能仍用对齐前的段号。不能拿一小段覆盖整场，也不能把它追加到场尾。
		let cursor = old.from
		for (const row of next) {
			if (row.to < cursor || row.from > old.to) continue
			if (row.from > cursor) return
			cursor = row.to + 1
		}
		if (cursor === old.from) kept.push(old)
		else if (cursor <= old.to) return
	}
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

/** 只用本章唯一的整段原文作锚点。说话人可能被改错，不能把人名算进正文。 */
function paragraphAnchors(texts: readonly string[]) {
	const index = new Map<string, number>()
	for (const [i, text] of texts.entries()) {
		const key = lettersOf(text)
		if (key.length >= 6) index.set(key, index.has(key) ? -1 : i)
	}
	return (lines: readonly ScriptLine[]) => {
		const anchors = new Set<number>()
		for (const line of lines) {
			if (line.type !== 'text') continue
			let body = ''
			for (const part of line.content)
				if (part.type === 'text') body += part.text
			const at = index.get(lettersOf(body))
			if (at !== undefined && at >= 0) anchors.add(at)
		}
		return anchors
	}
}

/** 用两场正文中同序出现的原文锚点核对重演，不以可修改的 source 分界判断。 */
function checkDraftOverlap(
	scenes: readonly string[],
	ids: readonly string[],
	anchors: readonly Set<number>[],
	failing: Set<number>,
	errors: string[],
	reply: string,
	confirmed: Map<string, string>,
) {
	const ranges = scenes.map((scene) => sceneRange(scene, ids))
	const repairs = new Map<number, number>()
	const played = new Map<number, { scene: number; position: number }[]>()
	// 落笔只交纯文本。确认单独写在首个 scene 前，随会话保存，不进入剧本。
	const preamble = reply.slice(
		0,
		Math.max(0, reply.search(/^\s*scene(?:\s|$)/m)),
	)
	const reasons = new Map<string, string>()
	for (const line of preamble.split('\n')) {
		const match = /^确认复现 (\d+\/\d+ \S+)[:：]\s*(.+)$/.exec(line.trim())
		if (match?.[2].trim()) reasons.set(match[1], match[2].trim())
	}
	const retained = new Set<string>()
	for (const [j, current] of anchors.entries()) {
		const shared = new Map<
			number,
			{ at: number; left: number; right: number }[]
		>()
		let position = 0
		for (const at of current) {
			const prior = played.get(at) ?? []
			for (const left of prior) {
				const matches = shared.get(left.scene) ?? []
				matches.push({ at, left: left.position, right: position })
				shared.set(left.scene, matches)
			}
			prior.push({ scene: j, position: position++ })
			played.set(at, prior)
		}
		for (const [i, matches] of shared) {
			let start = 0
			for (let end = 1; end <= matches.length; end++) {
				const next = matches[end]
				const last = matches[end - 1]
				if (
					next &&
					next.left === last.left + 1 &&
					next.right === last.right + 1
				)
					continue
				const from = matches[start].at
				const to = last.at
				start = end
				if (from === to) continue
				const range = `${ids[from]}-${ids[to]}`
				const key = `${i + 1}/${j + 1} ${range}`
				// 确认只适用于这两场的这一版正文，改分界不影响；改词、换人须重新核对。
				if (reasons.has(key) || confirmed.size) {
					const identity = `${key}\n${scenes[i].replace(SCENE_SOURCE_RE, '')}\n${scenes[j].replace(SCENE_SOURCE_RE, '')}`
					const reason = reasons.get(key) ?? confirmed.get(identity)
					if (reason) {
						confirmed.set(identity, reason)
						retained.add(identity)
						continue
					}
				}
				errors.push(
					`第 ${i + 1} 场与第 ${j + 1} 场重复演出了原文 ${range}。请核对分界和说话人，不能只改出处。若是有意的回忆、引用或不同视角，请保留原句和说话人，在首个 scene 前单独写一行「确认复现 ${key}：」并在冒号后写明具体理由。`,
				)
				repairs.set(i, j)
			}
		}
	}
	for (const key of confirmed.keys())
		if (!retained.has(key)) confirmed.delete(key)
	// 后场尚未补交，但前场已经写到它的出处，须在补交之前一起核对。
	for (const [i, prior] of anchors.entries()) {
		for (const j of failing) {
			if (j <= (repairs.get(i) ?? i)) continue
			let start: number | undefined
			for (const at of prior) {
				if (at < ranges[j].from || at > ranges[j].to || anchors[j].has(at))
					continue
				if (start === undefined || start > at) {
					start = at
					continue
				}
				errors.push(
					`第 ${i + 1} 场已写到第 ${j + 1} 场出处内的 ${ids[start]}、${ids[at]}。请对照原文核对两场的分界和说话人，避免重演；有意的回忆、引用和不同视角要保留。`,
				)
				repairs.set(i, j)
				break
			}
		}
	}
	// 把跨界的几场作为一组退回，否则“保持每场出处不变”会逼编剧照旧段号重写。
	const groups = []
	let end = -1
	for (const [i, j] of [...repairs].sort(([a], [b]) => a - b)) {
		if (i <= end) continue
		end = j
		for (let k = i; k <= end; k++) {
			end = Math.max(end, repairs.get(k) ?? end)
			failing.delete(k)
		}
		const from = ranges[i].from
		const to = ranges[end].to
		groups.push({
			from,
			to,
			prompt: `第 ${i + 1}–${end + 1} 场｜source ${ids[from]}-${ids[to]}（整组范围不变，组内可修正分界，交回这组完整场次）`,
		})
	}
	return groups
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

/** 原文只标到场。按重复短语在场内的位置取附近几句，不推断逐句对应或建立替换表。 */
function earlierPhrasing(
	project: DomainProject,
	ref: ChapterRef,
	previous: ReadChapterScriptsResult,
	current: readonly { text: string }[],
	tail: readonly string[],
) {
	const frequencies = new Map<string, number>()
	function* phrases(text: string) {
		// 只采相连的词，不跨句拼短语，也不把无空格的整句当一个词。
		let last = ''
		let pair = ''
		let end = 0
		for (const match of text.matchAll(/\p{L}+(?:[’']\p{L}+)*/gu)) {
			const word = match[0].toLowerCase()
			if (word.length >= 3)
				frequencies.set(word, (frequencies.get(word) ?? 0) + 1)
			if (last && /^[ \t]+$/.test(text.slice(end, match.index))) {
				if (pair) yield { key: `${pair} ${word}`, offset: match.index }
				pair = `${last} ${word}`
				yield { key: pair, offset: match.index }
			} else pair = ''
			last = word
			end = match.index + match[0].length
		}
	}
	const wanted = new Set<string>()
	for (const { text } of current)
		for (const { key } of phrases(text)) wanted.add(key)
	if (!wanted.size) return ''
	const source = new Map(
		new SourceIndex(project.database)
			.paragraphs(ref.workId, [ref.chapterId])
			.map((p) => [p.paragraphId, p.text]),
	)
	const ids = previous.chapter.paragraphIds
	const candidates = []
	for (const scene of previous.scenes) {
		const range = scene.parsed[0]?.source
		if (!range) continue
		const first = ids.indexOf(range.from)
		const last = ids.indexOf(range.to)
		if (first < 0 || last < first) continue
		const parts = ids.slice(first, last + 1).map((id) => source.get(id))
		if (parts.includes(undefined)) continue
		const text = parts.join('\n')
		for (const { key, offset } of phrases(text)) {
			if (key.length <= 60 && wanted.has(key))
				candidates.push({ scene, text, key, offset })
		}
	}
	// 同一短语在不同场都用过，算两份证据，但不当成两个独立词义稀释词权。
	// 短词仍参与整词匹配，不单独加分。同分取最近一处。
	const firstScene = new Map<string, string>()
	let best: (typeof candidates)[number] | undefined
	let score = 0.6
	for (const candidate of candidates) {
		const { key, scene } = candidate
		if (!firstScene.has(key)) firstScene.set(key, scene.sceneId)
		const repeated = firstScene.get(key) !== scene.sceneId
		let weight = 0
		for (const word of key.split(' ')) {
			const count = frequencies.get(word)
			if (count) weight += repeated ? 2 / (count - 1) : 1 / count
		}
		if (weight < score) continue
		score = weight
		best = candidate
	}
	if (!best) return ''
	const { scene, text, offset } = best
	const plain = (line: string) => line.replace(/\s+#[\da-f]{4}\s*$/i, '').trim()
	const seen = new Set(tail.map(plain))
	const lines = scene.source.split(/\r?\n/).map(plain).filter(spokenLine)
	const center = Math.floor((lines.length * offset) / text.length)
	const excerpt: string[] = []
	for (const line of lines.slice(Math.max(0, center - 2), center + 2)) {
		if (line.length > 100 || seen.has(line)) continue
		seen.add(line)
		excerpt.push(line)
	}
	if (!excerpt.length) return ''
	const start = Math.max(0, offset - 60)
	const end = offset + 60
	let quote = text.slice(start, end)
	if (start) quote = `…${quote.replace(/^\S*\s/, '')}`
	if (end < text.length) quote = `${quote.replace(/\s\S*$/, '')}…`
	return `\n\n### 上一章原文与同场摘句（${scene.sceneId}，不是逐句对译）\n同一事物沿用前文译名，人物口吻看当时语境。保留有意的昵称和错字，习语按原意处理。不要重演。\n${quote.trim()}\n${excerpt.join('\n')}`
}

async function readPreviousContext(
	project: DomainProject,
	ref: ChapterRef,
	tailCount: number,
	current: readonly { text: string }[],
) {
	try {
		const prevScripts = await readChapterScripts(project, ref)
		if (!prevScripts.scenes.length) return
		const allLines = prevScripts.scenes.flatMap((scene) =>
			scene.source
				.split(/\r\n?|\n/)
				.map((line) => line.trimEnd())
				.filter((line) => line.length > 0),
		)
		const tail = allLines.slice(-tailCount)
		const previousTail = tail.join('\n')
		return {
			previousTail,
			context:
				previousTail +
				earlierPhrasing(project, ref, prevScripts, current, tail),
		}
	} catch (error) {
		if (
			error instanceof DomainScriptError &&
			error.code === 'chapter_not_found'
		) {
			return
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

export async function buildWriterDraftContext(
	project: DomainProject,
	options: BuildWriterDraftContextOptions,
): Promise<WriterDraftContext> {
	const { workId, volumeId, chapterId } = options
	const ref: ChapterRef = { workId, volumeId, chapterId }

	const { excerpt, sampleText } = options
	if (excerpt && !options.sourceIds?.length)
		throw new Error('请先选择试制段落。')
	const [storedWork, chapterDoc, rawChapterBytes, rawBible] = await Promise.all(
		[
			project.readOptional(projectFiles.work(volumeId, workId)),
			project.readOptional(projectFiles.chapter(ref)),
			sampleText !== undefined
				? Buffer.from(sampleText)
				: (await project.exists(projectFiles.chapterText(chapterId)))
					? project.readFile(projectFiles.chapterText(chapterId))
					: undefined,
			excerpt
				? undefined
				: resolveInheritedBible(project, { level: 'work', volumeId, workId }),
		],
	)

	const workDoc = storedWork
		? effectiveWork(
				storedWork,
				preferences(project, workId),
				options.creationDefaults,
			)
		: undefined
	const sceneId = excerpt ? undefined : options.sceneId
	const scripts = sceneId ? await readChapterScripts(project, ref) : undefined
	const original = scripts?.scenes.find((s) => s.sceneId === sceneId)
	if (sceneId && !original) throw new Error('所选场次不存在。')
	const ids = scripts?.chapter.paragraphIds ?? []
	const range = original?.parsed[0]?.source
	const sourceIds =
		options.sourceIds ??
		(range
			? ids.slice(ids.indexOf(range.from), ids.indexOf(range.to) + 1)
			: undefined)
	const docParagraphIds =
		sampleText === undefined
			? (chapterDoc?.paragraphIds ?? [])
			: excerpt
				? (sourceIds ?? [])
				: []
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
	if (!rawBible) {
		if (selected.length !== sourceIds?.length)
			throw new Error('所选试制段落与本章原文不对应。')
		return {
			...formatDraft(options, {
				settings: workDoc?.settings,
				targetLanguage: workDoc?.language ?? 'zh-CN',
				paragraphs: selected,
				bible: '',
				context: '',
				chapterTitle: '试制片段',
			}),
			revealedCharacterIds: [],
		}
	}

	const chapterRecord = project.store.getChapter(workId, chapterId)
	const chapterTitle = chapterDoc?.title ?? chapterRecord?.title ?? chapterId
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
	const chapters = adaptationChapters(project, workId)
	const index = chapters.findIndex((ch) => ch.chapterId === chapterId)
	const prevChapterId = chapters[index - 1]?.chapterId
	const tailCount = options.prevTailLines ?? 8
	const contextBlocks = options.blocks?.filter((b) => b.source === 'context')
	const includeExamples =
		!options.revision &&
		workId !== sampleWorkId &&
		(!contextBlocks?.length || contextBlocks.some((b) => b.enabled))
	const previous =
		prevChapterId && tailCount > 0
			? await readPreviousContext(
					project,
					{ workId, volumeId, chapterId: prevChapterId },
					tailCount,
					includeExamples ? selected : [],
				)
			: undefined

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
			context: previous?.context ?? '',
			previousTail: previous?.previousTail,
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
	options: WriterPromptOptions & { excerpt?: boolean },
	{
		settings,
		targetLanguage,
		paragraphs,
		bible,
		context,
		previousTail = '',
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
		previousTail?: string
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
		options.revision ? '## 本次返修参数' : '## 本次初稿创作参数',
		options.excerpt
			? '- 只改编所选片段，不补前情、不续写。说话人自拟小写英文 ID，每句用「ID as 显示名: 」标明原文当时的称呼，未知身份不猜名。'
			: null,
		`- 目标语言：${targetLanguage}（直接以此语言创作，严禁先写源语言再机翻）`,
		`- 改编强度：${ADAPTATION_LABELS[adaptation] ?? adaptation}`,
		options.revision
			? '- 只改交办处。先核对引语前后的说话人，保留原有心声、语气、等待与演出落点。'
			: '- 按点击顺序读一遍：姓名栏或心声已交代的归属不另占一击；动作和语气跟对人，有意的沉默和转折独立留拍。纸上实际写下的信文或字条逐句用旁白 {form letter}…{/form}，落款用 {form signature}…{/form}；不要把读写动作或心声也包进去。',
		`- 演出密度：${DENSITY_LABELS[density] ?? density}（由导演编排，正文不写舞台指令）`,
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
		previousTail,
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
	let locate: ((lines: readonly ScriptLine[]) => Set<number>) | undefined
	const confirmed = new Map<string, string>()
	let expectedRevision =
		options.expectedRevision ??
		options.project.store.getChapter(options.ref.workId, options.ref.chapterId)
			?.revision ??
		0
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
			if (held && options.paragraphIds?.length) {
				const merged = mergeDraftScenes(held, scenes, options.paragraphIds)
				if (!merged) {
					if (options.rebuilding?.()) return
					errors.push(
						'补交的出处无效或只覆盖了已保留场次的一部分。请核对原文分界，完整交回受影响的场次，不要重复已写内容。',
					)
					options.onInvalid?.(errors, true)
					return { ok: false, errors }
				}
				scenes = merged
			}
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
			errors.push(
				...missing.map(
					(range) =>
						`出处未覆盖原文 ${range}。先核对前后各场正文，已写到的只修正出处，确实未写才补写。`,
				),
			)
			const failing = new Set<number>()
			if (aligned && scenes.length > 1 && options.paragraphTexts?.length)
				locate ??= paragraphAnchors(options.paragraphTexts)
			const anchors: Set<number>[] = []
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
			const { workId, volumeId, chapterId } = options.ref
			const names =
				options.onPreview || options.rebuilding?.()
					? undefined
					: nameplateRules(
							options.project,
							workId,
							await resolveInheritedBible(options.project, {
								level: 'work',
								workId,
								volumeId,
							}),
						)
			let covered = 0
			for (const [sceneIndex, sceneText] of scenes.entries()) {
				const sceneLabel = `第 ${sceneIndex + 1} 场`
				const optionsForScene = { customMarks: options.customMarks }
				let validation = validateSceneScript(sceneText, optionsForScene)
				if (names?.rules.size && validation.ok) {
					const normalized = normalizeNameplates(
						sceneText,
						validation.scenes,
						names.rules,
						names.order.get(chapterId) ?? 0,
					)
					if (normalized !== sceneText) {
						scenes[sceneIndex] = normalized
						validation = validateSceneScript(normalized, optionsForScene)
					}
				}

				if (aligned && locate && validation.scenes.length === 1)
					anchors.push(locate(validation.scenes[0].lines))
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
			const groups =
				options.paragraphIds && anchors.length === scenes.length && !broken
					? checkDraftOverlap(
							scenes,
							options.paragraphIds,
							anchors,
							failing,
							errors,
							rawText,
							confirmed,
						)
					: []
			const keepScenes = !broken && failing.size !== scenes.length
			if (options.rebuilding?.()) {
				// 旧版本曾要求补场的回复，现在可能只需对齐出处。它仍是接续链的底稿。
				held = keepScenes ? scenes : undefined
				return
			}
			if (options.onPreview) {
				const afterText = options.excerpt ? scenes.join('\n') : replaced
				options.onPreview({
					beforeText: rawText,
					afterText,
					diff:
						rawText === afterText
							? '无变化'
							: `- ${rawText.split('\n').join('\n- ')}\n+ ${afterText.split('\n').join('\n+ ')}`,
					validation: { ok: errors.length === 0, issues: errors },
				})
				return errors.length ? { ok: false, errors } : { ok: true }
			}
			if (errors.length > 0) {
				held = keepScenes ? scenes : undefined
				options.onInvalid?.(errors, keepScenes)
				if (!keepScenes) return { ok: false, errors }
				return {
					ok: false,
					errors,
					scenes: [
						...groups.map((group) => group.prompt),
						...[...failing].map((index) =>
							scenes[index]
								.split('\n')
								.filter((line) => /^(?:scene|source)\s/.test(line))
								.join('｜'),
						),
						...missing.flatMap((range) => {
							// 组内缺口一起核对，不能再单独索要一份补场。
							const start =
								options.paragraphIds?.indexOf(range.split('-')[0]) ?? -1
							return groups.some(({ from, to }) => from <= start && start <= to)
								? []
								: [
										`核对原文 ${range}，交回需修正出处的完整场次或确实缺写的部分`,
									]
						}),
					],
				}
			}

			const chapterDoc = await options.project.readOptional(
				projectFiles.chapter(options.ref),
			)
			if (options.hasCorrection?.()) return
			const allocatedSceneIds = allocateSceneIds(
				scenes.length,
				chapterDoc?.sceneIds ?? [],
			)

			const savedPaths: string[] = []
			const removed = chapterDoc?.sceneIds.filter(
				(id) => !allocatedSceneIds.includes(id),
			)

			for (const [index, sceneText] of scenes.entries()) {
				const sceneId = allocatedSceneIds[index]
				const saved = await saveSceneScript(options.project, {
					ref: options.ref,
					sceneId,
					source: sceneText,
					actor: 'writer',
					customMarks: options.customMarks,
					assignLineIds: true,
					expectedRevision,
					removed: index === scenes.length - 1 ? removed : undefined,
					onRecord: ({ revision }) =>
						options.onRecord?.(
							revision,
							index === scenes.length - 1 ? allocatedSceneIds : undefined,
						),
					signal,
				})
				savedPaths.push(saved.path)
				expectedRevision = saved.revision
			}

			signal?.throwIfAborted()
			// 等章节锁时仍可能收到纠正。只有真正写回，补场底稿才算用完。
			held = undefined
			confirmed.clear()
			options.onSaved?.({
				chapterId: options.ref.chapterId,
				sceneIds: allocatedSceneIds,
				savedPaths,
				revision: expectedRevision,
				warnings,
			})

			return {
				ok: true,
				savedPath: savedPaths[0],
			}
		},
	})
}
