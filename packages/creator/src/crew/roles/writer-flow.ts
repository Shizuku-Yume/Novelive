import { randomBytes } from 'node:crypto'
import type { FinishTurn } from '@earendil-works/pi-agent-core'
import { type ChapterRef, projectFiles } from '@novelive/format/model'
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

import { replaceDraft as applyDraftReplacements } from '../writer'

export { applyDraftReplacements }
export type WriterReplacementRule =
	import('../../contract/config-schema').WriterReplacement

interface WriterPromptOptions {
	customMarks?: readonly string[]
	blocks?: readonly WriterBlock[]
	writerStyle?: string
	writerConstraints?: string
	reviewRevision?: boolean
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
	sceneId?: string
	trial?: boolean
	reviewInstruction?: string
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

export function parseDraftScenes(rawAssistantText: string): ParsedDraftScenes {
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
				options.prevTailLines ?? 20,
			)
		: []

	return {
		...formatDraft(options, {
			settings: workDoc?.settings,
			targetLanguage: workDoc?.language ?? 'zh-CN',
			paragraphs: selected,
			bible: workId === sampleWorkId ? '' : formatBible(bible),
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

function formatBible(bible: ResolvedBible) {
	const characterSection =
		bible.character.length > 0
			? bible.character
					.map((c) => {
						const aliases =
							c.aliases.length > 0 ? `（别名：${c.aliases.join('、')}）` : ''
						const voiceNotes = c.voice?.notes ? `｜口吻：${c.voice.notes}` : ''
						const personality = c.personality ? `｜性格：${c.personality}` : ''
						return `- \`${c.id}\` ${c.name}${aliases}${personality}${voiceNotes}`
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
		options.reviewRevision
			? '## 本次整章返修\n- 本轮不开放工具。按退回意见修改现稿，保留未涉及的内容。若校验未通过，请在返修结果上校正，重新输出完整 .nvs 正文。'
			: '## 本次整章初稿创作参数',
		`- 目标语言：${targetLanguage}（直接以此语言创作，严禁先写源语言再机翻）`,
		`- 改编强度：${ADAPTATION_LABELS[adaptation] ?? adaptation}`,
		`- 演出密度：${DENSITY_LABELS[density] ?? density}`,
		allCustomMarks.length > 0
			? `- 已登记自定义文本标记：${allCustomMarks.map((m) => `{${m}}…{/${m}}`).join('、')}`
			: '- 已登记自定义文本标记：无',
		!explicit.has('style') && options.writerStyle?.trim()
			? `- 编剧文风偏好：${options.writerStyle.trim()}`
			: null,
		!explicit.has('constraints') && options.writerConstraints?.trim()
			? `- 编剧额外约束：${options.writerConstraints.trim()}`
			: null,
		workRequirements ? `- 作品总体改编要求：${workRequirements}` : null,
		`- 输出方式：直接以纯文本流式输出完整 .nvs 剧本（以 scene <标题> 开头，不要用工具参数包裹，不要加 Markdown 代码围栏，不要手写 #xxxx 行 ID）。`,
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
		options.reviewRevision
			? `请根据审校意见返修${title}，直接输出修正后的完整 .nvs 剧本。`
			: `请为${title}编写完整 .nvs 剧本初稿。`,
		`### 基本要求\n- 目标语言：${targetLanguage}\n- 原文段落范围：${range}（共 ${paragraphIds.length} 段，须按顺序不重不漏全部覆盖）`,
		!explicit.has('bible') && bible,
		!explicit.has('context') &&
			context &&
			`### 上一章（${prevChapterId}）末尾衔接\n${context}`,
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
	return createWriterScriptFinishTurnHook({
		onSteerFix: options.onSteerFix,
		trial: options.trial,
		reviewInstruction: options.reviewInstruction,
		validateAndSaveNvs: async (rawText, signal) => {
			const replaced = applyDraftReplacements(rawText, options.replacements)
			const parsed = parseDraftScenes(replaced)
			const errors: string[] = []
			const warnings: string[] = []
			if (!parsed.scenes.length)
				errors.push('第 1 行：请直接输出以 scene <标题> 开头的完整 .nvs 剧本。')
			let scenes = parsed.scenes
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
					scene.sceneId === options.sceneId
						? (parsed.scenes[0] ?? '')
						: scene.source,
				)
			}
			let covered = 0
			for (const [sceneIndex, sceneText] of scenes.entries()) {
				const sceneLabel = `第 ${sceneIndex + 1} 场`
				const validation = validateSceneScript(sceneText, {
					customMarks: options.customMarks,
				})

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
					if (ids?.length) {
						const end = ids.indexOf(scene.source.to)
						if (ids[covered] !== scene.source.from || end < covered)
							errors.push(
								`${sceneLabel}：原文出处不连续，预期从 ${ids[covered] ?? '章末'} 开始。`,
							)
						covered = end + 1
					}
					for (const line of scene.lines) {
						if (
							options.knownCharacterIds &&
							line.type === 'text' &&
							line.speaker &&
							!options.knownCharacterIds.has(line.speaker)
						) {
							errors.push(
								`${sceneLabel}第 ${line.line} 行：未登记的角色说话人「${line.speaker}」，请改用设定集中已有的标准角色 ID。`,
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
			}

			if (
				options.paragraphIds?.length &&
				covered !== options.paragraphIds.length
			)
				errors.push('章末：原文没有按顺序完整覆盖。')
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
				return { ok: false, errors }
			}

			const chapterDoc = await options.project.readOptional(
				projectFiles.chapter(options.ref),
			)
			const allocatedSceneIds = allocateSceneIds(
				parsed.scenes.length,
				chapterDoc?.sceneIds ?? [],
			)

			const savedPaths: string[] = []
			let latestRevision =
				options.project.store.getChapter(
					options.ref.workId,
					options.ref.chapterId,
				)?.revision ?? 1

			for (const [index, sceneText] of parsed.scenes.entries()) {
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
