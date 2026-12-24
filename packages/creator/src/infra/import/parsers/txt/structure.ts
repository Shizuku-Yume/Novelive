import { headingNumber, headingOrdinal } from '@novelive/format/model'

export const MAX_CHAPTER_CHARS = 20000

/** 篇幅按汉字折算：拉丁字母约四个抵一个汉字，英文章节不会因字母多被拆开。 */
export function textSize(text: string) {
	const latin = text.match(/[ -\u024f]/g)?.length ?? 0
	return text.length - Math.floor((latin * 3) / 4)
}

// 英文章号：阿拉伯数字、罗马数字或单词；后面只能是标点、空格加标题，不吃正文句子。
const words =
	'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(
		' ',
	)
const word = words
	.map((w) => `${w}|${w[0].toUpperCase()}${w.slice(1)}|${w.toUpperCase()}`)
	.join('|')
const englishNumber = `(?:\\d+|[IVXLC]{1,8}|${word})`
const englishHeading = (names: string) =>
	new RegExp(
		`^(?:${names})\\s+${englishNumber}(?:\\s*[.:：—–-].*|\\s+["“'‘]?[A-Z\\d].*)?$`,
	)

function englishOrdinal(token: string) {
	if (/^\d+$/.test(token)) return Number(token)
	const spelled = words.indexOf(token.toLowerCase())
	if (spelled >= 0) return spelled + 1
	const value = { I: 1, V: 5, X: 10, L: 50, C: 100 }
	const digits = [...token].map((char) => value[char as keyof typeof value])
	return digits.reduce(
		(sum, digit, i) => sum + (digit < (digits[i + 1] ?? 0) ? -digit : digit),
		0,
	)
}

export interface HeadingRule {
	name: string
	pattern: RegExp
	kind: 'chapter' | 'volume' | 'exclude'
	example: string
	enable: boolean
	auxiliary?: boolean
	minimumHits?: number
	/** 容易和正文里的列举混淆：没有别的章节标题时才用。 */
	fallback?: boolean
}
export const headingRules: HeadingRule[] = [
	{
		name: 'toc',
		pattern: /(?:[.…·]{2,}|\s{3,})\s*\d+\s*$/,
		kind: 'exclude',
		example: '第一章 …… 12',
		enable: true,
	},
	{
		name: 'volume',
		pattern: new RegExp(
			`^(?:第\\s*${headingNumber}\\s*[卷部本]|[上中下][卷部]).*$`,
		),
		kind: 'volume',
		example: '第一卷 风起',
		enable: true,
	},
	{
		name: 'english-volume',
		pattern: englishHeading('PART|Part|BOOK|Book|VOLUME|Volume'),
		kind: 'volume',
		example: 'PART ONE',
		enable: true,
	},
	{
		name: 'numbered',
		pattern: new RegExp(`^第\\s*${headingNumber}\\s*[章回节節折](?:.*)$`),
		kind: 'chapter',
		example: '第一章 门',
		enable: true,
	},
	{
		name: 'english',
		pattern: /^(?:chapter|ch\.)\s+\d+(?:\b.*)$/i,
		kind: 'chapter',
		example: 'Chapter 1',
		enable: true,
	},
	{
		name: 'english-numeral',
		pattern: englishHeading('CHAPTER|Chapter'),
		kind: 'chapter',
		example: 'CHAPTER I.',
		enable: true,
	},
	{
		name: 'digits',
		pattern: /^\d+(?:[.、:：\s]+[^。！？!?]*|$)$/,
		kind: 'chapter',
		example: '1 门',
		enable: true,
		minimumHits: 3,
	},
	{
		name: 'sections',
		pattern:
			/^[一二三四五六七八九十百]{1,5}(?:[、.．:：\s]\s*[^。！？!?，,]{1,30})?$/,
		kind: 'chapter',
		example: '一',
		enable: true,
		minimumHits: 2,
		fallback: true,
	},
	{
		name: 'roman',
		pattern: /^[IVXL]{1,7}(?:\.(?:\s+\S.{0,60})?)?$/,
		kind: 'chapter',
		example: 'II.',
		enable: true,
		minimumHits: 2,
		fallback: true,
	},
	{
		name: 'auxiliary',
		pattern:
			/^(?:序章|序言|前言|楔子|番外|后记|後記|尾声|尾聲|终章|終章|凡例)(?:[\s：:、（(].*|[一二三四五六七八九十\d]+.*|$)/,
		kind: 'chapter',
		example: '序章',
		enable: true,
		auxiliary: true,
	},
	{
		name: 'english-auxiliary',
		pattern:
			/^(?:(?:preface|prologue|epilogue|introduction|foreword|afterword)[.:]?|letter\s+(?:\d+|[IVX]+)[.:]?)$/i,
		kind: 'chapter',
		example: 'Prologue',
		enable: true,
		auxiliary: true,
	},
]

export interface TxtFinding {
	code: string
	line: number
	title: string
	note: string
}
export interface TxtChapter {
	chapterId: string
	title: string
	line: number
	paragraphs: { id: string; text: string }[]
	notes: string[]
}
export interface TxtVolume {
	volumeId: string
	title: string
	chapters: TxtChapter[]
}
export interface TxtStructure {
	volumes: TxtVolume[]
	findings: TxtFinding[]
	mainRule?: string
}
const matches = (pattern: RegExp, text: string) => {
	pattern.lastIndex = 0
	return pattern.test(text)
}
// Annotation/watermark classification is a pure line rule shared by the PDF
// and DOCX importers: they test lines directly instead of re-running the full
// parse as a classifier probe.
const watermark =
	/(?:https?:\/\/|www\.|请收藏|請收藏|(?:笔趣阁|筆趣閣|起点中文网|起點中文網)|^(?:[\w-]+\.)+(?:com|net|org|cn|io)(?:\/\S*)?$|^[=*_─━—\-~～·◆◇※\s]{3,}$|^\[Illustration\]$)/i
export const annotation =
	/^(?:[【[]?(?:注释|注釋|脚注|腳註|附注|附註|版权|版權|著作权|著作權|译者注|譯者註|作者注|注\s*[:：]|註\s*[:：])|[①②③④⑤⑥⑦⑧⑨⑩]|\[\d+\]\s)/
export const noteLine = (line: string) =>
	annotation.test(line) || watermark.test(line)

function ordinal(title: string) {
	const english = title.match(
		new RegExp(
			`^(?:chapter|ch\\.|volume|part|book)\\s+(${englishNumber})\\b`,
			'i',
		),
	)?.[1]
	if (english) return englishOrdinal(english)
	const token = title.match(
		new RegExp(
			`^(?:第\\s*)?(${headingNumber})(?:\\s*[章回节節折卷部本]|[.、:：\\s]|$)`,
		),
	)?.[1]
	return token ? headingOrdinal(token) : undefined
}

/** 古登堡电子书的开头说明和结尾许可不是书的内容；清空而不删行，行号不变。 */
function withoutLicense(lines: string[]) {
	const at = (edge: string) =>
		lines.findIndex((line) =>
			new RegExp(`^\\*\\*\\* ?${edge} OF TH(?:E|IS) PROJECT GUTENBERG`).test(
				line,
			),
		)
	const start = at('START')
	const end = at('END')
	return lines.map((line, i) =>
		i <= start || (end >= 0 && i >= end) ? '' : line,
	)
}

/**
 * 按固定列宽硬换行的文本：段落之间空一行，段内断行只因放不下下一个词。
 * 返回列宽；每行本来就是一段的文本返回 undefined。
 */
function wrapWidth(lines: readonly string[]) {
	const pairs = lines.flatMap((line, i) => {
		const next = lines[i + 1]?.trim()
		return line.trim() && next ? [[line.trimEnd().length, next] as const] : []
	})
	if (pairs.length < 20 || !lines.some((line) => !line.trim())) return
	const lengths = pairs.map(([length]) => length).sort((a, b) => a - b)
	const width = lengths[Math.floor(lengths.length * 0.98)]
	if (width < 30 || width > 100) return
	const full = pairs.filter(([length, next]) => fills(length, next, width))
	return full.length >= pairs.length * 0.6 ? width : undefined
}
/** 下一行的第一个词（中文是第一个字）在这一行确实放不下了。 */
const fills = (length: number, next: string, width: number, slack = 1) => {
	const first = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(
		next,
	)
		? 2
		: next.split(/\s/, 1)[0].length + 1
	return length + first >= width - slack
}

export function parseTxt(
	text: string,
	options: { rules?: HeadingRule[]; cleanupRules?: RegExp[] } = {},
): TxtStructure {
	const lines = withoutLicense(
		text
			.replace(/^\ufeff/, '')
			.replace(/\r\n?/g, '\n')
			.split('\n'),
	)
	const width = wrapWidth(lines)
	const rules = (options.rules ?? headingRules).filter((rule) => rule.enable)
	const excluded = (line: string) =>
		rules.some((rule) => rule.kind === 'exclude' && matches(rule.pattern, line))
	const flows = (i: number) => {
		const next = lines[i + 1]?.trim()
		return Boolean(
			width &&
				next &&
				lines[i]?.trim() &&
				fills(lines[i].trimEnd().length, next, width),
		)
	}
	const hits = (rule: HeadingRule) =>
		lines.flatMap((line, i) => {
			const title = line.trim()
			return title.length <= 100 &&
				// 硬换行的段落里，凑巧以「BOOK I.」开头的一行不是标题。
				!flows(i - 1) &&
				!(rule.kind === 'volume' && flows(i)) &&
				!excluded(title) &&
				matches(rule.pattern, title)
				? [i]
				: []
		})
	const ranked = rules
		.filter((rule) => rule.kind === 'chapter' && !rule.auxiliary)
		.map((rule) => ({ rule, hits: hits(rule) }))
		.filter(({ rule, hits }) => hits.length >= (rule.minimumHits ?? 1))
		.sort(
			(a, b) =>
				Number(a.rule.fallback ?? false) - Number(b.rule.fallback ?? false) ||
				b.hits.length - a.hits.length,
		)
	const main = ranked[0]
	const chapterLines = new Set(main?.hits ?? [])
	for (const rule of rules.filter((rule) => rule.auxiliary))
		for (const line of hits(rule)) chapterLines.add(line)
	const volumeLines = new Set(
		rules.filter((rule) => rule.kind === 'volume').flatMap(hits),
	)
	// 目录页：三个以上标题几乎连着，而且同样的标题或编号后面又出现。
	const contents = new Set<string>()
	const listed = new Set<string>()
	const same = (line: number) =>
		lines[line].trim().replace(/\s+/g, ' ').toLowerCase()
	const headings = [...chapterLines, ...volumeLines].sort((a, b) => a - b)
	const touching = (a: number, b: number) =>
		lines.slice(a + 1, b).filter((line) => line.trim()).length <= 2
	for (let from = 0; from < headings.length; ) {
		let to = from + 1
		while (to < headings.length && touching(headings[to - 1], headings[to]))
			to++
		const first = headings[from]
		const number = ordinal(lines[first].trim())
		const again = headings.findIndex(
			(line, i) =>
				i > from &&
				volumeLines.has(line) === volumeLines.has(first) &&
				(same(line) === same(first) ||
					(number !== undefined && ordinal(lines[line].trim()) === number)),
		)
		const end = Math.min(again, to)
		if (end - from >= 3) {
			for (const line of headings.slice(from, end)) listed.add(same(line))
			for (let line = first; line <= headings[end - 1]; line++) {
				if (lines[line].trim()) contents.add(lines[line].trim())
				chapterLines.delete(line)
				volumeLines.delete(line)
			}
		}
		from = to
	}
	// 正文标题和目录逐条对得上时以目录为准，故事里的小节号不算章。
	const kept = [...chapterLines].filter((line) => listed.has(same(line)))
	if (listed.size && kept.length >= listed.size * 0.8)
		for (const line of chapterLines)
			if (!listed.has(same(line))) chapterLines.delete(line)
	// 章号单独一行、标题在下一行的排法：大多数章都这样时才认。
	const bare = [...chapterLines].filter((i) =>
		/^(?:(?:chapter|ch\.)\s+\w+[.:]?|第\s*\S{1,8}\s*[章回节節折])$/i.test(
			lines[i].trim(),
		),
	)
	const subtitles = new Map(
		bare.flatMap((i) => {
			const at = lines[i + 1]?.trim() ? i + 1 : i + 2
			const title = lines[at]?.trim() ?? ''
			return title.length > 0 &&
				title.length <= 80 &&
				lines[at + 1]?.trim() === '' &&
				!/[.。”」』"…]$/u.test(title) &&
				(at === i + 1 || title === title.toUpperCase()) &&
				!chapterLines.has(at)
				? [[i, at] as const]
				: []
		}),
	)
	if (subtitles.size < bare.length * 0.8) subtitles.clear()
	const findings: TxtFinding[] = []
	const finding = (code: string, index: number, note: string) =>
		findings.push({
			code,
			line: index + 1,
			title: lines[index]?.trim() ?? '',
			note,
		})
	if (chapterLines.size === 0 && volumeLines.size >= 2) {
		for (const line of volumeLines) chapterLines.add(line)
		volumeLines.clear()
		finding(
			'volumes-as-chapters',
			[...chapterLines][0],
			'卷标题降为章：未发现更细章节',
		)
	}
	for (let i = 0; i < lines.length; i++) {
		const title = lines[i].trim()
		if (
			!chapterLines.has(i) &&
			!volumeLines.has(i) &&
			!contents.has(title) &&
			title.length <= 100 &&
			!excluded(title) &&
			/^(?:第.{1,12}[章回节節折卷部本]|chapter\b|[序楔终終]章|番外)/i.test(
				title,
			)
		)
			finding('fuzzy-heading', i, '疑似标题，保留在正文待核对')
	}
	const volumes: TxtVolume[] = [
		{ volumeId: 'v0001', title: '第一卷', chapters: [] },
	]
	let volume = volumes[0]
	let current = {
		title: chapterLines.size || volumeLines.size ? '前言' : '正文',
		line: 1,
		body: [] as string[],
	}
	let chapterCount = 0
	const flush = (force = false) => {
		const paragraphs: string[] = []
		const notes: string[] = []
		let noteBlock = false
		let caption = false
		// 上一行填满了列宽时，这一行是它的续行。
		let open = 0
		for (const raw of current.body) {
			const line = raw.trim()
			const before = open
			open = 0
			if (!line) {
				noteBlock = false
				continue
			}
			if (annotation.test(line)) noteBlock = true
			// 插图说明可以跨几段，到右括号为止。
			if (/^\[Illustration:/.test(line)) caption = true
			const captioned = caption
			if (line.endsWith(']')) caption = false
			if (
				noteBlock ||
				captioned ||
				excluded(line) ||
				watermark.test(line) ||
				contents.has(line) ||
				(contents.size > 0 &&
					/^(?:table of contents|contents|目录|目錄)$/i.test(line)) ||
				options.cleanupRules?.some((pattern) => matches(pattern, line))
			)
				notes.push(line)
			else {
				const last = paragraphs.length - 1
				// 手工换行的列宽参差，短一截也算续行；诗句短得多，仍各占一行。
				if (width && before && fills(before, line, width, width * 0.15))
					paragraphs[last] +=
						/[-\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{P}]$/u.test(
							paragraphs[last],
						) && !/[.,;:!?)\]”"’'_]$/.test(paragraphs[last])
							? line
							: ` ${line}`
				else paragraphs.push(line)
				open = raw.trimEnd().length
			}
		}
		if (!force && !paragraphs.length && !notes.length) return
		const chunks: string[][] = [[]]
		let size = 0
		for (const paragraph of paragraphs) {
			if (size && size + 2 + textSize(paragraph) > MAX_CHAPTER_CHARS) {
				chunks.push([])
				size = 0
			}
			chunks[chunks.length - 1].push(paragraph)
			size += textSize(paragraph) + (size ? 2 : 0)
			if (textSize(paragraph) > MAX_CHAPTER_CHARS)
				finding(
					'oversized-paragraph',
					current.line - 1,
					'单段超过最大章长度，保持段落完整待人工处理',
				)
		}
		if (chunks.length > 1)
			finding('split-chapter', current.line - 1, '长章按段落边界拆分')
		for (const [index, chunk] of chunks.entries()) {
			const chapterId = `ch${String(++chapterCount).padStart(4, '0')}`
			volume.chapters.push({
				chapterId,
				title: current.title + (chunks.length > 1 ? `（${index + 1}）` : ''),
				line: current.line,
				paragraphs: chunk.map((text, i) => ({
					id: `p${String(i + 1).padStart(4, '0')}`,
					text,
				})),
				notes: index === 0 ? notes : [],
			})
		}
		if (!paragraphs.length)
			finding('empty-chapter', current.line - 1, '本章无正文')
	}
	let explicitChapter = false
	const seenChapters = new Set<string>()
	const seenVolumes = new Set<string>()
	let volumeHeadings = 0
	let previousVolume: number | undefined
	let previousChapter: number | undefined
	const checkOrder = (
		kind: 'volume' | 'chapter',
		title: string,
		line: number,
	) => {
		const value = ordinal(title)
		if (value === undefined) return
		const previous = kind === 'volume' ? previousVolume : previousChapter
		if (previous !== undefined && value !== previous + 1)
			finding(`${kind}-sequence`, line, `编号异常：${previous} → ${value}`)
		if (kind === 'volume') previousVolume = value
		else previousChapter = value
	}
	for (let i = 0; i < lines.length; i++) {
		// 印在插图框里的标题会带上右括号。
		const title = lines[i]
			.trim()
			.replace(/^([^[]+)\]$/, '$1')
			.replace(/\s+/g, ' ')
		if (volumeLines.has(i)) {
			flush(explicitChapter)
			checkOrder('volume', title, i)
			if (seenVolumes.has(title)) finding('duplicate-volume', i, '重复卷标题')
			seenVolumes.add(title)
			if (volumeHeadings++ === 0 && !volume.chapters.length)
				volume.title = title
			else {
				if (volumeHeadings === 1) volume.title = '前言'
				if (!volume.chapters.length)
					finding('empty-volume', i - 1, '上一卷无章节')
				volume = {
					volumeId: `v${String(volumes.length + 1).padStart(4, '0')}`,
					title,
					chapters: [],
				}
				volumes.push(volume)
			}
			current = { title: '前言', line: i + 2, body: [] }
			explicitChapter = false
			seenChapters.clear()
			previousChapter = undefined
		} else if (chapterLines.has(i)) {
			flush(explicitChapter)
			const subtitle = subtitles.get(i)
			const wrapped = flows(i) && !lines[i + 2]?.trim()
			checkOrder('chapter', title, i)
			if (seenChapters.has(title))
				finding('duplicate-chapter', i, '本卷重复章标题')
			seenChapters.add(title)
			current = {
				// 光一个“一”当章名，在界面和对话里都认不出是章。
				title: /^[一二三四五六七八九十百]+$/.test(title)
					? `第${title}章`
					: subtitle === undefined
						? wrapped
							? `${title} ${lines[i + 1].trim()}`
							: title
						: /^第/.test(title)
							? `${title} ${lines[subtitle].trim()}`
							: `${title.replace(/[.:]$/, '')}. ${lines[subtitle].trim()}`,
				line: i + 1,
				body: [],
			}
			explicitChapter = true
			if (subtitle !== undefined) i = subtitle
			else if (wrapped) i++
		} else current.body.push(lines[i])
	}
	flush(explicitChapter || !volumes.some((item) => item.chapters.length))
	if (!volume.chapters.length)
		finding('empty-volume', lines.length - 1, '末卷无章节')
	return { volumes, findings, mainRule: main?.rule.name }
}
