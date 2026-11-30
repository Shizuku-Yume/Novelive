/* Markdown/glossary selectors backing the fidelity lane's read-only tools:
 * heading sections of the bible Markdown and keyed glossary ranges. */

export function bibleSection(bible: string, selector: string) {
	const lines = bible.split('\n')
	const headings = lines.map((line) => line.match(/^(#{1,6})\s+(.+?)\s*#*$/))
	const start = headings.findIndex(
		(heading) =>
			heading?.[2].toLowerCase() === selector.toLowerCase() ||
			heading?.[2].split(/\s+/).includes(selector),
	)
	const startHeading = headings[start]
	if (!startHeading) return undefined
	const end = headings.findIndex(
		(heading, index) =>
			index > start &&
			heading !== null &&
			heading[1].length <= startHeading[1].length,
	)
	return lines.slice(start, end < 0 ? undefined : end).join('\n')
}

export function selectBible(
	chapter: { bible?: string; terms?: Readonly<Record<string, string>> },
	args: Record<string, unknown>,
) {
	const section = typeof args.section === 'string' ? args.section : undefined
	const entry = typeof args.entry === 'string' ? args.entry : undefined
	if (section?.toLowerCase() === 'glossary') {
		const entries = Object.entries(chapter.terms ?? {})
		const from =
			args.from === undefined
				? 0
				: entries.findIndex(([key]) => key === args.from)
		const to =
			args.to === undefined
				? entries.length - 1
				: entries.findIndex(([key]) => key === args.to)
		if (entry !== undefined)
			return Object.fromEntries(entries.filter(([key]) => key === entry))
		if (from < 0 || (args.to !== undefined && to < from)) return undefined
		return Object.fromEntries(entries.slice(from, to + 1))
	}
	if (args.from !== undefined || args.to !== undefined) return undefined
	const bible = chapter.bible ?? ''
	const selected = section ? bibleSection(bible, section) : bible
	return entry && selected !== undefined
		? (bibleSection(selected, entry) ??
				selected
					.split('\n')
					.find((line) => line.split(/[\s|:]+/).includes(entry)))
		: selected
}
