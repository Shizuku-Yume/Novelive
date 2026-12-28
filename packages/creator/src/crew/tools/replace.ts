import { randomBytes } from 'node:crypto'
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema'
import { type ProjectScope, projectFiles } from '@novelive/format/model'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
	sanitizeUserFacingError,
} from '../../agent-runtime'
import { chapterDisplayLabel, scriptLabeler } from '../../domain/assets'
import {
	type BibleCollectionName,
	bibleEditLockKeys,
	type ManualBibleEditInput,
	prepareManualBibleEdits,
	resolveInheritedBible,
} from '../../domain/bible'
import { commitDomainWrite } from '../../domain/project'
import {
	chapterLockKey,
	prepareSceneReplacement,
	type ReadChapterScriptsScene,
	readChapterScripts,
	scriptChange,
} from '../../domain/script'
import { COLLECTION_LABELS } from './bible/constants'
import type { ScriptToolsContext } from './script'

const place = (description: string) =>
	opt(
		obj(
			{
				chapterId: str({ minLength: 1 }),
				sceneId: opt(
					str({
						minLength: 1,
						description: '场景编号；只填句子编号时在本章内唯一定位。',
					}),
				),
				lineId: opt(
					str({ description: '句子编号，如 #a1b2；不填就是这一场开头。' }),
				),
			},
			{ description },
		),
	)
type Place = { chapterId: string; sceneId?: string; lineId?: string }

const schema = obj({
	find: str({ minLength: 1, description: '现在的写法，逐字匹配。' }),
	replace: str({ description: '换成的写法；填空字符串就是删掉。' }),
	chapterIds: opt(
		arr(str({ minLength: 1 }), {
			description: '只换这几章；不填就是全书。',
		}),
	),
	from: place('从这里开始换（含这一句）。'),
	before: place('换到这里为止（不含这一句），比如报出真名的那句。'),
	bible: opt(
		bool({ description: '设定集里也一起换，默认换；只改台词时填 false。' }),
	),
})

export interface TextReplaceDetails {
	find: string
	replace: string
	hits: number
	count: number
	remembered: boolean
	publicationWarnings?: string[]
	pendingMaterialization?: {
		chapterIds: string[]
		bible: boolean
		fileCount: number
		message: string
	}
	chapterIds: string[]
	chapters: { chapterId: string; title: string; count: number }[]
	entries: { collection: string; name: string }[]
	proposalId?: string
	errorMessage?: string
}

// 编号、出处、原文引文和文件路径不是给人看的称呼，不能跟着改。
const FIXED_KEY =
	/(?:^|[a-z])(?:Ids?|Chapter)$|^(?:id|from|to|path|original|originalName|quote|aliases|sources?|status|evidence|citations?)$/

const LINE =
	/^((?:@caption\s+)|(?:[\w-]*(?:\s+\(inner\))?))(\s+as\s+[^:]+)?(:?)(.*?)(\s+#[\da-f]{4})?$/

/** 字母写成的名字按整词换，不碰 Remember 里的 Rem。 */
function matcher(find: string) {
	const word = /[\p{Script=Latin}\d]/u
	const text = find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	return new RegExp(
		`${word.test(find[0]) ? '(?<![\\p{Script=Latin}\\d])' : ''}${text}${word.test(find.at(-1) ?? '') ? '(?![\\p{Script=Latin}\\d])' : ''}`,
		'gu',
	)
}

/**
 * 只换场名、显示名、台词和旁白，不动说话人编号与演出指令。
 * 名牌默认显示设定里的名字：设定不跟着改时，给他的台词写上换过的显示名。
 */
function replaceInScene(
	source: string,
	swap: (text: string) => string,
	names: ReadonlyMap<string, string>,
	[from, to]: readonly [number, number],
) {
	return source
		.split(/(\r\n?|\n)/)
		.map((line, index) => {
			// 偶数位是解析器对应的行，奇数位原样保留每一处换行符。
			if (index % 2 || index / 2 < from || index / 2 >= to) return line
			const [, prefix, title] = /^(scene[ \t]+)(.+)$/.exec(line) ?? []
			if (title) return prefix + swap(title)
			if (/^\s*$|^source\s|^@(?!caption\b)/.test(line)) return line
			const [, head, alias = '', colon, body, id = ''] = LINE.exec(line) ?? []
			if (head === undefined || (!colon && !head.startsWith('@'))) return line
			const name = names.get(head.replace(/\s+\(inner\)$/, ''))
			const current = alias ? alias.replace(/^\s+as\s+/, '') : name
			const changed = current && swap(current)
			const shown =
				changed === current
					? alias
					: changed === name || !changed
						? ''
						: ` as ${changed}`
			return `${head}${shown}${colon}${swap(body)}${id}`
		})
		.join('')
}

/** 卡片里只摆改动前后几个字，一眼看出换了什么。 */
function excerpt(text: string, at: number, length: number) {
	const from = Math.max(at - 10, 0)
	const to = at + length + 14
	return `${from ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`
}

function replaceInEntry<T>(
	value: T,
	swap: (text: string) => string,
	remember = false,
): T {
	if (typeof value === 'string') return swap(value) as T
	if (Array.isArray(value))
		return value.map((item) => replaceInEntry(item, swap)) as T
	if (value && typeof value === 'object')
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				FIXED_KEY.test(key) ||
				(remember && (key === 'written' || key === 'translated'))
					? item
					: replaceInEntry(item, swap),
			]),
		) as T
	return value
}

function locate(
	scenes: readonly ReadChapterScriptsScene[],
	at: Place,
): [number, number] {
	if (at.sceneId === undefined && at.lineId === undefined) return [0, 0]
	const id = at.lineId?.replace(/^#/, '')
	let found: [number, number] | undefined
	for (const [i, scene] of scenes.entries()) {
		if (at.sceneId !== undefined && at.sceneId !== scene.sceneId) continue
		if (id === undefined) return [i, 0]
		for (const parsed of scene.parsed)
			for (const line of parsed.lines) {
				if (line.type === 'action' || line.id !== id) continue
				if (found)
					throw new Error('句子编号不唯一，请填写准确的场景和句子编号。')
				found = [i, line.line - 1]
			}
	}
	if (!found) throw new Error('起止位置找不到，请先读这一章，填现稿里的编号。')
	return found
}

function summaryOf(
	details: TextReplaceDetails,
	glossary = '已记入术语表，之后写的章节也照新写法',
) {
	const { find, replace, hits, chapters, entries, remembered } = details
	if (find === replace) return `新旧写法相同，匹配 ${hits} 处，没有改动。`
	if (!chapters.length && !entries.length && !remembered)
		return `在指定范围内没有找到「${find}」，没有改动。`
	return [
		...(details.pendingMaterialization
			? [details.pendingMaterialization.message]
			: []),
		...chapters.map((c) => `${c.title} ${c.count} 处`),
		...(entries.length ? [`设定集 ${entries.length} 条`] : []),
		...(remembered
			? [details.pendingMaterialization?.bible ? '术语表待恢复' : glossary]
			: []),
		...(details.publicationWarnings?.map((w) => `游玩仍为旧版：${w}`) ?? []),
	].join('，')
}

export function createTextReplaceTool(ctx: ScriptToolsContext) {
	const { project, workId, volumeId } = ctx
	return defineCrewTool<typeof schema, TextReplaceDetails>({
		name: 'text_replace',
		label: '全书替换文字',
		description:
			'把一个称呼、人名、地名、译名或用词在剧本和设定集里统一换成另一个，直接生效，不重写章节。改名、统一译名时用这个，不要逐句改，也不要派重写。原文不受影响。同一个人有几种叫法时，每种叫法各换一次。只改一段剧情里的称呼（真名揭晓前用外号、即位后改称陛下）时填 chapterIds、from 或 before，人物名牌会一起换，设定集不动。',
		parameters: schema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			signal?.throwIfAborted()
			const { find, replace, from, before: until } = params
			const pattern = matcher(find)
			let hits = 0
			const swap = (text: string) =>
				text.replace(pattern, () => {
					hits++
					return replace
				})
			const all = project.store.listChapters(workId)
			const revision = project.store.getWork(workId)?.revision
			const order = (id: string) => {
				const i = all.findIndex((c) => c.chapterId === id)
				if (i < 0) throw new Error(`没有「${id}」这一章。`)
				return i
			}
			const first = from ? order(from.chapterId) : 0
			const last = until ? order(until.chapterId) : all.length
			if (first > last) throw new Error('起点不能晚于终点。')
			const only = params.chapterIds && new Set(params.chapterIds.map(order))
			if (only?.size === 0) throw new Error('请至少选择一章。')
			const partial = !!only || !!from || !!until
			const editBible = !partial && params.bible !== false
			const target = { volumeId, workId }
			const work = await project.read(projectFiles.work(volumeId, workId))
			const customMarks = Object.keys(work.settings.customMarks ?? {})
			const bible = await resolveInheritedBible(project, {
				level: 'work',
				...target,
			})
			const names = new Map<string, string>()
			if (!editBible)
				for (const { id, name } of bible.character) names.set(id, name)
			const label = scriptLabeler(project, workId)
			const chapters: TextReplaceDetails['chapters'] = []
			const before: string[] = [],
				after: string[] = []
			const files = new Map<string, string>()
			const sceneRecords = new Map<
				string,
				{ chapterId: string; record: () => void }
			>()
			const locks: string[] = []
			const selected = (index: number) =>
				index >= first && index <= last && (!only || only.has(index))
			for (const [index, chapter] of all.entries()) {
				const opensHere = from && index === first
				const closesHere = until && index === last
				if (!selected(index) && !opensHere && !closesHere) continue
				signal?.throwIfAborted()
				if (chapter.volumeId !== volumeId)
					throw new Error('章节所属卷已变更，请刷新后重试。')
				const ref = { ...target, chapterId: chapter.chapterId }
				locks.push(chapterLockKey(workId, chapter.chapterId))
				const { scenes } = await readChapterScripts(project, ref)
				const opens = opensHere ? locate(scenes, from) : [0, 0]
				const closes = closesHere ? locate(scenes, until) : [scenes.length, 0]
				if (
					opens[0] > closes[0] ||
					(opens[0] === closes[0] && opens[1] > closes[1])
				)
					throw new Error('起点不能晚于终点。')
				if (!selected(index)) continue
				let count = 0
				for (const [i, { sceneId, source }] of scenes.entries()) {
					if (i < opens[0] || i > closes[0]) continue
					const start = hits
					const next = replaceInScene(source, swap, names, [
						i === opens[0] ? opens[1] : 0,
						i === closes[0] ? closes[1] : Number.POSITIVE_INFINITY,
					])
					if (next === source || find === replace) continue
					const scene = prepareSceneReplacement(project, {
						ref,
						sceneId,
						source: next,
						previousSource: source,
						actor: ctx.role,
						customMarks,
					})
					files.set(scene.path, next)
					sceneRecords.set(scene.path, {
						chapterId: chapter.chapterId,
						record: scene.record,
					})
					count += hits - start
					const old = source.split(/\r\n?|\n/)
					for (const [i, line] of next.split(/\r\n?|\n/).entries()) {
						if (line === old[i] || before.length >= 4) continue
						const change = scriptChange(old[i], line, label)
						if (change.before === change.after) continue
						const at = Math.max(change.before.search(pattern), 0)
						before.push(excerpt(change.before, at, find.length))
						after.push(excerpt(change.after, at, replace.length))
					}
				}
				if (count)
					chapters.push({
						chapterId: chapter.chapterId,
						title: chapterDisplayLabel(project, workId, chapter.chapterId),
						count,
					})
			}
			const entries: TextReplaceDetails['entries'] = []
			const edits: ManualBibleEditInput[] = []
			const startBible = hits
			let remembered = false
			if (editBible) {
				let inSource = false
				if (find !== replace) {
					const paragraphs = project.database
						.prepare(
							'SELECT text FROM source_paragraph WHERE work_id=? AND instr(text,?)>0',
						)
						.iterate(workId, find)
					for (const row of paragraphs) {
						if (String(row.text).search(pattern) < 0) continue
						inSource = true
						break
					}
				}
				const memory =
					inSource && replace
						? bible.glossary.find((g) => g.original === find)
						: undefined
				const options = {
					target,
					actor: ctx.role,
					sessionId: ctx.sessionId,
					keepArt: true,
					signal,
					expectedWorkRevision: revision,
				}
				for (const collection of Object.keys(
					bible.provenance,
				) as BibleCollectionName[]) {
					for (const entry of bible[collection]) {
						const start = hits
						const next = replaceInEntry(entry, swap, entry === memory)
						if (find === replace) continue
						// 换成了已有的名字：原来的写法就是这个人的另一种叫法。
						const same =
							'aliases' in next &&
							'name' in entry &&
							entry.name === replace &&
							(inSource || startBible > 0) &&
							!next.aliases.includes(find)
						if (same) next.aliases = [...next.aliases, find]
						const remember =
							entry === memory &&
							'written' in next &&
							(memory.written !== replace ||
								('translated' in next && next.translated !== replace))
						if (remember) {
							next.written = replace
							if ('translated' in next) next.translated = replace
							remembered = true
						}
						if (hits === start && !same && !remember) continue
						// 旧名留作别名：原文里还是那样叫。改回从前的名字时，中间用过的名字不留。
						if (
							'aliases' in next &&
							'name' in entry &&
							next.name !== entry.name
						) {
							const back = next.aliases.includes(next.name) && !inSource
							next.aliases = next.aliases.filter((a) => a !== next.name)
							if (!back && !next.aliases.includes(entry.name))
								next.aliases.push(entry.name)
						}
						const level =
							entry === memory ? 'work' : bible.provenance[collection][entry.id]
						const targetScope: ProjectScope =
							level === 'series'
								? { level }
								: level === 'volume'
									? { level, volumeId }
									: { level: 'work', ...target }
						edits.push({
							...options,
							collection,
							entry: next,
							targetScope,
						} as ManualBibleEditInput)
						if (hits > start || same)
							entries.push({
								collection: COLLECTION_LABELS[collection],
								name:
									'name' in next
										? next.name
										: 'written' in next
											? next.written
											: '条目',
							})
					}
				}
				if (inSource && replace && !memory) {
					remembered = true
					edits.push({
						...options,
						collection: 'glossary',
						entry: {
							id: `term_${randomBytes(4).toString('hex')}`,
							status: 'confirmed',
							original: find,
							written: replace,
							category: '统一写法',
						},
					})
				}
			}
			signal?.throwIfAborted()
			const details: TextReplaceDetails = {
				find,
				replace,
				hits,
				count:
					find === replace
						? 0
						: chapters.reduce((sum, c) => sum + c.count, 0) + hits - startBible,
				remembered,
				chapterIds: chapters.map((c) => c.chapterId),
				chapters,
				entries,
			}
			const summary = summaryOf(details)
			if (!sceneRecords.size && !edits.length)
				return { content: [{ type: 'text', text: summary }], details }
			const pendingChapters = new Set<string>()
			let pendingFiles = 0
			let pendingBible = false
			const proposalId = await project.locks.withLocks(
				[...locks, ...edits.flatMap(bibleEditLockKeys)],
				async () => {
					const plan = await prepareManualBibleEdits(project, edits)
					for (const [path, content] of plan.files) files.set(path, content)
					return commitDomainWrite(project, {
						files,
						signal,
						onPendingMaterialization(path) {
							pendingFiles++
							const scene = sceneRecords.get(path)
							if (scene) pendingChapters.add(scene.chapterId)
							else pendingBible = true
						},
						precondition() {
							plan.precondition()
							const current = project.store.listChapters(workId)
							if (
								project.store.getWork(workId)?.revision !== revision ||
								current.length !== all.length ||
								current.some(
									(c, i) =>
										c.chapterId !== all[i].chapterId ||
										c.volumeId !== all[i].volumeId ||
										((selected(i) || i === first || i === last) &&
											c.revision !== all[i].revision),
								)
							)
								throw new Error('作品或章节已变更，请刷新后重试。')
						},
						record() {
							for (const { record } of sceneRecords.values()) record()
							plan.record()
							const { proposal } = recordExecutedAction(project, {
								workId,
								sessionId: ctx.sessionId,
								actionKind: 'text_replace',
								targetKind: 'work',
								targetId: workId,
								targetRevision: project.store.getWork(workId)?.revision ?? 1,
								title: `${partial ? '换叫法' : '全书替换'} · ${find} → ${replace || '（删去）'}`,
								summary: remembered
									? summaryOf(details, '术语表统一写法已提交')
									: summary,
								change: {
									kind: 'text',
									before: before.join('\n'),
									after: after.join('\n'),
								},
							})
							return proposal.proposalId
						},
					})
				},
			)
			if (pendingFiles) {
				const targets = chapters
					.filter((c) => pendingChapters.has(c.chapterId))
					.map((c) => c.title)
				if (pendingBible) targets.push('设定集')
				details.pendingMaterialization = {
					chapterIds: [...pendingChapters],
					bible: pendingBible,
					fileCount: pendingFiles,
					message: `替换已提交，${pendingFiles} 个文件写入失败，待恢复（${targets.join('、')}）。请检查存储后重新打开工程，不要重复替换`,
				}
			}
			return {
				content: [
					{
						type: 'text',
						text: details.pendingMaterialization
							? `「${find}」→「${replace}」：${summaryOf(details)}。`
							: `「${find}」已换成「${replace}」。实际改动：${summary}。`,
					},
				],
				details: { ...details, proposalId },
			}
		},
		present(args, result, { status }) {
			const details = result?.details
			const failed = status === 'error' || result?.isError
			const errorText = result?.content.find(
				(block) => block.type === 'text',
			)?.text
			return {
				kind: 'tool_result',
				status: failed ? 'error' : status,
				title: '全书替换文字',
				summary: sanitizeCardText(
					failed
						? sanitizeUserFacingError(
								details?.errorMessage ?? errorText,
								'替换失败，请核对范围和输入。',
							)
						: details
							? details.proposalId
								? `「${args.find}」→「${args.replace}」，${summaryOf(details)}。`
								: summaryOf(details)
							: `正在把「${args.find}」换成「${args.replace}」…`,
				),
			}
		},
	})
}
