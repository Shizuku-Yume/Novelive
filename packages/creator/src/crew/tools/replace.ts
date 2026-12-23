import { randomBytes } from 'node:crypto'
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema'
import { type ProjectScope, projectFiles } from '@novelive/format/model'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
} from '../../agent-runtime'
import { chapterDisplayLabel, scriptLabeler } from '../../domain/assets'
import {
	applyManualBibleEdit,
	type BibleCollectionName,
	type ManualBibleEditInput,
	resolveInheritedBible,
} from '../../domain/bible'
import {
	readChapterScripts,
	saveSceneScript,
	scriptChange,
} from '../../domain/script'
import { COLLECTION_LABELS } from './bible/constants'
import type { ScriptToolsContext } from './script'

const place = (description: string) =>
	opt(
		obj(
			{
				chapterId: str({ minLength: 1 }),
				sceneId: opt(str({ description: '场景编号；不填就是这一章开头。' })),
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
	count: number
	chapterIds: string[]
	chapters: { chapterId: string; title: string; count: number }[]
	entries: { collection: string; name: string }[]
	proposalId?: string
	errorMessage?: string
}

// 编号、出处、原文引文和文件路径不是给人看的称呼，不能跟着改。
const FIXED_KEY =
	/(?:^|[a-z])(?:Ids?|Chapter)$|^(?:id|from|to|path|original|originalName|quote|aliases|sources?|status|evidence)$/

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
		.split('\n')
		.map((line, index) => {
			if (index < from || index >= to) return line
			const [, title] = /^scene[ \t]+(.+)$/.exec(line) ?? []
			if (title) return `scene ${swap(title)}`
			if (/^\s*$|^source\s|^@(?!caption\b)/.test(line)) return line
			const [, head, alias = '', colon, body, id = ''] = LINE.exec(line) ?? []
			if (head === undefined || (!colon && !head.startsWith('@'))) return line
			const name = names.get(head.replace(/\s+\(inner\)$/, ''))
			let shown = swap(alias || (name ? ` as ${name}` : ''))
			if (shown === ` as ${name}`) shown = ''
			return `${head}${shown}${colon}${swap(body)}${id}`
		})
		.join('\n')
}

/** 卡片里只摆改动前后几个字，一眼看出换了什么。 */
function excerpt(text: string, at: number, length: number) {
	const from = Math.max(at - 10, 0)
	const to = at + length + 14
	return `${from ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`
}

function replaceInEntry<T>(value: T, swap: (text: string) => string): T {
	if (typeof value === 'string') return swap(value) as T
	if (Array.isArray(value))
		return value.map((item) => replaceInEntry(item, swap)) as T
	if (value && typeof value === 'object')
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				FIXED_KEY.test(key) ? item : replaceInEntry(item, swap),
			]),
		) as T
	return value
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
			const { find, replace } = params
			const pattern = matcher(find)
			let hits = 0
			const swap = (text: string) =>
				text.replace(pattern, () => {
					hits++
					return replace
				})
			const work = await project.readOptional(
				projectFiles.work(volumeId, workId),
			)
			const customMarks = Object.keys(work?.settings.customMarks ?? {})
			const label = scriptLabeler(project, workId)
			const chapters: TextReplaceDetails['chapters'] = []
			const before: string[] = []
			const after: string[] = []
			const all = project.store.listChapters(workId)
			const order = (at: Place) => {
				const index = all.findIndex((c) => c.chapterId === at.chapterId)
				if (index < 0) throw new Error(`没有「${at.chapterId}」这一章。`)
				return index
			}
			const first = params.from ? order(params.from) : 0
			const last = params.before ? order(params.before) : all.length
			const only = params.chapterIds && new Set(params.chapterIds)
			const partial = !!only || !!params.from || !!params.before
			const names = new Map<string, string>()
			if (partial || params.bible === false) {
				const { character } = await resolveInheritedBible(project, {
					level: 'work',
					volumeId,
					workId,
				})
				for (const { id, name } of character) names.set(id, name)
			}
			for (const [index, chapter] of all.entries()) {
				if (index < first || index > last) continue
				if (only && !only.has(chapter.chapterId)) continue
				const ref = { volumeId, workId, chapterId: chapter.chapterId }
				const doc = await project.readOptional(projectFiles.chapter(ref))
				if (!doc?.sceneIds.length) continue
				const start = hits
				const { scenes } = await readChapterScripts(project, ref)
				// 起止点落在这一章的第几场第几行；[场, 行]。
				const locate = (at: Place): [number, number] => {
					if (!at.sceneId) return [0, 0]
					const scene = scenes.findIndex((s) => s.sceneId === at.sceneId)
					const id = at.lineId?.replace(/^#?/, ' #')
					const line =
						scene >= 0 && id
							? scenes[scene].source
									.split('\n')
									.findIndex((text) => text.endsWith(id))
							: 0
					if (scene < 0 || line < 0)
						throw new Error('起止位置找不到，请先读这一章，填现稿里的编号。')
					return [scene, line]
				}
				const opens =
					params.from && index === first ? locate(params.from) : [0, 0]
				const closes =
					params.before && index === last
						? locate(params.before)
						: [scenes.length, 0]
				for (const [i, { sceneId, source }] of scenes.entries()) {
					if (i < opens[0] || i > closes[0]) continue
					const next = replaceInScene(source, swap, names, [
						i === opens[0] ? opens[1] : 0,
						i === closes[0] ? closes[1] : Number.POSITIVE_INFINITY,
					])
					if (next === source) continue
					await saveSceneScript(project, {
						ref,
						sceneId,
						source: next,
						actor: ctx.role,
						customMarks,
						signal,
					})
					const old = source.split('\n')
					for (const [i, line] of next.split('\n').entries()) {
						if (line === old[i] || before.length >= 4) continue
						const change = scriptChange(old[i], line, label)
						if (change.before === change.after) continue
						const at = Math.max(change.before.search(pattern), 0)
						before.push(excerpt(change.before, at, find.length))
						after.push(excerpt(change.after, at, replace.length))
					}
				}
				if (hits > start)
					chapters.push({
						chapterId: chapter.chapterId,
						title: chapterDisplayLabel(project, workId, chapter.chapterId),
						count: hits - start,
					})
			}
			const entries: TextReplaceDetails['entries'] = []
			const inSource = project.database
				.prepare(
					'SELECT text FROM source_paragraph WHERE work_id=? AND instr(text,?)>0',
				)
				.all(workId, find)
				.some((row) => String(row.text).search(pattern) >= 0)
			if (params.bible !== false && !partial) {
				const target = { volumeId, workId }
				const bible = await resolveInheritedBible(project, {
					level: 'work',
					...target,
				})
				for (const collection of Object.keys(
					bible.provenance,
				) as BibleCollectionName[])
					for (const entry of bible[collection]) {
						const start = hits
						const next = replaceInEntry(entry, swap)
						// 换成了已有的名字：原来的写法就是这个人的另一种叫法。
						const same =
							'aliases' in next &&
							'name' in entry &&
							entry.name === replace &&
							!next.aliases.includes(find)
						if (same) next.aliases = [...next.aliases, find]
						if (hits === start && !same) continue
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
						const level = bible.provenance[collection][entry.id]
						const targetScope: ProjectScope =
							level === 'series'
								? { level }
								: level === 'volume'
									? { level, volumeId }
									: { level: 'work', ...target }
						await applyManualBibleEdit(project, {
							collection,
							target,
							entry: next,
							targetScope,
							actor: ctx.role,
							sessionId: ctx.sessionId,
							keepArt: true,
							signal,
						} as ManualBibleEditInput)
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
			let remembered = false
			// 原文里还是旧写法：记进术语表，之后写的章节也照新写法。
			if (!partial && replace && inSource) {
				const target = { volumeId, workId }
				const { glossary } = await resolveInheritedBible(project, {
					level: 'work',
					...target,
				})
				const known = glossary.find((g) => g.original === find)
				remembered = known?.written !== replace
				if (remembered)
					await applyManualBibleEdit(project, {
						collection: 'glossary',
						target,
						entry: known
							? { ...known, written: replace }
							: {
									id: `term_${randomBytes(4).toString('hex')}`,
									status: 'confirmed',
									original: find,
									written: replace,
									category: '统一写法',
								},
						actor: ctx.role,
						sessionId: ctx.sessionId,
						keepArt: true,
						signal,
					})
			}
			const details = {
				find,
				replace,
				count: hits,
				chapterIds: chapters.map((c) => c.chapterId),
				chapters,
				entries,
			}
			if (!hits && !entries.length && !remembered)
				return {
					content: [
						{
							type: 'text',
							text: `剧本和设定里都没有「${find}」，没有改动。换一种写法再找，或先读剧本确认。`,
						},
					],
					details,
				}
			const summary = [
				...chapters.map((c) => `${c.title} ${c.count} 处`),
				...(entries.length ? [`设定集 ${entries.length} 条`] : []),
				...(remembered ? ['之后写的章节也照新写法'] : []),
			].join('，')
			const { proposal } = recordExecutedAction(project, {
				workId,
				sessionId: ctx.sessionId,
				actionKind: 'text_replace',
				targetKind: 'work',
				targetId: workId,
				targetRevision: project.store.getWork(workId)?.revision ?? 1,
				title: `${partial ? '换叫法' : '全书替换'} · ${find} → ${replace || '（删去）'}`,
				summary,
				change: {
					kind: 'text',
					before: before.join('\n'),
					after: after.join('\n'),
				},
			})
			return {
				content: [
					{
						type: 'text',
						text: `「${find}」已换成「${replace}」。实际改动（向创作者说明时以此为准）：${summary}。`,
					},
				],
				details: { ...details, proposalId: proposal.proposalId },
			}
		},
		present(args, result, { status }) {
			const details = result?.details
			return {
				kind: 'tool_result',
				status: status === 'error' || result?.isError ? 'error' : status,
				title: '全书替换文字',
				summary: sanitizeCardText(
					details
						? details.count
							? `「${args.find}」→「${args.replace}」，共 ${details.count} 处。`
							: `没有找到「${args.find}」。`
						: `正在把「${args.find}」换成「${args.replace}」…`,
				),
			}
		},
	})
}
