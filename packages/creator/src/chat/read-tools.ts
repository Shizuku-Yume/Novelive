import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { ImageContent } from '@earendil-works/pi-ai'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import {
	type AssetRegistry,
	type ProjectScope,
	projectFiles,
} from '@novelive/format/model'
import type { CompiledScene } from '../../../format/src/script/compile'
import { compileEditorScript } from '../../../format/src/script/editing'
import { estimatedInputTokens } from '../agent/input-budget'
import { listAgentRunStages, listAgentRuns, readAgentRun } from '../agent/trace'
import type { Project } from '../project'
import type { SourceIndex, SourceParagraphRow } from '../source-index'
import { existing } from '../synthesis/patch'
import { evidencePage } from './evidence-page'
import type { ReadBible } from './read-tools-bible'

/* Chat read-only tools (spec §4.7). Design rules:
 * - verb_noun names; descriptions say when to use and when not to;
 * - parameters take ids, never large payloads;
 * - output is compact, id-anchored text with a `cursor` for paging;
 * - errors are actionable ("id not found, similar: …").
 * Every tool is read-only and re-callable: the loop may stub older tool
 * results out of the context, so nothing here may have side effects. */

export interface ReadToolsOptions {
	project: Project
	workId: string
	volumeId: string
	sourceIndex: SourceIndex
	/** Read bible entries through the cached helper in read-tools-bible. */
	bible: ReadBible
	/** Whether the chat connection accepts image content; resolved lazily per call. */
	vision?: () => Promise<boolean>
}

const defaultLimit = 20
const maximumLimit = 50

function encodeCursor(offset: number): string {
	return offset.toString(36)
}

function decodeCursor(cursor: string | undefined): number {
	if (cursor === undefined) return 0
	if (!/^[0-9a-z]+$/.test(cursor)) throw new Error(`Invalid cursor "${cursor}"`)
	const offset = Number.parseInt(cursor, 36)
	if (!Number.isSafeInteger(offset))
		throw new Error(`Invalid cursor "${cursor}"`)
	return offset
}

function page<T>(
	items: readonly T[],
	cursor: string | undefined,
	limit: number | undefined,
): { items: T[]; cursor?: string } {
	const start = decodeCursor(cursor)
	const size = Math.min(
		Math.max(1, Math.floor(limit ?? defaultLimit)),
		maximumLimit,
	)
	const slice = items.slice(start, start + size)
	const end = start + slice.length
	return {
		items: slice,
		...(end < items.length ? { cursor: encodeCursor(end) } : {}),
	}
}

export function toolText(text: string) {
	return { content: [{ type: 'text' as const, text }], details: undefined }
}

function toolImage(text: string, image: ImageContent) {
	return {
		content: [{ type: 'text' as const, text }, image],
		details: undefined,
	}
}

/** Actionable "not found" error listing the closest candidates. */
function notFound(
	what: string,
	id: string,
	candidates: readonly string[],
): Error {
	const similar = candidates
		.filter((candidate) => {
			const left = candidate.toLowerCase()
			const right = id.toLowerCase()
			return (
				left.includes(right) ||
				right.includes(left) ||
				left.replaceAll(/[-_]/g, '').includes(right.replaceAll(/[-_]/g, ''))
			)
		})
		.slice(0, 5)
	const hint = similar.length
		? `similar ids: ${similar.join(', ')}`
		: candidates.length
			? `existing ids include: ${candidates.slice(0, 5).join(', ')}${candidates.length > 5 ? `, … (${candidates.length} total)` : ''}`
			: 'no candidates exist yet'
	return new Error(`${what} "${id}" not found — ${hint}`)
}

function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** One-line text, whitespace folded. */
function inline(text: string, limit = 120): string {
	return truncate(text.replace(/\s+/g, ' ').trim(), limit)
}

interface WorkContext {
	volumeId: string
	chapterIds: string[]
	chapterTitles: Map<string, string>
}

async function workContext({
	project,
	workId,
	volumeId,
}: ReadToolsOptions): Promise<WorkContext> {
	const work = await project.read(projectFiles.work(volumeId, workId))
	const chapterTitles = new Map<string, string>()
	await Promise.all(
		work.chapterIds.map(async (chapterId) => {
			const chapter = await existing(() =>
				project.read(projectFiles.chapter({ volumeId, workId, chapterId })),
			)
			if (chapter) chapterTitles.set(chapterId, chapter.title)
		}),
	)
	return { volumeId, chapterIds: work.chapterIds, chapterTitles }
}

async function requireChapter(
	options: ReadToolsOptions,
	chapterId: string,
): Promise<{ volumeId: string; workId: string; chapterId: string }> {
	const { volumeId, workId, project } = options
	const work = await project.read(projectFiles.work(volumeId, workId))
	if (!work.chapterIds.includes(chapterId))
		throw notFound('chapter', chapterId, work.chapterIds)
	return { volumeId, workId, chapterId }
}

async function assetEntries(
	options: ReadToolsOptions,
): Promise<AssetRegistry['entries']> {
	const { project, volumeId, workId } = options
	const entries = new Map<string, AssetRegistry['entries'][number]>()
	for (const scope of [
		{ level: 'series' },
		{ level: 'volume', volumeId },
		{ level: 'work', volumeId, workId },
	] as const satisfies ProjectScope[]) {
		const registry = await existing(() =>
			project.read(projectFiles.assetRegistry(scope)),
		)
		for (const entry of registry?.entries ?? []) entries.set(entry.id, entry)
	}
	return [...entries.values()]
}

/* ---- get_work_overview ---- */

export function getWorkOverviewTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({})
	return {
		name: 'get_work_overview',
		label: 'get_work_overview',
		description:
			'Work structure at a glance: volumes, chapters with production status, flags and asset counts. ' +
			'Call this first when the question is about the work as a whole or when you need chapter ids; ' +
			'do not call it repeatedly within one task — the structure does not change mid-conversation.',
		parameters,
		async execute() {
			const { project, workId } = options
			const context = await workContext(options)
			const rows = project.database
				.prepare(
					`SELECT chapter_id AS chapterId, user_state AS state, flagged, placeholder
					 FROM chapter WHERE work_id = ? ORDER BY ord`,
				)
				.all(workId) as unknown as {
				chapterId: string
				state: string
				flagged: number
				placeholder: number
			}[]
			const byChapter = new Map(rows.map((row) => [row.chapterId, row]))
			const assets = project.database
				.prepare(
					`SELECT status, COUNT(*) AS n FROM asset WHERE work_id = ? GROUP BY status`,
				)
				.all(workId) as unknown as { status: string; n: number }[]
			const workRow = project.database
				.prepare(
					'SELECT status, pause_reason AS pauseReason FROM work WHERE work_id = ?',
				)
				.get(workId) as
				| { status: string; pauseReason: string | null }
				| undefined
			const lines: string[] = []
			lines.push(
				`work ${workId} (${context.chapterIds.length} chapters, production ${workRow?.status ?? 'unknown'}${workRow?.pauseReason ? `, paused: ${workRow.pauseReason}` : ''})`,
			)
			for (const chapterId of context.chapterIds) {
				const row = byChapter.get(chapterId)
				const title = context.chapterTitles.get(chapterId)
				const flags: string[] = []
				if (row?.flagged) flags.push('FLAGGED(needs attention)')
				if (row?.placeholder)
					flags.push(`${row.placeholder} placeholder image(s)`)
				lines.push(
					`- ${chapterId}${title ? ` "${inline(title, 60)}"` : ''}: ${row?.state ?? 'waiting'}${flags.length ? ` — ${flags.join(', ')}` : ''}`,
				)
			}
			if (assets.length)
				lines.push(
					`assets: ${assets.map((row) => `${row.status}×${row.n}`).join(', ')}`,
				)
			lines.push(
				'Use read_script/read_source/search_source with the chapter ids above for content; get_production_issues for failure details.',
			)
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- search_source ---- */

export function searchSourceTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		query: str({ minLength: 1 }),
		chapterId: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
		cursor: opt(str()),
	})
	return {
		name: 'search_source',
		label: 'search_source',
		description:
			'Full-text search over the original novel text of this work. Every whitespace-separated token must appear verbatim in the paragraph. ' +
			'Use it to locate scenes, quotes, names or facts before drawing conclusions; returns paragraph ids for read_source. ' +
			'Do not use it for bible/setting content (use search_bible) or script content (use read_script).',
		parameters,
		async execute(_id, { query, chapterId, limit, cursor }) {
			if (chapterId !== undefined) await requireChapter(options, chapterId)
			const result = options.sourceIndex.search(options.workId, query, {
				...(chapterId !== undefined ? { chapterIds: [chapterId] } : {}),
				...(limit !== undefined ? { limit } : {}),
				...(cursor !== undefined ? { cursor } : {}),
			})
			if (!result.hits.length)
				return toolText(
					`No source paragraphs match ${JSON.stringify(query)}${chapterId ? ` in ${chapterId}` : ''}. Try fewer or shorter tokens; every token must appear verbatim.`,
				)
			const lines = result.hits.map(
				(hit) =>
					`- ${hit.chapterId} ${hit.paragraphId}: ${inline(hit.snippet)}`,
			)
			if (result.cursor)
				lines.push(`more results — call again with cursor "${result.cursor}"`)
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- read_source ---- */

export function readSourceTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: str(),
		from: str({ minLength: 1 }),
		to: str({ minLength: 1 }),
		cursor: opt(str()),
	})
	return {
		name: 'read_source',
		label: 'read_source',
		description:
			'Read an inclusive paragraph range of the original novel text, in document order. ' +
			'Use it after search_source gave you paragraph ids, or to read around a scene. ' +
			'Returns a revision-bound evidence handle and optional cursor; continue with the same range and cursor.',
		parameters,
		async execute(_id, { chapterId, from, to, cursor }) {
			await requireChapter(options, chapterId)
			let rows: SourceParagraphRow[]
			try {
				rows = options.sourceIndex.read(options.workId, chapterId, from, to)
			} catch (error) {
				const chapter = await options.project.read(
					projectFiles.chapter({
						volumeId: options.volumeId,
						workId: options.workId,
						chapterId,
					}),
				)
				if (
					error instanceof Error &&
					/not found|out of order/.test(error.message)
				)
					throw notFound(
						'paragraph range',
						`${from}–${to}`,
						chapter.paragraphIds,
					)
				throw error
			}
			return evidencePage(
				'source',
				[options.workId, chapterId, from, to],
				rows.map((row) => `${row.paragraphId}: ${row.text}`).join('\n\n'),
				cursor,
			)
		},
	}
}

/* ---- read_script ---- */

export function readScriptTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: str(),
		sceneId: opt(str()),
		cursor: opt(str()),
	})
	return {
		name: 'read_script',
		label: 'read_script',
		description:
			'Read the adapted scene script (NVS) of a chapter: scene list with source coverage, or the lines of one scene when sceneId is given. ' +
			'Returns a revision-bound evidence handle and optional cursor; continue with the same arguments and cursor. ' +
			'Use it to locate the scene covering a source paragraph, to quote exact lines, or before propose_rewrite_scene. ' +
			'Do not use it for the original novel text (use read_source).',
		parameters,
		async execute(_id, { chapterId, sceneId, cursor }) {
			const { project } = options
			const ref = await requireChapter(options, chapterId)
			const chapter = await project.read(projectFiles.chapter(ref))
			if (sceneId === undefined) {
				if (!chapter.sceneIds.length)
					return evidencePage(
						'script',
						[options.workId, chapterId],
						`Chapter ${chapterId} has no script yet; no scenes are recorded.`,
						cursor,
					)
				const scripts = await Promise.all(
					chapter.sceneIds.map(async (id) => ({
						sceneId: id,
						nvs: (await project.readFile(projectFiles.scene(ref, id))).toString(
							'utf8',
						),
					})),
				)
				let scenes: CompiledScene[] = []
				let compileError: string | undefined
				try {
					scenes = compileEditorScript(scripts, {
						assets: [],
						speakers: [],
						customMarks: [],
						paragraphIds: chapter.paragraphIds,
					})
				} catch (error) {
					// A broken chapter script still lists its scenes from the raw files;
					// the compile failure itself is actionable information for the creator.
					compileError = error instanceof Error ? error.message : String(error)
				}
				const lines = scripts.map(({ sceneId: id }, index) => {
					const compiled = scenes[index]
					const title = compiled?.scene.title
					const source = compiled?.scene.source
					const count =
						compiled?.scene.lines.filter((line) => line.type !== 'action')
							.length ?? 0
					return `- ${id} (scene ${index + 1})${title ? ` "${inline(title, 60)}"` : ''}: source ${source?.from ?? '?'}–${source?.to ?? '?'}, ${count} lines`
				})
				return evidencePage(
					'script',
					[options.workId, chapterId],
					[
						`Chapter ${chapterId} scripts (${chapter.sceneIds.length} scenes):`,
						...lines,
						...(compileError
							? [
									`[the chapter script does not compile cleanly: ${inline(compileError, 160)} — scene ranges above may be inaccurate]`,
								]
							: []),
						'Call again with a sceneId to read the scene lines.',
					].join('\n'),
					cursor,
				)
			}
			if (!chapter.sceneIds.includes(sceneId))
				throw notFound('scene', sceneId, chapter.sceneIds)
			const nvs = (
				await project.readFile(projectFiles.scene(ref, sceneId))
			).toString('utf8')
			return evidencePage(
				'script',
				[options.workId, chapterId, sceneId],
				nvs
					.replace(/\r\n?/g, '\n')
					.split('\n')
					.map((line, index) => `${index + 1}: ${line}`)
					.join('\n'),
				cursor,
			)
		},
	}
}

/* ---- search_bible ---- */

export function searchBibleTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		query: str({ minLength: 1 }),
		kind: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
		cursor: opt(str()),
	})
	return {
		name: 'search_bible',
		label: 'search_bible',
		description:
			'Search bible entries (characters, locations, glossary, timeline, foreshadowing, styles, relations) by name, alias or text. ' +
			'Use it to find entry ids before read_bible_entry, or to check what the adaptation knows about a name. ' +
			'Do not use it for original-text facts (use search_source).',
		parameters,
		async execute(_id, { query, kind, limit, cursor }) {
			const entries = await options.bible.entries(options)
			const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
			const hits = entries.filter((entry) => {
				if (kind !== undefined && entry.kind !== kind) return false
				const haystack =
					`${entry.id} ${entry.name} ${entry.aliases.join(' ')} ${entry.text}`.toLowerCase()
				return tokens.every((token) => haystack.includes(token))
			})
			if (!hits.length)
				return toolText(
					`No bible entries match ${JSON.stringify(query)}${kind ? ` of kind ${kind}` : ''}. The synthesis may not know it yet — check the source text with search_source.`,
				)
			const start = decodeCursor(cursor)
			const { items } = page(hits, cursor, limit)
			const render = (lines: string[]) => {
				const end = start + lines.length
				return [
					...(end < hits.length
						? [`more results — call again with cursor "${encodeCursor(end)}"`]
						: []),
					...lines,
					'Use read_bible_entry with the ids above for full detail.',
				].join('\n')
			}
			const fits = (text: string) =>
				Buffer.byteLength(text, 'utf8') <= 4096 &&
				estimatedInputTokens(text) <= 1024
			const lines: string[] = []
			for (const entry of items) {
				const id = `- ${entry.kind}/${entry.id}`
				const line = `${id} "${inline(entry.name, 40)}" [${entry.status}]: ${inline(entry.text, 100)}`
				if (fits(render([...lines, line]))) lines.push(line)
				else if (lines.length) break
				else if (fits(render([id]))) lines.push(id)
				else throw new Error('Bible entry ID exceeds the search page size.')
			}
			return toolText(render(lines))
		},
	}
}

/* ---- read_bible_entry ---- */

export function readBibleEntryTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		kind: str({ minLength: 1 }),
		entryId: str({ minLength: 1 }),
		cursor: opt(str()),
	})
	return {
		name: 'read_bible_entry',
		label: 'read_bible_entry',
		description:
			'Read one bible entry in full: description, aliases, voice samples, visual anchors, relations, evidence paragraph ids. ' +
			'Use it after search_bible or when a tool result references an entry id. ' +
			'Returns a revision-bound evidence handle and optional cursor; continue with the same kind, entry id and cursor. ' +
			'kinds: character, location, relation, timeline, foreshadowing, style, glossary.',
		parameters,
		async execute(_id, { kind, entryId, cursor }) {
			const entries = await options.bible.entries(options)
			const entry = entries.find(
				(item) => item.kind === kind && item.id === entryId,
			)
			if (!entry) {
				const candidates = entries
					.filter((item) => kind === undefined || item.kind === kind)
					.map((item) => `${item.kind}/${item.id}`)
				throw notFound(`bible entry`, `${kind}/${entryId}`, candidates)
			}
			return evidencePage(
				'bible',
				[options.workId, 'series', kind, entryId],
				entry.full,
				cursor,
			)
		},
	}
}

/* ---- list_assets ---- */

export function listAssetsTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		type: opt(str()),
		cursor: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
	})
	return {
		name: 'list_assets',
		label: 'list_assets',
		description:
			'List registered art assets (characters, locations, cg, expressions, variants) with draw status. ' +
			'Use it to see what art exists, what is still pending or placeholder, and to get asset ids for view_asset or propose_redraw_image. ' +
			'Filter with type when the list is long.',
		parameters,
		async execute(_id, { type, cursor, limit }) {
			const entries = await assetEntries(options)
			const filtered =
				type === undefined
					? entries
					: entries.filter((entry) => entry.type === type)
			if (!filtered.length)
				return toolText(
					type === undefined
						? 'No art assets are registered yet — production has not staged any chapter.'
						: `No assets of type "${type}". Types present: ${[...new Set(entries.map((entry) => entry.type))].join(', ') || 'none'}.`,
				)
			const { items, cursor: next } = page(filtered, cursor, limit)
			const lines = items.map(
				(entry) =>
					`- ${entry.id} (${entry.type}, ${entry.status}${entry.mattingUnavailableIssue ? ', matting unavailable' : ''})${entry.aliases.length ? ` aka ${entry.aliases.join('/')}` : ''}`,
			)
			if (next) lines.push(`more assets — call again with cursor "${next}"`)
			lines.push('Use view_asset with an asset id to look at the image.')
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- view_asset ---- */

export function viewAssetTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({ assetId: str({ minLength: 1 }) })
	return {
		name: 'view_asset',
		label: 'view_asset',
		description:
			'Look at one drawn art asset image. When the connection supports images the picture is attached to the result — use it to judge likeness, style or quality before proposing a redraw. ' +
			'When the result says the connection cannot see images, never describe the visual content: work from textual evidence only. ' +
			'Use list_assets first to find asset ids.',
		parameters,
		async execute(_id, { assetId }) {
			const entries = await assetEntries(options)
			const entry = entries.find((item) => item.id === assetId)
			if (!entry)
				throw notFound(
					'asset',
					assetId,
					entries.map((item) => item.id),
				)
			if (entry.status === 'pending')
				return toolText(
					`Asset ${assetId} (${entry.type}) has not been drawn yet — there is no image to look at. You may propose propose_redraw_image only after a first version exists.`,
				)
			const meta = `asset ${assetId} (${entry.type}, ${entry.status})${entry.aliases.length ? ` aka ${entry.aliases.join('/')}` : ''}: ${entry.path}`
			const vision = (await options.vision?.()) === true
			if (!vision)
				return toolText(
					`${meta}\n[this connection cannot see images — do not describe what the image looks like; propose changes from textual evidence only]`,
				)
			let bytes: Buffer
			try {
				bytes = await options.project.readFile(entry.path)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT')
					return toolText(
						`${meta}\n[image file missing on disk — the asset is registered but its file is gone; propose_redraw_image can regenerate it]`,
					)
				throw error
			}
			const mime = entry.path.endsWith('.png')
				? 'image/png'
				: entry.path.endsWith('.webp')
					? 'image/webp'
					: entry.path.endsWith('.jpg') || entry.path.endsWith('.jpeg')
						? 'image/jpeg'
						: 'image/png'
			const image: ImageContent = {
				type: 'image',
				data: bytes.toString('base64'),
				mimeType: mime,
			}
			return toolImage(
				`${meta}\n[image attached — look at it before judging]`,
				image,
			)
		},
	}
}

/* ---- get_production_issues ---- */

export function getProductionIssuesTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({})
	return {
		name: 'get_production_issues',
		label: 'get_production_issues',
		description:
			'Current production problems: chapters flagged as needing attention with their failure kind, placeholder/failed/stale assets, and interrupted runs. ' +
			'Use it when the creator asks why production stopped, what failed, or what needs attention. ' +
			'Do not use it for chapter content questions.',
		parameters,
		async execute() {
			const { project, workId } = options
			const lines: string[] = []
			const chapters = project.database
				.prepare(
					`SELECT c.chapter_id AS chapterId, c.flagged, c.placeholder, c.user_state AS state,
						t.status AS taskStatus, t.task_id AS taskId
					 FROM chapter c JOIN task t ON t.work_id = c.work_id AND t.kind = 'chapter' AND t.ref_id = c.chapter_id
					 WHERE c.work_id = ? AND (c.flagged = 1 OR c.placeholder > 0 OR t.status IN ('needs_attention','interrupted'))
					 ORDER BY c.ord`,
				)
				.all(workId) as unknown as {
				chapterId: string
				flagged: number
				placeholder: number
				state: string
				taskStatus: string
				taskId: string
			}[]
			for (const row of chapters) {
				const failure = project.database
					.prepare(
						`SELECT r.error_type AS errorType, r.error_message AS errorMessage,
							json_extract(r.meta, '$.errorKind') AS errorKind
						 FROM run r JOIN task t ON t.task_id = json_extract(r.meta, '$.taskId')
						 WHERE r.status = 'needs_attention' AND (t.task_id = ? OR t.task_id IN (SELECT depends_on FROM task_dep WHERE task_id = ?))
						 ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
					)
					.get(row.taskId, row.taskId) as
					| {
							errorType: string | null
							errorMessage: string | null
							errorKind: string | null
					  }
					| undefined
				const parts = [`- ${row.chapterId}: ${row.taskStatus}`]
				if (failure?.errorKind || failure?.errorType)
					parts.push(
						`failure ${String(failure.errorKind ?? failure.errorType)}`,
					)
				if (failure?.errorMessage)
					parts.push(`— ${inline(failure.errorMessage, 140)}`)
				if (row.placeholder)
					parts.push(`(${row.placeholder} placeholder image(s))`)
				lines.push(parts.join(' '))
			}
			const assets = project.database
				.prepare(
					`SELECT asset_key AS assetKey, status FROM asset
					 WHERE work_id = ? AND status IN ('placeholder', 'failed', 'stale') ORDER BY asset_key`,
				)
				.all(workId) as unknown as { assetKey: string; status: string }[]
			for (const asset of assets)
				lines.push(`- asset ${asset.assetKey}: ${asset.status}`)
			if (!lines.length)
				return toolText(
					'No production issues right now: no flagged chapters, no placeholder or failed assets. Check get_work_overview for overall progress.',
				)
			lines.push(
				'read_trace can show the agent runs behind a chapter failure; propose_redo_chapter / propose_redraw_image are the fix proposals.',
			)
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- read_rules ---- */

export function readRulesTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({ chapterId: opt(str()) })
	return {
		name: 'read_rules',
		label: 'read_rules',
		description:
			'Read the standing rules of this work: adaptation notes (requirements), work-wide rules, and per-chapter rules. ' +
			'Use it before proposing rule changes or when the creator asks what the adaptation currently follows. ' +
			'Pass chapterId to see that chapter’s own rules as well.',
		parameters,
		async execute(_id, { chapterId }) {
			const { project, volumeId, workId } = options
			const work = await project.read(projectFiles.work(volumeId, workId))
			const lines: string[] = []
			if (work.settings.requirements.trim())
				lines.push(`adaptation notes: ${work.settings.requirements.trim()}`)
			if (work.settings.rules.length) {
				lines.push('work rules:')
				for (const [index, rule] of work.settings.rules.entries())
					lines.push(`- work rule ${index + 1}: ${rule}`)
			} else lines.push('work rules: (none yet)')
			const chapters = Object.keys(work.settings.chapterRules).filter(
				(id) => work.settings.chapterRules[id]?.length,
			)
			if (chapterId !== undefined) {
				await requireChapter(options, chapterId)
				const rules = work.settings.chapterRules[chapterId] ?? []
				lines.push(
					rules.length
						? `chapter ${chapterId} rules:`
						: `chapter ${chapterId} has no chapter-specific rules.`,
				)
				for (const [index, rule] of rules.entries())
					lines.push(`- chapter rule ${index + 1}: ${rule}`)
			} else if (chapters.length) {
				lines.push(
					`chapters with their own rules: ${chapters.join(', ')} — pass chapterId to read them.`,
				)
			}
			lines.push(
				'propose_rule adds a rule after creator approval; diff_versions shows how rules changed over time.',
			)
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- diff_versions ---- */

export function diffVersionsTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: opt(str()),
		cursor: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
	})
	return {
		name: 'diff_versions',
		label: 'diff_versions',
		description:
			'Show the edit history of this work — what changed, when, and by whom (creator, agent, undo): line edits, rule changes, mark decisions, image regenerations. ' +
			'Use it when the creator asks what changed recently or why a scene reads differently. ' +
			'Each entry carries before/after content; page with the cursor.',
		parameters,
		async execute(_id, { chapterId, cursor, limit }) {
			const { project, workId } = options
			if (chapterId !== undefined) await requireChapter(options, chapterId)
			const rows = project.database
				.prepare(
					`SELECT history_id AS id, at, origin, kind, chapter_id AS chapterId, scene_id AS sceneId,
						line_id AS lineId, asset_id AS assetId, previous, next FROM history
					 WHERE work_id = ? ${chapterId === undefined ? '' : 'AND chapter_id = ?'}
					 ORDER BY at DESC, rowid DESC`,
				)
				.all(
					...(chapterId === undefined ? [workId] : [workId, chapterId]),
				) as unknown as {
				id: string
				at: number
				origin: string
				kind: string
				chapterId: string | null
				sceneId: string | null
				lineId: string | null
				assetId: string | null
				previous: string | null
				next: string | null
			}[]
			if (!rows.length)
				return toolText(
					`No edit history${chapterId ? ` for ${chapterId}` : ''} yet — nothing has been edited since import.`,
				)
			const { items, cursor: next } = page(rows, cursor, limit)
			const lines = items.map((row) => {
				const when = new Date(Number(row.at))
					.toISOString()
					.slice(0, 16)
					.replace('T', ' ')
				const where = [
					row.chapterId,
					row.sceneId ? `scene ${row.sceneId}` : null,
					row.lineId ? `line #${row.lineId}` : null,
					row.assetId ? `asset ${row.assetId}` : null,
				]
					.filter(Boolean)
					.join(' ')
				const parse = (raw: string | null): string => {
					if (raw === null) return '∅'
					try {
						const value = JSON.parse(raw) as unknown
						if (typeof value === 'string') return inline(value, 100)
						return inline(JSON.stringify(value), 100)
					} catch {
						return inline(raw, 100)
					}
				}
				return `- [${when}] ${row.kind} by ${row.origin}${where ? ` @ ${where}` : ''}: ${parse(row.previous)} → ${parse(row.next)}`
			})
			if (next) lines.push(`more entries — call again with cursor "${next}"`)
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- read_trace ---- */

export function readTraceTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: opt(str()),
		stage: opt(str()),
		workflowId: opt(str()),
		runId: opt(str()),
		cursor: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
	})
	return {
		name: 'read_trace',
		label: 'read_trace',
		description:
			'Read agent run records: which prompt version ran for a chapter/stage, its turns, tool calls, token usage, and outcome (ok/partial/escalated/interrupted). ' +
			'Use it to explain what production actually did — why a scene turned out the way it did, what a failure cost, which tools were called. ' +
			'Pass runId for event detail or workflowId to find related runs across stages. Use the returned cursor to continue either list. Not for content questions (use read_script/read_source).',
		parameters,
		async execute(_id, { chapterId, stage, workflowId, runId, cursor, limit }) {
			const { project, workId } = options
			const db = project.database
			if (runId !== undefined) {
				// The run list prints 8-char prefixes, so the model quotes prefixes
				// back: exact match first, then a prefix lookup. One collision is
				// one too many — the error names the colliding ids so the model can
				// re-ask with a longer prefix or the full id.
				let detail = readAgentRun(db, workId, runId)
				if (!detail) {
					// Kernel and kernel-recorded runs write agent_run rows, so the single selected
					// column is always a string (same row-typing convention as trace.ts).
					const rows = db
						.prepare(
							'SELECT run_id FROM agent_run WHERE work_id = ? AND run_id LIKE ? ORDER BY started_at DESC',
						)
						.all(workId, `${runId}%`) as { run_id: string }[]
					const matches = rows.map((row) => row.run_id)
					if (matches.length === 1)
						detail = readAgentRun(db, workId, matches[0])
					else if (matches.length > 1)
						throw new Error(
							`run id prefix "${runId}" is ambiguous: ${matches
								.slice(0, 5)
								.join(
									', ',
								)}${matches.length > 5 ? `, … (${matches.length} matches)` : ''} — pass more characters of the id`,
						)
				}
				if (!detail) {
					const recent = listAgentRuns(db, { workId, pageSize: 5 }).runs.map(
						(run) => run.runId,
					)
					throw notFound('agent run', runId, recent)
				}
				const { summary, stats, events } = detail
				const lines = [
					`run ${summary.runId} (${summary.stage}${summary.chapterId ? ` ${summary.chapterId}` : ''}${summary.sceneId ? ` scene ${summary.sceneId}` : ''}${summary.assetId ? ` asset ${summary.assetId}` : ''})`,
					`workflow ${summary.workflowId}${summary.parentRunId ? `, parent ${summary.parentRunId}` : ''}${summary.reusedFromRunId ? `, reused from ${summary.reusedFromRunId}` : ''}`,
					`prompt ${summary.promptId}@${summary.promptVersion}, role ${summary.role}, model ${summary.model}, status ${summary.status}${summary.reason ? ` — ${inline(summary.reason, 120)}` : ''}`,
					`turns ${stats.turns}, tool calls ${stats.toolCalls}, verify rejections ${stats.verifyRejections}${stats.retries ? `, retries ${stats.retries}` : ''}${stats.compactions ? `, compactions ${stats.compactions}` : ''}${summary.unresolvedCount ? `, unresolved items ${summary.unresolvedCount}` : ''}`,
				]
				if (summary.usage)
					lines.push(
						`usage: in ${summary.usage.input}, out ${summary.usage.output}, cache read ${summary.usage.cacheRead}, cache write ${summary.usage.cacheWrite}`,
					)
				const { items, cursor: next } = page(
					events,
					cursor,
					limit ?? maximumLimit,
				)
				for (const event of items) {
					const payload = event.payload as Record<string, unknown>
					let detailText = ''
					if (event.kind === 'request')
						detailText = `turn ${payload.turn ?? '?'} in ${payload.input ?? '?'}, out ${payload.output ?? '?'}, cache ${payload.cacheRead ?? 0}/${payload.cacheWrite ?? 0}${payload.stopReason ? ` (${String(payload.stopReason)})` : ''}`
					else if (event.kind === 'model_attempt')
						detailText = `attempt ${payload.attempt}: ${payload.status}${payload.httpStatus ? ` (HTTP ${payload.httpStatus})` : ''}${payload.firstTokenMs != null ? `, first token ${payload.firstTokenMs}ms` : ''}`
					else if (event.kind === 'cache')
						detailText = `${payload.decision}: ${payload.reason}`
					else if (event.kind === 'tool_call')
						detailText = `${String(payload.tool ?? '?')}(${inline(String(payload.args ?? ''), 80)})`
					else if (event.kind === 'tool_result')
						detailText = `${String(payload.tool ?? '')}${payload.isError ? ' ERROR' : ''}${typeof payload.durationMs === 'number' ? ` ${Math.round(payload.durationMs)}ms` : ''}`
					else if (event.kind === 'verify') {
						const rejected = Array.isArray(payload.rejected)
							? payload.rejected
							: []
						detailText = rejected.length
							? `rejected: ${rejected
									.slice(0, 3)
									.map((item) =>
										inline(
											String((item as { reason?: unknown }).reason ?? ''),
											60,
										),
									)
									.join('; ')}`
							: 'all items accepted'
					} else if (event.kind === 'budget')
						detailText = `${payload.remaining ?? '?'} turns remaining`
					else if (event.kind === 'retry')
						detailText = `attempt ${payload.attempt ?? '?'}: ${inline(String(payload.reason ?? ''), 80)}`
					else if (event.kind === 'compact' || event.kind === 'error')
						detailText = inline(
							String(payload.reason ?? payload.message ?? ''),
							100,
						)
					lines.push(`  ${event.seq}. ${event.kind} ${detailText}`.trimEnd())
				}
				if (next) lines.push(`  more events — call again with cursor "${next}"`)
				return toolText(lines.join('\n'))
			}
			if (chapterId !== undefined) await requireChapter(options, chapterId)
			// The cursor encodes the page index directly: run pages are small and
			// the model only ever pages forward, so offset math would add nothing.
			const pageIndex = decodeCursor(cursor)
			const pageSize = Math.max(
				1,
				Math.min(limit ?? defaultLimit, maximumLimit),
			)
			const result = listAgentRuns(db, {
				workId,
				...(chapterId !== undefined ? { chapterId } : {}),
				...(stage !== undefined ? { stage } : {}),
				...(workflowId !== undefined ? { workflowId } : {}),
				page: pageIndex,
				pageSize,
			})
			if (!result.runs.length) {
				if (pageIndex > 0)
					return toolText('No more runs — the earlier page was the last one.')
				const stages = listAgentRunStages(db, workId)
				return toolText(
					`No agent runs recorded${chapterId ? ` for ${chapterId}` : ''}${stage ? ` at stage ${stage}` : ''}.` +
						(stages.length
							? ` Stages present in this work: ${stages.join(', ')}.`
							: ' Runs appear once production has run a stage with the new journal; older runs have no trace.'),
				)
			}
			const lines = result.runs.map((run) => {
				const when = new Date(run.startedAt)
					.toISOString()
					.slice(0, 16)
					.replace('T', ' ')
				const duration = run.endedAt
					? ` ${Math.round((run.endedAt - run.startedAt) / 1000)}s`
					: ''
				const where = [
					run.chapterId,
					run.sceneId ? `scene ${run.sceneId}` : null,
					run.assetId ? `asset ${run.assetId}` : null,
				]
					.filter(Boolean)
					.join(' ')
				return `- [${when}${duration}] ${run.runId.slice(0, 8)} ${run.stage}${where ? ` ${where}` : ''}: ${run.promptId}@${run.promptVersion} on ${run.model} → ${run.status}${run.reason ? ` (${inline(run.reason, 80)})` : ''}`
			})
			if (result.hasMore)
				lines.push(
					`more runs (${result.total} total) — call again with cursor "${encodeCursor(pageIndex + 1)}"`,
				)
			lines.push(
				'Pass a runId for event detail — the 8-char prefix above is enough unless several runs share it.',
			)
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- assembly ---- */

export function readTools(options: ReadToolsOptions): AgentTool[] {
	return [
		getWorkOverviewTool(options),
		searchSourceTool(options),
		readSourceTool(options),
		readScriptTool(options),
		searchBibleTool(options),
		readBibleEntryTool(options),
		listAssetsTool(options),
		viewAssetTool(options),
		getProductionIssuesTool(options),
		readRulesTool(options),
		diffVersionsTool(options),
		readTraceTool(options),
	]
}
